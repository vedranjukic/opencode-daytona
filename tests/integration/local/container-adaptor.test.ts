import { describe, it, expect, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import type { WorkspaceInfo } from "@opencode-ai/plugin";
import { createContainerAdaptor } from "../../../src/local/container.js";
import type {
  ContainerCreateOpts,
  ContainerInstance,
  ContainerRuntime,
  ContainerRuntimeKind,
} from "../../../src/local/container.js";
import { LocalProxyDaemon } from "../../../src/local/proxy-daemon.js";
import type { DaytonaPluginConfig } from "../../../src/config.js";
import {
  makeTmpDir,
  writeFiles,
  gitInit,
  gitCommitAll,
} from "../../fixtures/tmp-cwd.js";
import { startFakeOpenCodeServe } from "../../fixtures/fake-opencode-serve.js";

// ── Fake container runtime ──────────────────────────────────────────

class FakeContainerInstance implements ContainerInstance {
  readonly id: string;
  readonly name: string;
  readonly labels: Record<string, string>;
  state: "running" | "stopped" | "gone" = "running";
  readonly publishedPorts: Record<number, { hostIp: string; hostPort: number }>;
  readonly createOpts: ContainerCreateOpts;

  constructor(opts: ContainerCreateOpts, port: number) {
    this.createOpts = opts;
    this.id = `c-${randomUUID()}`;
    this.name = opts.name;
    this.labels = opts.labels;
    this.publishedPorts = {};
    for (const p of opts.publishPorts) {
      this.publishedPorts[p.containerPort] = {
        hostIp: p.hostIp ?? "127.0.0.1",
        hostPort: port,
      };
    }
  }
  async start() {
    this.state = "running";
  }
  async stop() {
    this.state = "stopped";
  }
  async delete() {
    this.state = "gone";
  }
  async exec() {
    return { exitCode: 0, stdout: "", stderr: "" };
  }
}

class FakeRuntime implements ContainerRuntime {
  readonly kind: ContainerRuntimeKind;
  readonly instances: FakeContainerInstance[] = [];
  private readonly fakePort: number;
  constructor(kind: ContainerRuntimeKind, fakePort: number) {
    this.kind = kind;
    this.fakePort = fakePort;
  }
  async hostGatewayForContainer() {
    return "host.docker.internal";
  }
  async create(opts: ContainerCreateOpts) {
    const inst = new FakeContainerInstance(opts, this.fakePort);
    this.instances.push(inst);
    return inst;
  }
  async get(id: string) {
    const found = this.instances.find((i) => i.id === id);
    if (!found) throw new Error(`no such fake container: ${id}`);
    return found;
  }
  async list() {
    return this.instances;
  }
}

// ── Config helpers ─────────────────────────────────────────────────

function makeConfig(container: DaytonaPluginConfig["container"]): DaytonaPluginConfig {
  return {
    daytona: {
      api: { key: "k", url: "https://example.test" },
      workspace: {
        snapshot: "t:latest",
        root: "/workspace",
        autoStopMinutes: 60,
        autoArchiveMinutes: 0,
      },
      proxy: {
        sandboxName: "p",
        snapshot: "p:latest",
        autoStopMinutes: 60,
      },
      providers: { anthropic: { apiKey: "ant-1" } },
      secrets: [
        { name: "STRIPE_KEY", domain: "api.stripe.com", authType: "bearer", value: "sk" },
      ],
      git: {},
      sync: { extraIgnore: [], forceSync: [] },
      worktree: {
        syncMode: "on-demand",
        syncIntervalMs: 5000,
        seedGit: "none",
        autoPullOnRemove: false,
        removeOnWorkspaceRemove: false,
      },
    },
    container,
  };
}

function makeWorkspaceInfo(overrides: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
  return {
    id: overrides.id ?? `wk-${randomUUID()}`,
    type: "container",
    name: overrides.name ?? "",
    branch: null,
    directory: null,
    extra: null,
    projectID: "proj-1",
    ...overrides,
  };
}

// ── Tests ──────────────────────────────────────────────────────────

describe("createContainerAdaptor (integration)", () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c();
    cleanups.length = 0;
  });

  it("configure() on a non-git cwd sets directory=cwd and seedStrategy=bind-cwd", async () => {
    const tmp = makeTmpDir();
    cleanups.push(tmp.cleanup);
    writeFiles(tmp.path, { "README.md": "hello" });

    const cfg = makeConfig({
      runtime: "docker",
      image: "opencode/workspace:latest",
      workspaceRoot: "/workspace",
      publishHost: "127.0.0.1",
      extraMounts: [],
      extraEnv: {},
    });

    const fake = new FakeRuntime("docker", 49000);
    const adaptor = await createContainerAdaptor({
      config: cfg,
      cwd: tmp.path,
      runtime: fake,
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
    });

    const info = await adaptor.configure(makeWorkspaceInfo());
    expect(info.directory).toBe(tmp.path);
    expect(info.branch).toBeNull();
    const extra = info.extra as { seedStrategy: string };
    expect(extra.seedStrategy).toBe("bind-cwd");
    await adaptor.dispose();
  });

  it("configure() on a git cwd allocates a worktree and fresh branch", async () => {
    const tmp = makeTmpDir();
    cleanups.push(tmp.cleanup);
    writeFiles(tmp.path, { "README.md": "hello" });
    gitInit(tmp.path);
    gitCommitAll(tmp.path);

    const cfg = makeConfig({
      runtime: "docker",
      image: "opencode/workspace:latest",
      workspaceRoot: "/workspace",
      publishHost: "127.0.0.1",
      extraMounts: [],
      extraEnv: {},
    });

    const fake = new FakeRuntime("docker", 49000);
    const adaptor = await createContainerAdaptor({
      config: cfg,
      cwd: tmp.path,
      runtime: fake,
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 0 },
    });

    const info = await adaptor.configure(makeWorkspaceInfo());
    expect(info.branch).toMatch(/^opencode\//);
    expect(info.directory).toMatch(/worktree/);
    const extra = info.extra as {
      seedStrategy: string;
      worktreeDirectory: string | null;
      worktreeBranch: string | null;
    };
    expect(extra.seedStrategy).toBe("worktree");
    expect(extra.worktreeBranch).toBe(info.branch);
    await adaptor.dispose();
  });

  it("create() materializes the worktree, starts a fake container, and health-polls the published URL", async () => {
    const tmp = makeTmpDir();
    cleanups.push(tmp.cleanup);
    writeFiles(tmp.path, { "README.md": "hello", "b.txt": "body" });
    gitInit(tmp.path);
    gitCommitAll(tmp.path);
    // Overlay a dirty file so the adaptor exercises overlayDirty.
    writeFiles(tmp.path, { "b.txt": "dirty" });

    const cfg = makeConfig({
      runtime: "docker",
      image: "opencode/workspace:latest",
      workspaceRoot: "/workspace",
      publishHost: "127.0.0.1",
      extraMounts: [
        { hostPath: "/host/extra", containerPath: "/mnt/extra", readOnly: true },
      ],
      extraEnv: { CUSTOM_VAR: "custom" },
    });

    // Fake opencode serve on a real loopback port so pollHealth
    // resolves via /config.
    const fakeServe = await startFakeOpenCodeServe();
    cleanups.push(() => fakeServe.close());
    const servePort = new URL(fakeServe.baseUrl).port;

    const fake = new FakeRuntime("docker", parseInt(servePort, 10));
    const adaptor = await createContainerAdaptor({
      config: cfg,
      cwd: tmp.path,
      runtime: fake,
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 20, intervalMs: 50 },
    });
    cleanups.push(() => adaptor.dispose());

    let info = await adaptor.configure(makeWorkspaceInfo({ name: "wk-a" }));
    await adaptor.create(info);

    expect(fake.instances).toHaveLength(1);
    const inst = fake.instances[0]!;
    // Image + workdir threaded from config.
    expect(inst.createOpts.image).toBe("opencode/workspace:latest");
    expect(inst.createOpts.workdir).toBe("/workspace");
    // Labels carry workspace.id.
    expect(inst.createOpts.labels["managed-by"]).toBe("opencode-daytona");
    expect(inst.createOpts.labels["workspace.id"]).toBe(info.id);
    // Worktree is bind-mounted at workspaceRoot (rw).
    const worktreeMount = inst.createOpts.mounts.find(
      (m) => m.containerPath === "/workspace",
    );
    expect(worktreeMount).toBeDefined();
    expect(worktreeMount!.readOnly).not.toBe(true);
    // CA PEM is mounted read-only at /mnt/opencode/ca.pem.
    const caMount = inst.createOpts.mounts.find(
      (m) => m.containerPath === "/mnt/opencode/ca.pem",
    );
    expect(caMount).toBeDefined();
    expect(caMount!.readOnly).toBe(true);
    // User's extraMounts merged in.
    const extra = inst.createOpts.mounts.find((m) => m.hostPath === "/host/extra");
    expect(extra).toBeDefined();
    expect(extra!.readOnly).toBe(true);
    // Env vars include workspace-level tagging + custom extraEnv.
    expect(inst.createOpts.envVars.OPENCODE_WORKSPACE_ID).toBe(info.id);
    expect(inst.createOpts.envVars.OPENCODE_PROJECT_ID).toBe("proj-1");
    expect(inst.createOpts.envVars.CUSTOM_VAR).toBe("custom");
    // Secret placeholder is present for the Stripe secret.
    expect(inst.createOpts.envVars.STRIPE_KEY).toMatch(
      /opencode-daytona-placeholder-STRIPE_KEY/,
    );
    // `target()` returns the published URL from the fake runtime.
    const tgt = await adaptor.target(info);
    expect(tgt.type).toBe("remote");
    if (tgt.type === "remote") {
      expect(String(tgt.url)).toBe(`http://127.0.0.1:${servePort}`);
    }
  });

  it("create() + target() survive a frozen WorkspaceInfo.extra (no in-place mutation)", async () => {
    const tmp = makeTmpDir();
    cleanups.push(tmp.cleanup);
    writeFiles(tmp.path, { "README.md": "hello" });
    gitInit(tmp.path);
    gitCommitAll(tmp.path);

    const cfg = makeConfig({
      runtime: "docker",
      image: "opencode/workspace:latest",
      workspaceRoot: "/workspace",
      publishHost: "127.0.0.1",
      extraMounts: [],
      extraEnv: {},
    });

    const fakeServe = await startFakeOpenCodeServe();
    cleanups.push(() => fakeServe.close());
    const servePort = new URL(fakeServe.baseUrl).port;

    const fake = new FakeRuntime("docker", parseInt(servePort, 10));
    const adaptor = await createContainerAdaptor({
      config: cfg,
      cwd: tmp.path,
      runtime: fake,
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 20, intervalMs: 50 },
    });
    cleanups.push(() => adaptor.dispose());

    let info = await adaptor.configure(makeWorkspaceInfo({ name: "wk-freeze" }));
    Object.freeze(info.extra);

    await expect(adaptor.create(info)).resolves.toBeUndefined();
    const tgt = await adaptor.target(info);
    expect(tgt.type).toBe("remote");
    if (tgt.type === "remote") {
      expect(String(tgt.url)).toBe(`http://127.0.0.1:${servePort}`);
    }
  });

  it("remove() deletes the container, releases the proxy handle, and keeps the worktree by default", async () => {
    const tmp = makeTmpDir();
    cleanups.push(tmp.cleanup);
    writeFiles(tmp.path, { "a.txt": "a" });
    gitInit(tmp.path);
    gitCommitAll(tmp.path);

    const cfg = makeConfig({
      runtime: "docker",
      image: "opencode/workspace:latest",
      workspaceRoot: "/workspace",
      publishHost: "127.0.0.1",
      extraMounts: [],
      extraEnv: {},
    });

    const fakeServe = await startFakeOpenCodeServe();
    cleanups.push(() => fakeServe.close());
    const servePort = parseInt(new URL(fakeServe.baseUrl).port, 10);

    const fake = new FakeRuntime("docker", servePort);
    // Skip spawn so LocalProxyDaemon doesn't try to run a real binary.
    const daemon = new LocalProxyDaemon({
      config: cfg.daytona,
      hostGateway: "host.docker.internal",
      skipSpawn: true,
    });

    const adaptor = await createContainerAdaptor({
      config: cfg,
      cwd: tmp.path,
      runtime: fake,
      daemon,
      healthPoll: { maxAttempts: 10, intervalMs: 50 },
    });
    cleanups.push(() => adaptor.dispose());

    const info = await adaptor.configure(makeWorkspaceInfo({ name: "wk-b" }));
    await adaptor.create(info);
    expect(daemon.activeRefs).toBe(1);

    await adaptor.remove(info);
    expect(fake.instances[0]!.state).toBe("gone");
    expect(daemon.activeRefs).toBe(0);
  });

  it("routes env URLs through the host gateway supplied by the runtime", async () => {
    const tmp = makeTmpDir();
    cleanups.push(tmp.cleanup);
    writeFiles(tmp.path, { "a.txt": "a" });
    gitInit(tmp.path);
    gitCommitAll(tmp.path);

    const cfg = makeConfig({
      runtime: "apple-container",
      image: "opencode/workspace:latest",
      workspaceRoot: "/workspace",
      publishHost: "127.0.0.1",
      extraMounts: [],
      extraEnv: {},
    });

    // Apple-style runtime that reports a custom gateway.
    class GatewayRuntime extends FakeRuntime {
      async hostGatewayForContainer() {
        return "192.168.64.1";
      }
    }

    const fakeServe = await startFakeOpenCodeServe();
    cleanups.push(() => fakeServe.close());
    const servePort = parseInt(new URL(fakeServe.baseUrl).port, 10);

    const fake = new GatewayRuntime("apple-container", servePort);
    const adaptor = await createContainerAdaptor({
      config: cfg,
      cwd: tmp.path,
      runtime: fake,
      skipLocalProxy: true,
      healthPoll: { maxAttempts: 10, intervalMs: 50 },
    });
    cleanups.push(() => adaptor.dispose());

    const info = await adaptor.configure(makeWorkspaceInfo());
    await adaptor.create(info);

    const inst = fake.instances[0]!;
    expect(inst.createOpts.envVars.HTTPS_PROXY).toMatch(/^http:\/\/192\.168\.64\.1:\d+$/);
    expect(inst.createOpts.envVars.ANTHROPIC_BASE_URL).toMatch(
      /^http:\/\/192\.168\.64\.1:\d+\/llm-proxy\/anthropic\/v1$/,
    );
    // The adaptor does NOT push an addHosts entry for
    // host.docker.internal — each runtime wires its own in create()
    // (Docker uses `host-gateway`, Apple uses the resolved IP), and
    // duplicating it here caused Docker to reject the argv with
    // "invalid IP address in add-host".
    const mapped = (inst.createOpts.addHosts ?? []).find(
      (h) => h.name === "host.docker.internal",
    );
    expect(mapped).toBeUndefined();
  });
});
