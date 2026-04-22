import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import type { Readable } from "node:stream";

// ── child_process.spawn mock ──────────────────────────────────────

type SpawnResult = {
  stdout: string;
  stderr?: string;
  exitCode?: number;
};

interface FakeSpawnCall {
  cli: string;
  args: string[];
}

const spawnCalls: FakeSpawnCall[] = [];
const spawnQueue: SpawnResult[] = [];

vi.mock("node:child_process", () => {
  const actual = {
    spawn: (
      cli: string,
      args: string[],
    ): EventEmitter & { stdout: Readable; stderr: Readable } => {
      spawnCalls.push({ cli, args });
      const child = new EventEmitter() as EventEmitter & {
        stdout: Readable;
        stderr: Readable;
      };
      const stdout = new EventEmitter() as Readable;
      const stderr = new EventEmitter() as Readable;
      child.stdout = stdout;
      child.stderr = stderr;

      const result = spawnQueue.shift() ?? { stdout: "", exitCode: 0 };
      setImmediate(() => {
        if (result.stdout) stdout.emit("data", Buffer.from(result.stdout));
        if (result.stderr) stderr.emit("data", Buffer.from(result.stderr));
        child.emit("exit", result.exitCode ?? 0);
      });
      return child;
    },
  };
  return { ...actual, default: actual };
});

// Import AFTER the mock is in place.
import { DockerRuntime } from "../../../src/local/docker.js";

