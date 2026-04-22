import { describe, it, expect } from "vitest";
import type { ContainerSection } from "../../../src/config.js";
import {
  pickRuntime,
  type ContainerRuntime,
} from "../../../src/local/container.js";

function baseCfg(runtime: ContainerSection["runtime"]): ContainerSection {
  return {
    runtime,
    image: "x",
    workspaceRoot: "/workspace",
    publishHost: "127.0.0.1",
    extraMounts: [],
    extraEnv: {},
  };
}

const dockerSentinel: ContainerRuntime = {
  kind: "docker",
  async hostGatewayForContainer() {
    return "host.docker.internal";
  },
  async create() {
    throw new Error("not used in dispatch test");
  },
  async get() {
    throw new Error("not used in dispatch test");
  },
  async list() {
    return [];
  },
};

const appleSentinel: ContainerRuntime = {
  kind: "apple-container",
  async hostGatewayForContainer() {
    return "192.168.64.1";
  },
  async create() {
    throw new Error("not used in dispatch test");
  },
  async get() {
    throw new Error("not used in dispatch test");
  },
  async list() {
    return [];
  },
};

describe("pickRuntime", () => {
  it("runtime='docker' returns the injected Docker runtime regardless of platform", async () => {
    const r = await pickRuntime(baseCfg("docker"), {
      docker: () => dockerSentinel,
      apple: () => appleSentinel,
      hasCli: async () => false,
    });
    expect(r).toBe(dockerSentinel);
  });

  it("runtime='apple-container' returns the injected Apple runtime", async () => {
    const r = await pickRuntime(baseCfg("apple-container"), {
      docker: () => dockerSentinel,
      apple: () => appleSentinel,
      hasCli: async () => false,
    });
    expect(r).toBe(appleSentinel);
  });

  it("runtime='auto' on darwin with container CLI prefers Apple", async () => {
    const saved = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const r = await pickRuntime(baseCfg("auto"), {
        docker: () => dockerSentinel,
        apple: () => appleSentinel,
        hasCli: async (name) => name === "container",
      });
      expect(r).toBe(appleSentinel);
    } finally {
      if (saved) Object.defineProperty(process, "platform", saved);
    }
  });

  it("runtime='auto' on darwin without container CLI falls back to Docker", async () => {
    const saved = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const r = await pickRuntime(baseCfg("auto"), {
        docker: () => dockerSentinel,
        apple: () => appleSentinel,
        hasCli: async (name) => name === "docker",
      });
      expect(r).toBe(dockerSentinel);
    } finally {
      if (saved) Object.defineProperty(process, "platform", saved);
    }
  });

  it("runtime='auto' on linux ignores apple-container even if hasCli says it's there", async () => {
    const saved = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      const r = await pickRuntime(baseCfg("auto"), {
        docker: () => dockerSentinel,
        apple: () => appleSentinel,
        hasCli: async () => true,
      });
      expect(r).toBe(dockerSentinel);
    } finally {
      if (saved) Object.defineProperty(process, "platform", saved);
    }
  });

  it("runtime='auto' throws when neither CLI is available", async () => {
    await expect(
      pickRuntime(baseCfg("auto"), {
        docker: () => dockerSentinel,
        apple: () => appleSentinel,
        hasCli: async () => false,
      }),
    ).rejects.toThrow(/neither `container` nor `docker` is on PATH/);
  });
});
