# Avarixen Avatar Extractor

Avarixen Avatar Extractor (AAE) is a web-based Roblox avatar extraction tool that retrieves avatar models, previews them in 3D, and exports them as ZIP files containing OBJ, MTL, and texture files.

## Try the demo

**[Try out the demo →](https://harry-id.github.io/Avarixen-Avatar-Extractor/)**

The live demo is hosted on GitHub Pages, with the API running on a server in Europe.

## Preview

<img src="preview.png" alt="Avarixen Avatar Extractor preview" width="480">

## Requirements

- **Node.js 22+** (required by `@simplewebauthn/server` and the backend's built-in `fetch` API)
- npm

## Project structure

- `backend/` – Express API server (Roblox lookup, avatar metadata/download)
- `frontend/` – Express static server + Three.js viewer UI
- `downloads/` – generated avatar assets served by the frontend at `/assets/...`
- `backend/storage/` – gitignored user uploads (profile pictures, pending/approved 3D models, temporary conversion cache) and temporary converter jobs under `tmp/converter/`; served only through `/api/media/*`
- Roblox Converter (Stage 1) – sidebar page converting uploaded `.rbxl`/`.rbxlx`/`.rbxm`/`.rbxmx` places/models into filtered OBJ/MTL ZIP exports via an isolated worker; limits are configurable with `CONVERTER_*` variables documented in `backend/.env.example`
- `docs/` – API reference and test matrix

## Setup

### 1. Install dependencies

```bash
cd backend
npm install

cd ../frontend
npm install
```

### 2. Configure the backend

Create `backend/.env` from the example and set your Roblox API key:

```bash
cp backend/.env.example backend/.env
```

`backend/.env`:

```env
ROBLOX_API_KEY=your_roblox_api_key_here
# PORT=3000
# HOST=127.0.0.1
# CORS_ORIGINS=http://localhost:3001
# TRUST_PROXY=cloudflare
```

### Create a Roblox API key

1. Go to https://create.roblox.com/dashboard/credentials?activeTab=ApiKeysTab
2. Click **Create API Key**
3. Enter a name (e.g. `AAE Avatar Extractor`)
4. Under **Access Permissions**, add:
   - `thumbnails:read` — required for avatar metadata
   - `users.advanced:read` — optional, for user lookup
5. Click **Save & Generate**
6. Copy the key into `backend/.env` as `ROBLOX_API_KEY`

Notes:
- `ROBLOX_API_KEY` is required for avatar metadata and downloads.
- `NODE_ENV=production` is recommended. In production, `CORS_ORIGINS` is required; the server refuses to start with wildcard CORS.
- `HOST` defaults to `127.0.0.1`. Set `HOST=0.0.0.0` only when direct public binding is intentional; keep the origin behind Cloudflare Tunnel or a firewall otherwise.
- `TRUST_PROXY=cloudflare` is the safe Cloudflare Tunnel mode: `CF-Connecting-IP` is trusted only when the direct peer is loopback. `TRUST_PROXY=1` or a CIDR list can be used when the origin is protected. `TRUST_PROXY=true` is rejected in production and downgraded elsewhere.
- User uploads use `STORAGE_DIR` (default `backend/storage`, gitignored and never served with `express.static`) with `STORAGE_MAX_BYTES` (1 GiB), `USER_STORAGE_QUOTA_BYTES` (50 MiB), `AVATAR_UPLOAD_MAX_BYTES` (2 MiB), `MODEL_UPLOAD_MAX_BYTES` (15 MiB), `MODEL_UNCOMPRESSED_MAX_BYTES` (50 MiB), `MODEL_MAX_TRIANGLES` (100000), `MAX_PENDING_UPLOADS_PER_USER` (3), `REJECTED_UPLOAD_TTL_DAYS` (7), and `UPLOAD_RATE_LIMIT_*` (10 / 15 min per account). Multipart parsing uses `busboy`, ZIP inspection uses streaming `yauzl`, and image validation/re-encoding uses prebuilt `sharp` (no node-gyp build required). Run `cd backend && npm run storage:prune` to delete expired rejected upload folders and stale conversion cache.
- `DOWNLOADS_TTL_HOURS` (default `24`) expires cached avatars. `DOWNLOADS_MAX_BYTES` defaults to **5 GiB**; set `0` only for an explicitly unlimited cache. `MIN_FREE_DISK_BYTES` (default 512 MiB) blocks downloads when free space is low.
- `MAX_CONCURRENT_CONVERSIONS` (default `2`) and `MAX_CONVERSION_QUEUE` (default `8`) bound CPU-heavy GLB/GLTF/FBX work. `MAX_CONCURRENT_PARTS`/`MAX_PARTS_QUEUE` (default `2`/`8`) bound explorer parsing.
- Conversions run on a pool of worker threads sized to `MAX_CONCURRENT_CONVERSIONS`, so a running conversion never blocks the event loop (health stays responsive). `MAX_WORKER_HEAP_MB` (default `512`) caps each worker's V8 old-generation heap; `MAX_WORKER_RECYCLE_JOBS` (default `50`) recycles a worker after that many jobs; `CONVERSION_DEADLINE_MS` (default `90000`) cancels a stuck conversion with `504` (keep it below your proxy/client request timeout). A worker that exhausts its heap returns `503` (retryable) and is respawned; the server stays up.
- `MAX_WORKER_HEAP_MB` bounds only the V8 heap, not off-heap `Buffer` memory used to assemble output. Size the container memory limit (e.g. 1 GB) for the off-heap peak, which the output-face budgets below are tuned to keep within bounds.
- `MAX_OBJ_BYTES`, `MAX_OBJ_VERTICES`, and `MAX_OBJ_FACES` reject oversized OBJ inputs before conversion (defaults: 64 MiB, 1.5M vertices, 1M faces).
- `MAX_OUTPUT_FACES` (default `500000`) and `MAX_OUTPUT_FACES_FBX` (default `400000`) cap the subdivided output-face count so 2 concurrent conversions fit a 1 GB container. Non-numeric, zero, or negative values fall back to the default; valid values are clamped to the 3.5M hard cap. The 3.5M cap itself is not configurable.
- `MAX_CONCURRENT_DOWNLOADS`/`MAX_DOWNLOAD_QUEUE` (default `2`/`8`), `MAX_ASSET_BYTES` (64 MiB), `MAX_AVATAR_BYTES` (256 MiB), and `DOWNLOAD_TIMEOUT_MS` (120s) bound upstream downloads.
- Request logging is on by default. `LOG_REQUESTS=false` disables it; `LOG_REQUESTS=verbose` adds bodies/user agents (forced off in production); `LOG_ASSETS=1` adds per-file CDN logs (noisy).
- File logging is on by default: a clean (ANSI-stripped) copy of every console line is written to `backend/aae.log`. Set `AAE_LOG_FILE=false` to disable, `AAE_LOG_FILE=<path>` to change the location, or `AAE_LOG_LEVEL=debug|info|warn|error` (default `info`) to filter.
- Logs rotate at `AAE_LOG_MAX_BYTES` (default 10 MiB) and keep `AAE_LOG_MAX_FILES` files (default 3). Log files are created/restored with mode `0600`. Logs contain client IPs and user IDs; treat them as operational data and restrict access.

### 3. Run (single command)

From the repository root, install everything and start both servers at once:

```bash
# One-time setup (installs root + backend + frontend dependencies)
npm run setup

# Start backend + frontend together (single command)
npm start
```

- Backend: `http://localhost:3000`
- Frontend: `http://localhost:3001`

Press `Ctrl+C` to stop both servers.

> Tip: you still need to create `backend/.env` from `backend/.env.example` and set your `ROBLOX_API_KEY` before starting.

Open `http://localhost:3001`, enter a Roblox username, and load/export the avatar.

### Development preset (`NODE_ENV=development`)

Set `NODE_ENV=development` to apply friendlier defaults for local work. The preset fills in only variables you have **not** set explicitly (explicit values always win):

- `DOWNLOADS_TTL_HOURS=0` (disable the cache age sweep) and `DOWNLOADS_MAX_BYTES=0` (no cache quota)
- `AAE_LOG_LEVEL=debug`, `LOG_REQUESTS=verbose`, `LOG_ASSETS=1`
- `RATE_LIMIT_MAX` and `DOWNLOAD_RATE_LIMIT_MAX` effectively unlimited
- Stage profiler enabled (`AAE_PROFILE_STAGES=true`)

At startup it prints one `DEVELOPMENT PRESET ACTIVE (NODE_ENV=development)` block listing what it set and what it skipped, and warns if `HOST` is not loopback.

It does **not** change the SSRF allowlist, OBJ/body limits, `MAX_OUTPUT_FACES*`, worker heap/recycle limits, conversion/parts queues, or `DOWNLOADS_CACHE_FIRST_MS`. The preset applies only when `NODE_ENV` is exactly `development`; unset, `test`, and `production` behave exactly as before. For local development with native Node.js, run the backend with the preset enabled:

```bash
cd backend
NODE_ENV=development npm start
```

The server binds to `127.0.0.1` by default (`HOST`), so it stays loopback-only unless you set `HOST` explicitly.

### Security and resource-limit regression tests

```bash
cd backend
npm test
```

The suite uses local stub servers only. It covers trusted-proxy identity, spoofed forwarding headers, download queue/byte/deadline limits, redirect allowlisting, OBJ limits, `/parts` admission control, cache quota/free-space guards, bounded decompression, and log escaping.

## Languages

The frontend supports **Indonesian (`id`)** and **English (`en`)**:

- A language selector in the header lets users switch languages.
- The choice is saved to `localStorage` (`aae_lang`) and persists across reloads.
- Defaults to English until the visitor chooses a language.
- Backend API error messages also honor the `Accept-Language` header, so they match the selected frontend language.

## Model Conversion

The download button is split: the main button downloads **OBJ (ZIP)**; the arrow opens a format menu.

| Format | Endpoint | Notes |
|---|---|---|
| OBJ (ZIP) | client-side | OBJ + MTL + textures |
| GLB | `GET /api/roblox/convert/:userId/glb` | self-contained binary glTF |
| GLTF | `GET /api/roblox/convert/:userId/gltf` | JSON glTF (`@gltf-transform/core`) |
| FBX | `GET /api/roblox/convert/:userId/fbx` | binary FBX 7.4 (`backend/fbx-exporter.js`) |

Download the avatar first (files live in `downloads/<userId>/`).

- **Auto-rig** (GLB/GLTF/FBX): adds an R6/R15 skeleton. R6 **More joints** (Advanced settings) adds hands, elbows, knees, feet, and a waist. Rigged FBX uses the same bones/weights as glTF.
- **Rig detection + compatibility**: the rig type is detected from the exported geometry (renamed body parts, then Player-group count), with Roblox's `playerAvatarType` used as a tie-breaker for borderline cases. A **compatibility badge** (Compatible / Partial n/15 / Incompatible) is shown in the account panel and the model explorer so you can tell at a glance which avatars will rig cleanly. Partial rigs (a missing limb segment) are still rigged with the missing bone bridged.
- **Mesh quality** (GLB/GLTF/FBX, body only — Head + `Handle*` excluded): Minimal (Default) / Low / Medium / High / Extreme = subdivision 0–4. Preserves UVs/normals, capped at ~3.5M faces. OBJ is always original geometry. More joints locks to High/Extreme and defaults to High.
- **Separate assets** → ZIP with external `.bin`/textures for GLTF/FBX; GLB is always one embedded binary; OBJ is always client-side. Unsupported options are **disabled (grayed out)**, not hidden.
- Body parts export as separate objects under a node named after the display name (no merged `character_mesh`). Accessories (`Handle*`) are **bone-parented** to the body-part bone they belong to (Head, Torso, …), so they follow the skeleton's position and rotation. Turn on **Bend accessories** (Advanced settings) to skin R15 **layered clothing** (a `Handle*` spanning multiple body regions, e.g. a jacket over the arms + torso or trousers over both legs) so it deforms with the limbs instead of staying rigid.
- GLB/GLTF/FBX are body-centered with feet at Y=0; FBX uses Blender units (`UnitScaleFactor=100`) and imports upright.
- No format stores a Blender collection — select the imported parts and press **M → New Collection**.
- OBJ is normalized on download: centered on X/Z, feet at Y=0, `g` groups mirrored as `o` objects, player groups renamed to body parts (`Head`, `Torso`, `LeftArm`, …); `Handle*` kept.
- Files are named from the resolved export template (default `{username}_{userId}.{format}`), or directly from the sanitized `name` query parameter on `/convert`; no extra `_userId` suffix is appended.

## Compatibility

Exports are tested with **Blender 3.6** and **Prisma3D 3.3.5** — covering OBJ, GLB, GLTF, and FBX in standard, separate-assets, and rigged modes. See [docs/APP_TESTS.md](docs/APP_TESTS.md) for the full test matrix and per-format notes.

## Notes

- The frontend auto-detects `http://localhost:3000` in local dev; elsewhere set `window.__AAE_BACKEND_URL__` or serve the API behind the same origin.
- Avatars are cached in `downloads/<userId>/`; the Reload button re-downloads and reloads with a cache-busting query.
- Avatar metadata is retried up to 5× (1.5 s apart) while pending; auth errors fail immediately.
- Keep real API keys in `backend/.env` (never commit) and restrict its permissions (`chmod 600`).
- Rate limiting is in-memory per process. Set `TRUST_PROXY=cloudflare` behind Cloudflare Tunnel, or `1`/a CIDR list behind a protected reverse proxy, so the real client IP is used. `TRUST_PROXY=true` is refused in production. Use a shared store/gateway for multi-instance.
- Downloads for the same user are serialized and written through a staging directory, so concurrent requests cannot interleave cache files.
- `HEAD` requests to the download/conversion endpoints return `405`; those endpoints are GET-only and have side effects.

## Tests

```bash
npm test
```

The backend test suite uses the built-in `node:test` runner and covers OBJ/MTL parsing, body-part mapping, texture planning, i18n, FBX serialization, upstream timeouts, configuration parsing, cache locks/quotas, log rotation, and conversion limits.

