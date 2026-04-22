/**
 * Apple Container runtime — shells out to the `container` CLI that
 * ships with macOS 26+ (Apple Containerization framework).
 *
 * The CLI surface is intentionally close to `docker` for the subset
 * we use (`run`, `inspect`, `ls`, `rm`, `start`, `stop`, `exec`),
 * which keeps this module structurally parallel to `docker.ts`.
 * Differences are isolated here so the container adaptor stays
 * runtime-agnostic.
 *
 * **Host gateway caveat**: Apple Container runs each container in
 * its own lightweight Linux VM with a bridge network. There's no
 * built-in `host.docker.internal` entry. This runtime resolves the
 * host-side bridge gateway at first use by, in order:
 *
 *   1. `$OPENCODE_APPLE_CONTAINER_HOST` (user escape hatch)
 *   2. `container system info --format json` parsed for a
 *      `bridge.gateway` / `defaultNetwork.gateway` field
 *   3. The bridge interface on the host (`ifconfig bridge100` or
 *      similar), parsed for `inet`
 *
 * We then inject `--add-host host.docker.internal:<gateway>` into
 * every `container run` so the env URLs from `buildWorkspaceEnv`
 * stay portable with the Docker path.
 */

import { spawn, type SpawnOptions } from "node:child_process";
import type {
  ContainerCreateOpts,
  ContainerInstance,
  ContainerRuntime,
  ContainerRuntimeKind,
} from "./container.js";
import { clientHostForBindAddress } from "./client-host.js";

export class AppleContainerRuntime implements ContainerRuntime {
  readonly kind: ContainerRuntimeKind = "apple-container";
  private readonly cli: string;
  private cachedGateway: string | null = null;

  constructor(opts: { cli?: string } = {}) {
    this.cli = opts.cli ?? "container";
  }

  async hostGatewayForContainer(): Promise<string> {
    if (this.cachedGateway) return this.cachedGateway;
    const gateway = await this.resolveGateway();
    this.cachedGateway = gateway;
    return gateway;
  }

  async create(opts: ContainerCreateOpts): Promise<ContainerInstance> {
    const args: string[] = ["run", "-d", "--name", opts.name];

    for (const [k, v] of Object.entries(opts.labels)) {
      args.push("--label", `${k}=${v}`);
    }
    for (const [k, v] of Object.entries(opts.envVars)) {
      args.push("--env", `${k}=${v}`);
    }
    for (const m of opts.mounts) {
      const ro = m.readOnly ? ",readonly" : "";
      args.push(
        "--mount",
        `type=bind,source=${m.hostPath},target=${m.containerPath}${ro}`,
      );
    }
    for (const p of opts.publishPorts) {
      const host = p.hostIp ?? "127.0.0.1";
      const hostPort = p.hostPort > 0 ? String(p.hostPort) : "";
      args.push("--publish", `${host}:${hostPort}:${p.containerPort}`);
    }
    // Apple Container doesn't resolve host.docker.internal natively;
    // wire the resolved bridge gateway IP under the same name so
    // `buildWorkspaceEnv`-generated URLs work uniformly across
    // runtimes.
    const gateway = await this.hostGatewayForContainer();
    args.push("--add-host", `host.docker.internal:${gateway}`);
    for (const h of opts.addHosts ?? []) {
      if (h.name === "host.docker.internal") continue;
      args.push("--add-host", `${h.name}:${h.ip}`);
    }
    if (opts.workdir) {
      args.push("--workdir", opts.workdir);
    }
    args.push(opts.image);

    const { stdout } = await run(this.cli, args);
    const id = stdout.trim();
    if (!id) {
      throw new Error("`container run` returned an empty container id");
    }
    return this.get(id);
  }

