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
});
