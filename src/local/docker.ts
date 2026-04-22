/**
 * Docker runtime — shells out to the `docker` CLI.
 *
 * We deliberately avoid `dockerode` / raw REST to keep the
 * dependency surface small and to work unmodified against anything
 * speaking the docker CLI (Docker Desktop, OrbStack, Podman with the
 * docker-compat shim, colima, …).
 */

import { spawn, type SpawnOptions } from "node:child_process";
import type {
  ContainerCreateOpts,
  ContainerInstance,
  ContainerRuntime,
  ContainerRuntimeKind,
} from "./container.js";
import { clientHostForBindAddress } from "./client-host.js";

export class DockerRuntime implements ContainerRuntime {
  readonly kind: ContainerRuntimeKind = "docker";
  private readonly cli: string;

  constructor(opts: { cli?: string } = {}) {
    this.cli = opts.cli ?? "docker";
  }

  /**
   * Docker Desktop on macOS/Windows resolves `host.docker.internal`
   * natively. On Linux we explicitly wire it via `--add-host` in
   * `create()`, so the hostname is the same in both places — every
   * `buildWorkspaceEnv()` URL becomes portable.
   */
  async hostGatewayForContainer(): Promise<string> {
    return "host.docker.internal";
  }

  async create(opts: ContainerCreateOpts): Promise<ContainerInstance> {
    const args: string[] = ["run", "-d", "--name", opts.name];

    for (const [k, v] of Object.entries(opts.labels)) {
      args.push("--label", `${k}=${v}`);
    }
    for (const [k, v] of Object.entries(opts.envVars)) {
      args.push("-e", `${k}=${v}`);
    }
    for (const m of opts.mounts) {
      const suffix = m.readOnly ? ":ro" : "";
      args.push("-v", `${m.hostPath}:${m.containerPath}${suffix}`);
    }
    for (const p of opts.publishPorts) {
      const host = p.hostIp ?? "127.0.0.1";
      const hostPort = p.hostPort > 0 ? String(p.hostPort) : "";
      args.push("-p", `${host}:${hostPort}:${p.containerPort}`);
    }
    // On Linux, `host-gateway` resolves to the host's bridge IP.
    // Docker Desktop already resolves `host.docker.internal`
    // natively, but the explicit flag is harmless there and makes
    // the Linux case work too.
    args.push("--add-host", "host.docker.internal:host-gateway");
    for (const h of opts.addHosts ?? []) {
      // Skip an exact duplicate of the default above.
      if (h.name === "host.docker.internal" && h.ip === "host-gateway") continue;
      args.push("--add-host", `${h.name}:${h.ip}`);
    }
    if (opts.workdir) {
      args.push("-w", opts.workdir);
    }
    args.push(opts.image);

    const { stdout } = await run(this.cli, args);
    const id = stdout.trim();
    if (!id) {
      throw new Error("docker run returned an empty container id");
    }
    return this.get(id);
  }

  async get(id: string): Promise<ContainerInstance> {
    const { stdout } = await run(this.cli, ["inspect", id]);
    const parsed: unknown = safeParseJson(stdout);
    const first = Array.isArray(parsed) ? (parsed[0] as DockerInspect) : null;
    if (!first) {
      throw new Error(`docker inspect ${id}: empty result`);
    }
    return new DockerContainerInstance(this.cli, first);
  }

  async list(): Promise<ContainerInstance[]> {
    const { stdout } = await run(this.cli, [
      "ps",
      "-a",
      "--filter",
      "label=managed-by=opencode-daytona",
      "--format",
      "{{.ID}}",
    ]);
    const ids = stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const out: ContainerInstance[] = [];
    for (const id of ids) {
      try {
        out.push(await this.get(id));
      } catch {
        /* container may have been deleted between ps and inspect */
      }
    }
    return out;
  }
}

// ── Instance implementation ─────────────────────────────────────────

interface DockerInspect {
  Id: string;
  Name: string;
  Config: { Labels?: Record<string, string> };
  State: {
    Running: boolean;
    Status: string;
  };
  NetworkSettings: {
    Ports?: Record<
      string,
      Array<{ HostIp: string; HostPort: string }> | null
    > | null;
  };
}

export class DockerContainerInstance implements ContainerInstance {
  readonly id: string;
  readonly name: string;
  readonly labels: Record<string, string>;
  state: "running" | "stopped" | "gone";
  readonly publishedPorts: Record<number, { hostIp: string; hostPort: number }>;
  private readonly cli: string;

  constructor(cli: string, inspect: DockerInspect) {
    this.cli = cli;
    this.id = inspect.Id;
    this.name = (inspect.Name ?? "").replace(/^\//, "");
    this.labels = inspect.Config?.Labels ?? {};
    this.state = mapState(inspect.State);
    this.publishedPorts = mapPorts(inspect.NetworkSettings?.Ports);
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
      // If the container is already gone, treat as success.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/No such container/i.test(msg)) throw err;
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

function mapState(state: DockerInspect["State"]): "running" | "stopped" | "gone" {
  if (!state) return "gone";
  if (state.Running) return "running";
  if (state.Status === "removing") return "gone";
  return "stopped";
}

function mapPorts(
  raw: DockerInspect["NetworkSettings"]["Ports"],
): Record<number, { hostIp: string; hostPort: number }> {
  const out: Record<number, { hostIp: string; hostPort: number }> = {};
  if (!raw) return out;
  for (const [key, bindings] of Object.entries(raw)) {
    if (!bindings || bindings.length === 0) continue;
    const containerPort = parseInt(key.split("/")[0] ?? "", 10);
    if (!Number.isFinite(containerPort)) continue;
    // Prefer the first non-0.0.0.0 binding for a cleaner URL; fall
    // back to whatever we got.
    const pick =
      bindings.find((b) => b.HostIp && b.HostIp !== "0.0.0.0") ?? bindings[0];
    if (!pick) continue;
    const hostPort = parseInt(pick.HostPort, 10);
    if (!Number.isFinite(hostPort)) continue;
    out[containerPort] = {
      hostIp: clientHostForBindAddress(pick.HostIp || "127.0.0.1"),
      hostPort,
    };
  }
  return out;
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

/**
 * Run a CLI, throwing on non-zero exit with both streams surfaced in
 * the error message. Used for operations whose failure we want to
 * propagate.
 */
async function run(cli: string, args: string[]): Promise<RunResult> {
  const res = await runAllowingFailure(cli, args);
  if (res.exitCode !== 0) {
    throw new Error(
      `${cli} ${args.join(" ")} failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`,
    );
  }
  return res;
}

/** Run and always return the result, even on non-zero exit. */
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
