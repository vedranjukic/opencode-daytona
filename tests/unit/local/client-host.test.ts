import { describe, it, expect } from "vitest";
import { clientHostForBindAddress } from "../../../src/local/client-host.js";

describe("clientHostForBindAddress", () => {
  it("maps all-interfaces binds to loopback", () => {
    expect(clientHostForBindAddress("0.0.0.0")).toBe("127.0.0.1");
    expect(clientHostForBindAddress("::")).toBe("127.0.0.1");
    expect(clientHostForBindAddress("[::]")).toBe("127.0.0.1");
    expect(clientHostForBindAddress("*")).toBe("127.0.0.1");
  });

  it("uses fallback for empty / whitespace", () => {
    expect(clientHostForBindAddress("")).toBe("127.0.0.1");
    expect(clientHostForBindAddress("  ")).toBe("127.0.0.1");
    expect(clientHostForBindAddress("", "10.0.0.1")).toBe("10.0.0.1");
  });

  it("preserves concrete interface addresses", () => {
    expect(clientHostForBindAddress("127.0.0.1")).toBe("127.0.0.1");
    expect(clientHostForBindAddress("192.168.1.5")).toBe("192.168.1.5");
    expect(clientHostForBindAddress("10.0.0.2")).toBe("10.0.0.2");
  });

  it("normalizes IPv4-mapped loopback", () => {
    expect(clientHostForBindAddress("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(clientHostForBindAddress("[::ffff:127.0.0.1]")).toBe("127.0.0.1");
  });
});
