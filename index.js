"use strict";

// Pterodactyl MAIN_FILE entrypoint (configured as `index.js`).
//
// Starts the HTTP server (server.js) and, when CLOUDFLARE_TUNNEL_TOKEN is set,
// the optional Cloudflare Tunnel alongside it. With no token configured the
// tunnel is skipped silently (no binary download, no child process), so this is
// safe to run under `node index.js`, `ts-node --esm index.js`, or `npm test`.

require("./server.js");

const { startTunnel } = require("./tunnel");
startTunnel();