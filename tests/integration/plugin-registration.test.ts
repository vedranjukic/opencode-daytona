import { describe, it, expect, vi } from "vitest";
import plugin from "../../src/index.js";

describe("plugin registration", () => {
  it("registers a 'daytona' workspace adaptor via experimental_workspace.register", async () => {
    const register = vi.fn();
    const hooks = await plugin(
      {
        // minimal PluginInput surface; plugin code must not rely on anything else.
        experimental_workspace: { register },
        // rest are intentionally undefined — casts below for test convenience.
      } as any,
      {
        // options come from opencode.jsonc plugin config;
        // we pass nothing so plugin must bootstrap without a config object here.
      },
    );
    expect(hooks).toBeTypeOf("object");
    expect(register).toHaveBeenCalledWith("daytona", expect.objectContaining({
      name: expect.any(String),
      description: expect.any(String),
      configure: expect.any(Function),
      create: expect.any(Function),
      remove: expect.any(Function),
      target: expect.any(Function),
    }));
  });

  it("does NOT register 'container' when the config section is absent", async () => {
    const register = vi.fn();
    await plugin(
      { experimental_workspace: { register } } as any,
      {
        daytona: { api: { key: "k", url: "https://example.test" } },
      },
    );
    const types = register.mock.calls.map((c) => c[0]);
    expect(types).toContain("daytona");
    expect(types).not.toContain("container");
  });

  it("registers a 'container' adaptor alongside 'daytona' when config.container is present (runtime: docker explicit)", async () => {
    const register = vi.fn();
    await plugin(
      { experimental_workspace: { register } } as any,
      {
        daytona: { api: { key: "k", url: "https://example.test" } },
        container: {
          runtime: "docker",
          image: "opencode/workspace:latest",
          workspaceRoot: "/workspace",
          publishHost: "127.0.0.1",
          extraMounts: [],
          extraEnv: {},
        },
      },
    );
    const types = register.mock.calls.map((c) => c[0]);
    expect(types).toContain("daytona");
    expect(types).toContain("container");

    const containerCall = register.mock.calls.find((c) => c[0] === "container");
    expect(containerCall).toBeDefined();
    expect(containerCall![1]).toEqual(
      expect.objectContaining({
        name: expect.any(String),
        description: expect.any(String),
        configure: expect.any(Function),
        create: expect.any(Function),
        remove: expect.any(Function),
        target: expect.any(Function),
      }),
    );
  });
});
