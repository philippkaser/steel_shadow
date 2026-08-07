/**
 * Client dev server. Bun's bundler serves the HTML entrypoint with HMR.
 * The raid server is a separate process on its own port — the client connects
 * to it over the `Transport` interface, not through this server.
 */

import index from "./index.html";
import { join } from "node:path";

const ASSETS = join(import.meta.dir, "assets");

/**
 * Port 80, so the game is `http://host/` with no port to remember.
 *
 * 80 is privileged: binding it needs root or `CAP_NET_BIND_SERVICE`, which is
 * fine in a container and usually not fine on a dev laptop. `CLIENT_PORT=3000`
 * gets the old behaviour back, and the bind failure below says so rather than
 * printing a bare EACCES stack.
 *
 * This moves the *client* only. The raid server keeps its own port (8080) —
 * two processes cannot share one — so port 8080 has to be reachable too, or
 * the websocket never connects. See ui/App.tsx's `RAID_URL` and its `?raid=`
 * override.
 */
const PORT = Number(process.env.CLIENT_PORT ?? 80);

let server: ReturnType<typeof Bun.serve>;
try {
  server = Bun.serve({
    port: PORT,
    development: true,
    routes: {
      /**
       * Binary assets, served straight off disk.
       *
       * Not run through the bundler: a 13 MB glb has no business being inlined
       * into a JS module, and the loader wants a URL anyway. This is a dev
       * server — a real deployment puts these on a CDN with a content hash.
       */
      "/assets/:file": (req: Request & { params: { file: string } }) => {
        const name = req.params.file;
        // No path traversal. The route pattern already forbids slashes; this is
        // the belt to its braces.
        if (name.includes("..") || name.includes("/")) return new Response("no", { status: 400 });
        return new Response(Bun.file(join(ASSETS, name)));
      },
      "/*": index,
    },
  });
} catch (e) {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === "EACCES" && PORT < 1024) {
    console.error(
      `[client] cannot bind port ${PORT}: ports below 1024 need root or ` +
        `CAP_NET_BIND_SERVICE.\n` +
        `         Run with CLIENT_PORT=3000, or grant the capability:\n` +
        `         sudo setcap 'cap_net_bind_service=+ep' "$(which bun)"`,
    );
    process.exit(1);
  }
  if (code === "EADDRINUSE") {
    console.error(`[client] port ${PORT} is already in use. Set CLIENT_PORT to something free.`);
    process.exit(1);
  }
  throw e;
}

// Port 80 is implicit in a URL, so print it without the `:80` — what goes in
// the address bar is what should appear here.
const shown = server.port === 80 ? "http://localhost" : `http://localhost:${server.port}`;
console.log(`[client] ${shown}`);
