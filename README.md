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

This branch is a flattened, root-level view of `main`'s `backend/` subtree plus
deploy-only files (`index.js`, `tunnel.js`, root `package.json`,
root `package-lock.json`, root `.gitignore`, root `.env.example`,
root `README.md`). Because the layout differs from `main` (root vs `backend/`
and root-relative paths), **do not blindly merge or copy `main`'s `backend/`
over this branch** — that would clobber `package.json` (uninstalling
`cloudflared`), break root-relative paths (`./downloads`, `./.env`), and
overwrite `index.js`/`tunnel.js`.

Safe sync procedure (run from a throwaway worktree so `main` and this branch's
working tree stay clean):

```
# 1. Create a temporary worktree on deploy/backend (outside your main checkout).
git worktree add /tmp/aae-deploy-sync deploy/backend

# 2. Fetch main's latest.
cd /tmp/aae-deploy-sync
git fetch origin

# 3. Copy only the backend source files from main (flattened to root).
#    These are vetted to be identical in behavior; root-relative paths below
#    are then re-applied for the flattened layout.
rsync -a --delete \
  /path/to/aae/backend/ /tmp/aae-deploy-sync/ \
  --exclude node_modules \
  --exclude '.env' \
  --exclude downloads \
  --exclude '*.log' \
  --exclude test/fixtures

# 4. Re-apply deploy/backend-only root files (never overwrite these from main):
#    index.js, tunnel.js, root README.md, root .gitignore, root .env.example.
#    Re-apply root-relative path fixes if main moved them:
#      - package.json:  "main": "index.js", "start": "node index.js",
#                       keep "cloudflared": "^0.9.0" in dependencies
#      - package.json / package-lock.json: must both list cloudflared
#      - server.js / convert.js / avatar-downloader.js:
#          path.join(__dirname, "downloads")   (NOT "../downloads")
#      - server.js:  PORT = process.env.PORT || process.env.SERVER_PORT || 3000
#      - test/convert-route.test.js:
#          path.join(__dirname, "../downloads")   (NOT "../../downloads")

# 5. Keep dependency lock in sync.
npm install cloudflared@^0.9.0   # refreshes package-lock.json with cloudflared

# 6. Verify.
npm ci          # or npm install
npm test        # must be 100% pass (skips allowed only for main-only fixtures)

# 7. Commit and push only this branch.
git add -- <synced files>   # never git add -A / git add .
git commit -m "chore(deploy): sync backend from main (<commit>)"
git push origin deploy/backend

# 8. Remove the throwaway worktree.
cd /path/to/aae
git worktree remove /tmp/aae-deploy-sync --force
```

Key rules:
- Never `git add -A` / `git add .`; stage by explicit path only.
- Never create git tags.
- `index.js`, `tunnel.js`, root `package.json`, `package-lock.json`,
  `.gitignore`, `.env.example`, and root `README.md` are deploy/backend-owned:
  they are **not** overwritten from `main`.
- Root-relative paths (`./downloads`, `./.env`, `PORT || SERVER_PORT || 3000`)
  are required for the flattened `/home/container` layout; syncing main's
  `../downloads` (nested `backend/` layout) would escape the container.

## Local run

```
npm install
cp .env.example .env   # then edit .env
npm start              # node index.js
npm test               # node --test
```