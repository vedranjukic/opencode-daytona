import { describe, it, expect } from "vitest";
import { parseSshCommand } from "../../src/ssh/client.js";

describe("ssh/client — sshCommand parser", () => {
  it("parses a standard Daytona ssh command", () => {
    const parsed = parseSshCommand(
      "ssh -i /tmp/keys/abc -p 2222 daytona-xyz@ssh.app.daytona.io",
    );
    expect(parsed).toEqual({
      user: "daytona-xyz",
      host: "ssh.app.daytona.io",
      port: 2222,
      identityFile: "/tmp/keys/abc",
    });
  });

  it("defaults port to 22 when not specified", () => {
    const parsed = parseSshCommand(
      "ssh -i /tmp/keys/abc daytona-xyz@ssh.app.daytona.io",
    );
    expect(parsed.port).toBe(22);
  });

  it("tolerates -o options interleaved", () => {
    const parsed = parseSshCommand(
      "ssh -o StrictHostKeyChecking=no -i /tmp/id user@host -p 22",
    );
    expect(parsed.user).toBe("user");
    expect(parsed.host).toBe("host");
    expect(parsed.identityFile).toBe("/tmp/id");
  });

  it("throws on malformed command", () => {
    expect(() => parseSshCommand("not-ssh")).toThrow();
    expect(() => parseSshCommand("ssh user-without-host")).toThrow();
  });

  it("returns null identityFile for username-token grants (no -i)", () => {
    // New Daytona API returns a bare `ssh <token>@host` where the token
    // in the username is itself the bearer credential.
    const parsed = parseSshCommand(
      "ssh kDjXZkWhICeqRAsTOQYMEyLZhbcW22XK@ssh.app.daytona.io",
    );
    expect(parsed).toEqual({
      user: "kDjXZkWhICeqRAsTOQYMEyLZhbcW22XK",
      host: "ssh.app.daytona.io",
      port: 22,
      identityFile: null,
    });
  });
});
