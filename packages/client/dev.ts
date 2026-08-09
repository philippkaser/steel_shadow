/**
 * Client dev server. Bun's bundler serves the HTML entrypoint with HMR.
 * The raid server is a separate process on its own port — the client connects
 * to it over the `Transport` interface, not through this server.
 */

import index from "./index.html";
import { join } from "node:path";

const ASSETS = join(import.meta.dir, "assets");

const PORT = Number(process.env.CLIENT_PORT ?? 3000);

const server = Bun.serve({
  port: PORT,
  development: true,
  routes: {
    /**
     * Binary assets, served straight off disk.
     *
     * Not run through the bundler: a 13 MB glb has no business being inlined
     * into a JS module, and the loader wants a URL anyway. This is a dev server
     * — a real deployment puts these on a CDN with a content hash.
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

console.log(`[client] http://localhost:${server.port}`);
