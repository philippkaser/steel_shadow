/**
 * Where the client looks for the raid server.
 *
 * This is one pure function and it would not normally be worth a suite, except
 * that getting it wrong is invisible in dev and fatal in a deployment: the
 * client hardcoded `ws://host:8080/ws`, which works on a machine where 8080 is
 * open and fails on a network that only allows port 80 — and the failure is a
 * websocket that never opens, with nothing on screen naming the cause.
 *
 * A websocket is an HTTP Upgrade on an ordinary HTTP connection, not a second
 * connection needing a second port, so the same-origin form is the one that
 * makes a port-80-only network work. These tests pin both shapes.
 */

import { describe, expect, test } from "bun:test";
import {
  DEV_RAID_PORT,
  raidHttpOrigin,
  raidUrlOverride,
  resolveRaidUrl,
  type UrlContext,
} from "../src/net/raidUrl.ts";

function at(url: string): UrlContext {
  const u = new URL(url);
  return { protocol: u.protocol, hostname: u.hostname, host: u.host, search: u.search };
}

describe("resolveRaidUrl", () => {
  test("a built bundle is same-origin and names no port", () => {
    // The whole point: port 80 is implicit in `ws://`, so a game served from
    // http://host/ reaches its raid server without 8080 being open anywhere.
    expect(resolveRaidUrl(at("http://game.example/"), false)).toBe("ws://game.example/ws");
    expect(resolveRaidUrl(at("http://10.0.0.4/"), false)).toBe("ws://10.0.0.4/ws");
  });

  test("a built bundle on a non-default port keeps that port", () => {
    // `host` carries the port and `hostname` does not — using the wrong one
    // here is how this silently works on :80 and breaks everywhere else.
    expect(resolveRaidUrl(at("http://game.example:8443/"), false)).toBe(
      "ws://game.example:8443/ws",
    );
  });

  test("https upgrades the socket to wss", () => {
    // A page served over TLS may not open an insecure socket: the browser
    // blocks it as mixed content and the symptom is a socket that never opens.
    expect(resolveRaidUrl(at("https://game.example/"), false)).toBe("wss://game.example/ws");
    expect(resolveRaidUrl(at("https://game.example:8443/"), false)).toBe(
      "wss://game.example:8443/ws",
    );
  });

  test("dev names the raid port, because dev is two processes", () => {
    // One port cannot carry two processes. `bun run dev` serves the bundle with
    // HMR on one and the raid server on another, so same-origin is wrong there
    // and only there.
    expect(resolveRaidUrl(at("http://localhost:3000/"), true)).toBe(
      `ws://localhost:${DEV_RAID_PORT}/ws`,
    );
    // Including when the client dev server is itself on 80.
    expect(resolveRaidUrl(at("http://localhost/"), true)).toBe(
      `ws://localhost:${DEV_RAID_PORT}/ws`,
    );
  });

  test("?raid= overrides both shapes", () => {
    // The escape hatch for everything neither shape covers: another machine, a
    // proxy in front, or a dev client pointed at a deployed server.
    const target = "ws://192.168.1.50:9000/ws";
    for (const isDev of [true, false]) {
      expect(resolveRaidUrl(at(`http://localhost:3000/?raid=${target}`), isDev)).toBe(target);
      expect(resolveRaidUrl(at(`https://game.example/?raid=${target}`), isDev)).toBe(target);
    }
  });

  test("the override survives other query parameters", () => {
    // `?lab=1&raid=…&debug=1` is an ordinary thing to type.
    const loc = at("http://localhost:3000/?lab=1&raid=ws://box:9/ws&debug=1");
    expect(resolveRaidUrl(loc, true)).toBe("ws://box:9/ws");
  });

  test("no override is null rather than empty string", () => {
    expect(raidUrlOverride("")).toBeNull();
    expect(raidUrlOverride("?lab=1")).toBeNull();
    expect(raidUrlOverride("?raid=ws://x/ws")).toBe("ws://x/ws");
  });
});

describe("raidHttpOrigin", () => {
  test("derives the http origin for /health and the feel lab", () => {
    expect(raidHttpOrigin("ws://game.example/ws")).toBe("http://game.example");
    expect(raidHttpOrigin("ws://localhost:8080/ws")).toBe("http://localhost:8080");
  });

  test("wss becomes https, not httpss", () => {
    // `replace(/^ws/, "http")` on "wss://" is the obvious way to get this
    // wrong, and it produces a URL that fails at fetch time rather than here.
    expect(raidHttpOrigin("wss://game.example/ws")).toBe("https://game.example");
  });

  test("round-trips whatever resolveRaidUrl produced", () => {
    for (const [url, isDev] of [
      ["http://game.example/", false],
      ["https://game.example/", false],
      ["http://localhost:3000/", true],
    ] as const) {
      const ws = resolveRaidUrl(at(url), isDev);
      const http = raidHttpOrigin(ws);
      // Same scheme security, same authority, and parseable.
      expect(() => new URL(http)).not.toThrow();
      expect(new URL(http).host).toBe(new URL(ws.replace(/^ws/, "http")).host);
      expect(http.startsWith("https:")).toBe(ws.startsWith("wss:"));
    }
  });
});