  async get(id: string): Promise<ContainerInstance> {
    const { stdout } = await run(this.cli, ["inspect", id]);
    const parsed: unknown = safeParseJson(stdout);
    const first: AppleInspect | null =
      Array.isArray(parsed) && parsed.length > 0
        ? (parsed[0] as AppleInspect)
        : (parsed as AppleInspect | null);
    if (!first) {
      throw new Error(`container inspect ${id}: empty result`);
    }
    return new AppleContainerInstance(this.cli, first);
  }

  async list(): Promise<ContainerInstance[]> {
    const { stdout } = await run(this.cli, [
      "ls",
      "-a",
      "--format",
      "json",
    ]);
    const parsed: unknown = safeParseJson(stdout);
    const all: AppleListEntry[] = Array.isArray(parsed)
      ? (parsed as AppleListEntry[])
      : [];
    const ours = all.filter(
      (c) =>
        c.labels &&
        c.labels["managed-by"] === "opencode-daytona",
    );
    const out: ContainerInstance[] = [];
    for (const entry of ours) {
      try {
        out.push(await this.get(entry.id));
      } catch {
        /* container may have been deleted between ls and inspect */
      }
    }
    return out;
  }

  private async resolveGateway(): Promise<string> {
    const override = process.env.OPENCODE_APPLE_CONTAINER_HOST;
    if (override && override.trim().length > 0) return override.trim();

    // Try the CLI's own view of networking first.
    try {
      const { stdout } = await runAllowingFailure(this.cli, [
        "system",
        "info",
        "--format",
        "json",
      ]);
      const parsed = safeParseJson(stdout);
      const gw = extractGateway(parsed);
      if (gw) return gw;
    } catch {
      /* fall through */
    }

    // Fall back to probing common bridge interfaces. Apple Container
    // typically uses `bridge100` (per Virtualization.framework
    // conventions) but the exact index varies; try a handful.
    for (const iface of ["bridge100", "bridge101", "bridge0"]) {
      const ip = await ifconfigInet(iface);
      if (ip) return ip;
    }

    throw new Error(
      "apple-container: failed to resolve host-bridge gateway. " +
        "Set OPENCODE_APPLE_CONTAINER_HOST to override.",
    );
  }
}

// ── Instance implementation ─────────────────────────────────────────

interface AppleInspect {
  id?: string;
  ID?: string;
  name?: string;
  Name?: string;
  labels?: Record<string, string>;
  Labels?: Record<string, string>;
  status?: string;
  Status?: string;
  state?: string;
  State?: string;
  networkSettings?: AppleNetworkSettings;
  NetworkSettings?: AppleNetworkSettings;
  ports?: AppleNetworkSettings["ports"];
  Ports?: AppleNetworkSettings["ports"];
}

interface AppleNetworkSettings {
  ports?: Record<
    string,
    Array<{ hostIp?: string; hostPort?: string | number }> | null
  > | null;
  Ports?: Record<
    string,
    Array<{ HostIp?: string; HostPort?: string | number }> | null
  > | null;
}

interface AppleListEntry {
  id: string;
  labels?: Record<string, string>;
}

export class AppleContainerInstance implements ContainerInstance {
  readonly id: string;
  readonly name: string;
  readonly labels: Record<string, string>;
  state: "running" | "stopped" | "gone";
  readonly publishedPorts: Record<number, { hostIp: string; hostPort: number }>;
  private readonly cli: string;

