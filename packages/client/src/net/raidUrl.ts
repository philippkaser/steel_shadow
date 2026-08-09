/**
 * Where the raid server is, from the client's point of view.
 *
 * This is its own module rather than three lines in `App.tsx` because it is the
 * one piece of the client that has to be right in two deployment shapes at
 * once, and because a pure function can be tested where `App.tsx` cannot.
 *
 * Two shapes:
 *
 *  - **Dev** is two processes on two ports. `bun run dev` serves the client's
 *    bundle with HMR on one port and the raid server on another, and one port
 *    cannot carry two processes, so the client has to name the raid port.
 *  - **A built bundle is same-origin.** The raid server serves the static
 *    bundle itself and upgrades `/ws` on the same listener, so the game is one
 *    process on one port, `http://host/`, and the websocket needs no port of
 *    its own. This is what makes the whole thing reachable on a network that
 *    only allows port 80 — a websocket is an HTTP Upgrade on an ordinary HTTP
 *    connection, not a second connection needing a second port.
 *
 * `ws://` defaults to port 80 and `wss://` to 443, which is exactly why the
 * same-origin form carries no port at all.
 */

/** The parts of `window.location` this needs. Passed in so it can be tested. */
export interface UrlContext {
  /** `"http:"` or `"https:"`. */
  protocol: string;
  /** Host without the port. */
  hostname: string;
  /** Host WITH the port, when there is a non-default one. */
  host: string;
  /** Query string, leading `?` included. */
  search: string;
}

/**
 * The raid server's port in dev.
 *
 * Only ever used in dev: a built bundle is same-origin and names no port. It
 * matches the raid server's own `PORT` default, and both sides moving together
 * is the whole reason this is a named constant rather than a literal.
 */
export const DEV_RAID_PORT = 8080;

/**
 * `?raid=ws://host:port/ws` beats everything.
 *
 * Kept because it is the escape hatch for every arrangement neither shape
 * covers: a raid server on another machine, a proxy in front of it, or a dev
 * client pointed at a deployed server.
 */
export function raidUrlOverride(search: string): string | null {
  return new URLSearchParams(search).get("raid");
}

/**
 * Resolve the raid server's websocket URL.
 *
 * `isDev` comes from `process.env.NODE_ENV`, which the bundler inlines as a
 * literal — `bun run dev` leaves it "development" and `bun run build` sets it
 * to "production", so this collapses to one branch at build time rather than
 * being a runtime guess about where we are.
 */
export function resolveRaidUrl(loc: UrlContext, isDev: boolean): string {
  const override = raidUrlOverride(loc.search);
  if (override !== null) return override;

  // A page served over TLS may not open an insecure socket — the browser
  // blocks it as mixed content, and the failure surfaces as a connection that
  // never opens rather than as anything that names the cause.
  const proto = loc.protocol === "https:" ? "wss" : "ws";

  if (isDev) return `${proto}://${loc.hostname}:${DEV_RAID_PORT}/ws`;
  return `${proto}://${loc.host}/ws`;
}

/**
 * The raid server's HTTP origin, for `/health` and the feel lab's write
 * endpoint. Derived from the websocket URL so there is one source of truth —
 * they are always the same listener.
 */
export function raidHttpOrigin(wsUrl: string): string {
  return wsUrl.replace(/^ws/, "http").replace(/\/ws$/, "");
}
