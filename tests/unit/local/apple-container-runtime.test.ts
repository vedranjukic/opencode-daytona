import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import type { Readable } from "node:stream";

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

import { AppleContainerRuntime } from "../../../src/local/apple-container.js";

describe("AppleContainerRuntime", () => {
  const savedHostOverride = process.env.OPENCODE_APPLE_CONTAINER_HOST;
  beforeEach(() => {
    spawnCalls.length = 0;
    spawnQueue.length = 0;
    delete process.env.OPENCODE_APPLE_CONTAINER_HOST;
  });
  afterEach(() => {
    if (savedHostOverride === undefined) delete process.env.OPENCODE_APPLE_CONTAINER_HOST;
    else process.env.OPENCODE_APPLE_CONTAINER_HOST = savedHostOverride;
  });

  it("hostGatewayForContainer honors OPENCODE_APPLE_CONTAINER_HOST override first", async () => {
    process.env.OPENCODE_APPLE_CONTAINER_HOST = "10.1.2.3";
    const r = new AppleContainerRuntime();
    await expect(r.hostGatewayForContainer()).resolves.toBe("10.1.2.3");
    expect(spawnCalls.length).toBe(0);
  });

  it("hostGatewayForContainer falls back to `container system info` JSON", async () => {
    // `container system info --format json` — return a bridge gateway.
    spawnQueue.push({
      stdout: JSON.stringify({
        bridge: { gateway: "192.168.64.1" },
      }),
      exitCode: 0,
    });
    const r = new AppleContainerRuntime();
    await expect(r.hostGatewayForContainer()).resolves.toBe("192.168.64.1");
    expect(spawnCalls[0]!.args).toContain("info");
  });

  it("create() emits Apple-CLI-shaped argv (--env, --mount type=bind, --publish)", async () => {
    // no user override; system info returns gateway
    spawnQueue.push({
      stdout: JSON.stringify({ defaultNetwork: { gateway: "192.168.64.1" } }),
      exitCode: 0,
    });
    // `container run -d ...` — returns id
    spawnQueue.push({ stdout: "ac-id-42\n", exitCode: 0 });
    // `container inspect ac-id-42`
    spawnQueue.push({
      stdout: JSON.stringify([
        {
          id: "ac-id-42",
          name: "opencode-test",
          labels: { "managed-by": "opencode-daytona" },
          status: "running",
          networkSettings: {
            ports: {
              "4098/tcp": [{ hostIp: "127.0.0.1", hostPort: "50001" }],
            },
          },
        },
      ]),
      exitCode: 0,
    });

    const r = new AppleContainerRuntime();
    const inst = await r.create({
      image: "opencode/workspace:latest",
      name: "opencode-test",
      envVars: { FOO: "bar" },
      mounts: [
        { hostPath: "/tmp/wt", containerPath: "/workspace" },
        { hostPath: "/tmp/ca.pem", containerPath: "/mnt/opencode/ca.pem", readOnly: true },
      ],
      publishPorts: [{ hostIp: "127.0.0.1", hostPort: 0, containerPort: 4098 }],
      labels: { "managed-by": "opencode-daytona" },
    });

    expect(inst.id).toBe("ac-id-42");
    expect(inst.state).toBe("running");
    expect(inst.publishedPorts[4098]).toEqual({
      hostIp: "127.0.0.1",
      hostPort: 50001,
    });

    // system info was first (for gateway)
    expect(spawnCalls[0]!.args).toContain("info");

    // run argv
    const runCall = spawnCalls[1]!;
    expect(runCall.cli).toBe("container");
    expect(runCall.args.slice(0, 4)).toEqual(["run", "-d", "--name", "opencode-test"]);
    expect(runCall.args).toContain("--env");
    expect(runCall.args).toContain("FOO=bar");
    expect(runCall.args).toContain("--mount");
    expect(runCall.args).toContain("type=bind,source=/tmp/wt,target=/workspace");
    expect(runCall.args).toContain(
      "type=bind,source=/tmp/ca.pem,target=/mnt/opencode/ca.pem,readonly",
    );
    expect(runCall.args).toContain("--publish");
    expect(runCall.args).toContain("127.0.0.1::4098");
    // host.docker.internal wired to resolved gateway
    expect(runCall.args).toContain("--add-host");
    expect(runCall.args).toContain("host.docker.internal:192.168.64.1");

    // image at the end
    expect(runCall.args[runCall.args.length - 1]).toBe("opencode/workspace:latest");
  });

  it("list() filters by managed-by label on the JSON payload", async () => {
    // container ls -a --format json — includes one of our containers and one alien
    spawnQueue.push({
      stdout: JSON.stringify([
        { id: "mine", labels: { "managed-by": "opencode-daytona" } },
        { id: "someone-elses", labels: { "managed-by": "other" } },
      ]),
      exitCode: 0,
    });
    // inspect mine
    spawnQueue.push({
      stdout: JSON.stringify([
        {
          id: "mine",
          name: "mine",
          labels: { "managed-by": "opencode-daytona" },
          status: "stopped",
          networkSettings: { ports: {} },
        },
      ]),
      exitCode: 0,
    });

    const r = new AppleContainerRuntime();
    const list = await r.list();
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe("mine");
  });
});