  constructor(cli: string, inspect: AppleInspect) {
    this.cli = cli;
    this.id = inspect.id ?? inspect.ID ?? "";
    this.name = (inspect.name ?? inspect.Name ?? "").replace(/^\//, "");
    this.labels = inspect.labels ?? inspect.Labels ?? {};
    this.state = mapAppleState(
      inspect.status ?? inspect.Status ?? inspect.state ?? inspect.State,
    );
    this.publishedPorts = mapApplePorts(
      inspect.networkSettings ??
        inspect.NetworkSettings ??
        { ports: inspect.ports ?? inspect.Ports ?? null },
    );
  }

  async start(): Promise<void> {
    await run(this.cli, ["start", this.id]);
    this.state = "running";
  }

  async stop(): Promise<void> {
    await run(this.cli, ["stop", this.id]);
    this.state = "stopped";
  }

  async delete(): Promise<void> {
    try {
      await run(this.cli, ["rm", "-f", this.id]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/no such container|not found/i.test(msg)) throw err;
    }
    this.state = "gone";
  }

  async exec(
    cmd: string[],
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return runAllowingFailure(this.cli, ["exec", this.id, ...cmd]);
  }
}

// ── helpers ────────────────────────────────────────────────────────

function mapAppleState(state: string | undefined): "running" | "stopped" | "gone" {
  if (!state) return "stopped";
  const s = state.toLowerCase();
  if (s === "running" || s === "started") return "running";
  if (s === "stopped" || s === "exited" || s === "created") return "stopped";
  if (s === "removing" || s === "dead") return "gone";
  return "stopped";
}

function mapApplePorts(
  net: AppleNetworkSettings,
): Record<number, { hostIp: string; hostPort: number }> {
  const out: Record<number, { hostIp: string; hostPort: number }> = {};
  const raw = net.ports ?? net.Ports ?? null;
  if (!raw) return out;
  for (const [key, bindings] of Object.entries(raw)) {
    if (!bindings || bindings.length === 0) continue;
    const containerPort = parseInt(String(key).split("/")[0] ?? "", 10);
    if (!Number.isFinite(containerPort)) continue;
    const pick = bindings[0];
    if (!pick) continue;
    const rawHost =
      ("hostIp" in pick && pick.hostIp) ||
      ("HostIp" in pick && (pick as { HostIp?: string }).HostIp) ||
      "127.0.0.1";
    const hostIp = clientHostForBindAddress(String(rawHost));
    const hostPortRaw =
      ("hostPort" in pick && pick.hostPort) ||
      ("HostPort" in pick && (pick as { HostPort?: string | number }).HostPort);
    const hostPort = parseInt(String(hostPortRaw ?? ""), 10);
    if (!Number.isFinite(hostPort)) continue;
    out[containerPort] = { hostIp: String(hostIp), hostPort };
  }
  return out;
}

function extractGateway(v: unknown): string | null {
  if (!v || typeof v !== "object") return null;
  const candidates: Array<string | undefined> = [];
  const obj = v as Record<string, unknown>;
  const dig = (o: unknown) => {
    if (!o || typeof o !== "object") return;
    const rec = o as Record<string, unknown>;
    for (const key of [
      "gateway",
      "Gateway",
      "bridgeGateway",
      "defaultGateway",
    ]) {
      const val = rec[key];
      if (typeof val === "string") candidates.push(val);
    }
    for (const key of ["bridge", "Bridge", "defaultNetwork", "network"]) {
      dig(rec[key]);
    }
  };
  dig(obj);
  const ipv4 = candidates.find((c) => c && /^\d+\.\d+\.\d+\.\d+$/.test(c));
  return ipv4 ?? candidates.find(Boolean) ?? null;
}

async function ifconfigInet(iface: string): Promise<string | null> {
  try {
    const { stdout, exitCode } = await runAllowingFailure("ifconfig", [iface]);
    if (exitCode !== 0) return null;
    const m = stdout.match(/\binet\s+(\d+\.\d+\.\d+\.\d+)/);
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

function safeParseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function run(cli: string, args: string[]): Promise<RunResult> {
  const res = await runAllowingFailure(cli, args);
  if (res.exitCode !== 0) {
    throw new Error(
      `${cli} ${args.join(" ")} failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`,
    );
  }
  return res;
}

export async function runAllowingFailure(
  cli: string,
  args: string[],
  opts: SpawnOptions = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      reject(new Error(`failed to spawn ${cli}: ${err.message}`));
    });
    child.on("exit", (code) => {
      resolve({ exitCode: code ?? 0, stdout, stderr });
    });
  });
}
