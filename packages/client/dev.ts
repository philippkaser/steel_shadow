/**
 * Client dev server. Bun's bundler serves the HTML entrypoint with HMR.
 * The raid server is a separate process on its own port — the client connects
 * to it over the `Transport` interface, not through this server.
 */

import index from "./index.html";

const PORT = Number(process.env.CLIENT_PORT ?? 3000);

const server = Bun.serve({
  port: PORT,
  development: true,
  routes: {
    "/*": index,
  },
});

console.log(`[client] http://localhost:${server.port}`);