describe("DockerRuntime", () => {
  beforeEach(() => {
    spawnCalls.length = 0;
    spawnQueue.length = 0;
  });

  afterEach(() => {
    spawnCalls.length = 0;
    spawnQueue.length = 0;
  });

  it("hostGatewayForContainer returns host.docker.internal", async () => {
    const r = new DockerRuntime();
    await expect(r.hostGatewayForContainer()).resolves.toBe(
      "host.docker.internal",
    );
  });

  it("create() builds the expected docker run argv and parses inspect", async () => {
    // First call: `docker run -d ...` returns the container id
    spawnQueue.push({ stdout: "container-abc123\n", exitCode: 0 });
    // Second call: `docker inspect <id>` returns JSON
    spawnQueue.push({
      stdout: JSON.stringify([
        {
          Id: "container-abc123",
          Name: "/opencode-test",
          Config: { Labels: { "managed-by": "opencode-daytona", role: "workspace" } },
          State: { Running: true, Status: "running" },
          NetworkSettings: {
            Ports: {
              "4098/tcp": [{ HostIp: "127.0.0.1", HostPort: "49872" }],
            },
          },
        },
      ]),
      exitCode: 0,
    });

    const r = new DockerRuntime();
    const inst = await r.create({
      image: "opencode/workspace:latest",
      name: "opencode-test",
      envVars: { HTTPS_PROXY: "http://host.docker.internal:9000", SECRET: "v" },
      mounts: [
        { hostPath: "/tmp/wt", containerPath: "/workspace" },
        { hostPath: "/tmp/ca.pem", containerPath: "/mnt/opencode/ca.pem", readOnly: true },
      ],
      publishPorts: [
        { hostIp: "127.0.0.1", hostPort: 0, containerPort: 4098 },
      ],
      labels: { "managed-by": "opencode-daytona", role: "workspace" },
      addHosts: [{ name: "example.test", ip: "10.1.2.3" }],
      workdir: "/workspace",
    });

    expect(inst.id).toBe("container-abc123");
    expect(inst.state).toBe("running");
    expect(inst.publishedPorts[4098]).toEqual({
      hostIp: "127.0.0.1",
      hostPort: 49872,
    });
    expect(inst.labels["managed-by"]).toBe("opencode-daytona");

    // ── argv assertions ─────────────────────────────────────────
    const runCall = spawnCalls[0]!;
    expect(runCall.cli).toBe("docker");
    // "run -d --name ..." header
    expect(runCall.args.slice(0, 4)).toEqual(["run", "-d", "--name", "opencode-test"]);

    // Labels present
    expect(runCall.args).toContain("--label");
    expect(runCall.args).toContain("managed-by=opencode-daytona");
    // Env
    expect(runCall.args).toContain("-e");
    expect(runCall.args).toContain("HTTPS_PROXY=http://host.docker.internal:9000");
    expect(runCall.args).toContain("SECRET=v");
    // Mounts, including readOnly suffix
    expect(runCall.args).toContain("-v");
    expect(runCall.args).toContain("/tmp/wt:/workspace");
    expect(runCall.args).toContain("/tmp/ca.pem:/mnt/opencode/ca.pem:ro");
    // Ephemeral port publish
    expect(runCall.args).toContain("-p");
    expect(runCall.args).toContain("127.0.0.1::4098");
    // host-gateway default + user-supplied add-host
    expect(runCall.args).toContain("host.docker.internal:host-gateway");
    expect(runCall.args).toContain("example.test:10.1.2.3");
    // Workdir + image
    expect(runCall.args).toContain("-w");
    expect(runCall.args).toContain("/workspace");
    expect(runCall.args[runCall.args.length - 1]).toBe("opencode/workspace:latest");

    // inspect was the second call
    expect(spawnCalls[1]!.args).toEqual(["inspect", "container-abc123"]);
  });

  it("delete() treats 'No such container' as success", async () => {
    // inspect
    spawnQueue.push({
      stdout: JSON.stringify([
        {
          Id: "id-1",
          Name: "/n",
          Config: { Labels: {} },
          State: { Running: false, Status: "exited" },
          NetworkSettings: { Ports: null },
        },
      ]),
      exitCode: 0,
    });
    // rm -f fails with "No such container"
    spawnQueue.push({
      stdout: "",
      stderr: "Error: No such container: id-1",
      exitCode: 1,
    });

    const r = new DockerRuntime();
    const inst = await r.get("id-1");
    await expect(inst.delete()).resolves.toBeUndefined();
    expect(inst.state).toBe("gone");
  });

  it("list() filters by managed-by label", async () => {
    // docker ps -a --filter label=managed-by=opencode-daytona
    spawnQueue.push({ stdout: "id-a\nid-b\n", exitCode: 0 });
    // inspect id-a
    spawnQueue.push({
      stdout: JSON.stringify([
        {
          Id: "id-a",
          Name: "/a",
          Config: { Labels: { "managed-by": "opencode-daytona" } },
          State: { Running: true, Status: "running" },
          NetworkSettings: { Ports: {} },
        },
      ]),
      exitCode: 0,
    });
    // inspect id-b
    spawnQueue.push({
      stdout: JSON.stringify([
        {
          Id: "id-b",
          Name: "/b",
          Config: { Labels: { "managed-by": "opencode-daytona" } },
          State: { Running: false, Status: "exited" },
          NetworkSettings: { Ports: {} },
        },
      ]),
      exitCode: 0,
    });

    const r = new DockerRuntime();
    const list = await r.list();
    expect(list.map((c) => c.id)).toEqual(["id-a", "id-b"]);

    // ps call shape
    const psCall = spawnCalls[0]!;
    expect(psCall.args).toContain("ps");
    expect(psCall.args).toContain("-a");
    expect(psCall.args).toContain("--filter");
    expect(psCall.args).toContain("label=managed-by=opencode-daytona");
  });

  it("mapPorts normalizes 0.0.0.0 bindings to loopback for client URLs", async () => {
    spawnQueue.push({
      stdout: JSON.stringify([
        {
          Id: "c-wild",
          Name: "/wild",
          Config: { Labels: {} },
          State: { Running: true, Status: "running" },
          NetworkSettings: {
            Ports: {
              "4098/tcp": [{ HostIp: "0.0.0.0", HostPort: "55001" }],
            },
          },
        },
      ]),
      exitCode: 0,
    });

    const r = new DockerRuntime();
    const inst = await r.get("c-wild");
    expect(inst.publishedPorts[4098]).toEqual({
      hostIp: "127.0.0.1",
      hostPort: 55001,
    });
  });

  it("non-zero exits throw with stderr included in the message", async () => {
    spawnQueue.push({
      stdout: "",
      stderr: "Error: image not found",
      exitCode: 125,
    });
    const r = new DockerRuntime();
    await expect(r.get("nope")).rejects.toThrow(/image not found/);
  });
});
