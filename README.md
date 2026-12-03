# Avarixen Avatar Extractor — Backend (Pterodactyl deploy)

Backend-only build of AAE, packaged for a native Node.js container on
**Pterodactyl Panel**. The whole Express API lives at the repository root, so
`/home/container/package.json` and `/home/container/index.js` exist as the panel
expects. The frontend, docs, tooling, and Docker files from `main` are not part
of this branch.

## How Pterodactyl starts it

The panel runs `MAIN_FILE=index.js` with:

```
if [[ "${MAIN_FILE}" == "*.js" ]]; then node index.js; else ts-node --esm index.js; fi
```

Because the glob is quoted, the `ts-node --esm` branch is taken. `index.js` is a
small CommonJS shim (`require("./server.js")`) that works under **both**
`node index.js` and `ts-node --esm index.js` (ts-node 10.x with TypeScript 5.x).
It starts the HTTP server and, when configured, the Cloudflare Tunnel alongside.

The server reads `PORT`, then `SERVER_PORT` (injected by the panel), then `3000`.

## Required `.env`

Copy `.env.example` to `.env` and set at least:

| Variable | Required | Notes |
|---|---|---|
| `ROBLOX_API_KEY` | yes | Roblox API key (`thumbnails:read`). |
| `NODE_ENV` | recommended | Use `production` in the container. |
| `CORS_ORIGINS` | yes in production | Comma-separated allowed origins; wildcard is refused. |
| `HOST` | optional | Defaults to `127.0.0.1`; set `0.0.0.0` to bind publicly. |
| `PORT` / `SERVER_PORT` | optional | Port to listen on (default 3000). |
| `TRUST_PROXY` | optional | `cloudflare` behind a Cloudflare Tunnel. |

Optional Cloudflare Tunnel (see `.env.example`):

| Variable | Notes |
|---|---|
| `CLOUDFLARE_TUNNEL_TOKEN` | When set, a `cloudflared` child is started (binary auto-downloaded on first use). Empty = disabled (no download, no process). |
| `CLOUDFLARE_TUNNEL_PROTOCOL` | `auto` \| `http2` \| `quic` (default `http2`). |

`.env`, `node_modules/`, `downloads/`, `temp/`, and `*.log` are git-ignored so a
`git pull` on restart never conflicts with runtime files or local edits.

## Updating this branch from `main`

This branch is a filtered view of `main` (backend promoted to root, everything
else removed). To pull in new backend changes from `main`:

```
git fetch origin
git checkout deploy/backend
git merge -X theirs origin/main --allow-unrelated-histories
#   (or, to re-sync the backend/ subtree from scratch:)
# git rm -r --cached . && git checkout origin/main -- backend/ ...
```

Then re-apply the root-level files (`index.js`, `tunnel.js`, root `README.md`,
root `.gitignore`) and the path adjustments if `main` moved them, run `npm test`,
commit, and push `origin deploy/backend`.

## Local run

```
npm install
cp .env.example .env   # then edit .env
npm start              # node index.js
npm test               # node --test
```