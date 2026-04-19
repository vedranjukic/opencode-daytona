import { describe, it, expect } from "vitest";
import { synthesizeGithubSecrets } from "../../src/github-auth.js";
import type { Secret } from "../../src/config.js";

describe("github-auth/synthesizeGithubSecrets", () => {
  it("returns [] when no token", () => {
    expect(synthesizeGithubSecrets(undefined, [])).toEqual([]);
    expect(synthesizeGithubSecrets("", [])).toEqual([]);
  });

  it("emits github.com + api.github.com basic secrets when token is set", () => {
    const out = synthesizeGithubSecrets("ghp_abc", []);
    expect(out).toHaveLength(2);
    expect(out.map((s) => s.domain).sort()).toEqual([
      "api.github.com",
      "github.com",
    ]);
    for (const s of out) {
      expect(s.name).toBe("GITHUB_TOKEN");
      expect(s.authType).toBe("basic");
      expect(s.value).toBe("x-access-token:ghp_abc");
    }
  });

  it("skips domains the user has already configured", () => {
    const userSecret: Secret = {
      name: "MY_OWN_GH",
      domain: "github.com",
      authType: "bearer",
      value: "custom",
    };
    const out = synthesizeGithubSecrets("ghp_abc", [userSecret]);
    expect(out).toHaveLength(1);
    expect(out[0]?.domain).toBe("api.github.com");
  });

  it("emits nothing when both github domains are user-claimed", () => {
    const existing: Secret[] = [
      {
        name: "A",
        domain: "github.com",
        authType: "bearer",
        value: "v1",
      },
      {
        name: "B",
        domain: "api.github.com",
        authType: "bearer",
        value: "v2",
      },
    ];
    expect(synthesizeGithubSecrets("ghp_abc", existing)).toEqual([]);
  });
});
