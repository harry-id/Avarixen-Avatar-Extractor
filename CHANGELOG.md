# Changelog

All notable changes to Avarixen Avatar Extractor are documented here.

## [1.4.0-beta.7] - 2026-12-31

### Added
- **Roles & limits:** migration `006_roles_site_controls.sql` expands `users.role` to `user`/`trusted`/`admin`; central `backend/roles.js` `ROLE_LIMITS` map drives per-role multi-download limits (`8`/`24`/`24`), upload/review, storage quota, API key count/rate limits, published asset caps, and account rate-limit scaling. `GET /api/auth/me` now exposes safe role `limits`.
- **Trusted role:** `trusted` bypasses manual upload review only (valid uploads move straight to `approved/` with `asset_auto_approved_trusted` audit) while all automated validation, quota, and SHA-256 checks still run; trusted accounts receive `403` on `/api/admin/*` and on other users' pending media.
- **Site controls:** `site_settings` table and cached `backend/site-settings.js` service (10s TTL, immediate invalidation) with `registrations_paused`, `api_keys_frozen`, `uploads_paused`, `queues_paused`, `maintenance_mode`, and `announcement`. Public `GET /api/site/status`; admin `GET/PATCH /api/admin/site-controls`, `POST /api/admin/site-controls/prune`, `POST /api/admin/site-controls/flush-cache`. Enforcement covers password/Discord signup pause, `aae_live_` API-key freeze, upload pause, maintenance-mode mutation blocking for non-admins, and persisted/exposed queue pause state.
- **Storage prune extension:** `storage-prune.js` now purges revoked API keys older than 7 days, expired sessions, and expired challenges, returns `{ rejectedUploadsDeleted, revokedApiKeysPurged, expiredSessionsPurged, expiredChallengesPurged }`, and never deletes `audit_logs`.
- **Dynamic Admin Inspector & asset power tools:** scoped `?user=` filters on admin API keys/assets/audit logs; `GET/PATCH/DELETE /api/admin/users/:usernameOrId` and `POST /api/admin/users/:usernameOrId/revoke-sessions` with self/last-admin guards and typed username confirmation; extended `PATCH /api/admin/assets/:publicId` metadata edits; `POST /api/admin/assets/:publicId/transfer`; `DELETE /api/admin/assets/:publicId` with disk cleanup; `POST /api/admin/assets/bulk` (max 25, per-item results); all audited.
- **Frontend:** global announcement banner and maintenance/paused notices, Trusted badge/role labels, role limits summary, dynamic Admin card (global tabs incl. Site Controls on own profile and `/admin`; scoped User Inspector on other users), admin asset checkboxes/bulk bar/inline edit/transfer/delete, Site Controls UI with disk usage/prune/cache flush, EN/ID strings, responsive 360–390px styling, and theme-safe styles.

### Changed
- Bumped active version strings to `1.4.0-beta.7`; documented roles, site controls, User Inspector, asset power tools, and prune behavior in `docs/API.md`.

### Tests
- Added `backend/test/batch2-roles-controls.test.js` covering `ROLE_LIMITS`, trusted auto-approve/validation/admin denial, all site-control enforcement paths, prune counts, User Inspector guards/scoped filters/hard delete cleanup, and asset edit/transfer/delete/bulk flows; updated `db-migrate.test.js` for migration `006`.

## [1.4.0-beta.1] - 2026-12-27

### Added
- Account foundation on the backend: optional MySQL (`mysql2/promise`, configurable `DB_POOL_SIZE`) configuration, plain SQL migrations (`backend/migrations/001_init_accounts.sql`) for `users`, `sessions`, and `audit_logs`, and an idempotent migration runner (`npm run migrate`).
- Email/password auth API: `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, and public `GET /api/users/:username` profiles. Passwords use `crypto.scrypt` with per-user random salts and `timingSafeEqual`; sessions store only the SHA-256 hash of an opaque host-only `HttpOnly` cookie.
- Strict per-IP auth rate limiter, Origin allowlist CSRF guard on state-changing auth routes, credentialed CORS that echoes only exact allowlisted origins, and EN/ID messages. Auth routes return `503` when `AUTH_ENABLED=false` or MySQL is unconfigured, without affecting `/api/health` or `/api/roblox/*`.
- Frontend account UI: Sign In / Register modal, compact sidebar account status, and a themed `/u/:username` Account Panel (collapsible General section with live Overview + WIP Published Assets/API Keys, admin-only Admin section, owner Sign Out, public-only visitor overview). The Avatar Exporter remains fully usable while signed out.
- Tests: `backend/test/auth.test.js` (in-memory repository stub + optional `TEST_DB_URL` live MySQL block), migration/config tests, frontend unit tests, and Playwright coverage for `/u/demo`, guest exporter, and mocked auth flows.

### Changed
- `frontend/index.html` now references root-relative `/styles.css` and `/app.js`, and `frontend/server.js` serves the SPA fallback for `/u/:username` with the existing MIME types and CSP headers.
- Worker environment allowlist explicitly keeps `DB_*`, `SESSION_*`, and `WEBAUTHN_*` out of conversion worker threads.

## [Unreleased]

### Added
- User profile pictures and uploaded 3D models on a gitignored `storage/` backend (`backend/storage.js`): `avatars/<userPublicId>/<hash16>.webp`, `models/pending|approved/<assetPublicId>/`, `tmp/`, and temporary `downloads/` conversion cache. `STORAGE_DIR`, `STORAGE_MAX_BYTES`, `USER_STORAGE_QUOTA_BYTES`, `AVATAR_UPLOAD_MAX_BYTES`, `MODEL_UPLOAD_MAX_BYTES`, `MODEL_UNCOMPRESSED_MAX_BYTES`, `MODEL_MAX_TRIANGLES`, `MAX_PENDING_UPLOADS_PER_USER`, `REJECTED_UPLOAD_TTL_DAYS`, and `UPLOAD_RATE_LIMIT_*` are documented in `backend/.env.example` § Media Storage & Uploads and excluded from `WORKER_ENV_ALLOWLIST`.
- Migration `005_uploads_review_queue.sql` adds `users.avatar_key` and `published_assets` upload/review metadata (`source_type`, `review_status`, `category`, `license`, `source_format`, `storage_key`, `thumb_key`, `file_sha256`, `file_size_bytes`, `validation_json`, reviewer fields, review index, SHA-256 index) while keeping existing beta.5 presets `roblox_preset`/`approved`/`active` with `roblox_user_id` nullable for uploads (MySQL 8 / MariaDB 11.8 compatible, `utf8mb4_unicode_ci`).
- Worker-thread upload validation (`backend/upload-validator.js`, `backend/worker/upload-worker.js`) using `busboy` (streaming multipart caps), `yauzl` (streaming ZIP inspection with Zip Slip/symlink/encryption/nested-archive/extension/uncompressed-budget guards), and prebuilt `sharp` (magic-byte + dimension checks, EXIF stripping, WebP/PNG re-encoding, no node-gyp). OBJ/GLB geometry/triangle/texture budgets, MTL external/traversal reference sanitization, GLB magic/chunk/JSON/external-URI rejection, duplicate SHA-256 review warnings, and `manifest.json` generation are covered.
- Media and upload APIs: `POST/DELETE /api/account/avatar`, multipart `POST /api/account/assets/upload` with pending-review lifecycle, owner metadata edits, storage cleanup on delete, `/api/media/avatars/*` and `/api/media/models/{approved,pending}/*` with strict path regex/allowlists + `nosniff` + `Cross-Origin-Resource-Policy: cross-origin`, approved model downloads (`GET /api/community/assets/:publicId/download/:format`) with on-demand OBJ→GLB/glTF/FBX conversion and ZIP export, and `npm run storage:prune` daily rejected-folder pruning. Upload routes use session-only auth, Origin CSRF, and a dedicated account-keyed upload rate limiter.
- Admin Review Queue API (`GET /api/admin/review-queue`, `POST .../:publicId/approve`, `POST .../:publicId/reject`) with `pendingCount`, validation stats, duplicate SHA-256 warnings, EXDEV-safe `pending/`→`approved/` moves, required rejection reasons, and `admin_asset_approved`/`admin_asset_rejected` audits.
- Frontend profile pictures (`/u/:username` Overview upload/change/remove with PNG/JPG/WebP + 2 MB client pre-checks, initials fallback, sidebar/header/community author avatars), Publish modal mode toggle (Roblox Preset vs Upload 3D Model with file/thumbnail/category/license, progress state, structured 422 errors, Pending Review notice), owner Published Assets status/format/category/license badges, Community uploaded-model cards with source badges, author avatars, download format dropdown and Three.js 3D Preview modal with clean disposal, and Admin Review Queue tab with live `Review Queue (N)` count, validation stats, private pending thumbnails, and Approve/Reject/Hide/Restore controls. EN/ID strings and 360px mobile styling included.
- Backend tests (`backend/test/uploads-review.test.js`, `db-migrate.test.js`, `assets.test.js`) for migration 005, avatar SVG/spoof/oversize/EXIF stripping/safe serving/replace/remove, ZIP/GLB safety, storage quotas/pending caps, duplicate warnings, private pending media authorization, path traversal, admin approve/reject/hide/restore, OBJ conversion/GLB downloads, pruning, upload rate limiter isolation, and worker env exclusions; frontend unit/Playwright coverage for media helpers, avatar upload/remove, upload modal/validation errors/Pending Review, community uploaded models/downloads/preview, admin Review Queue flows/non-admin denial, and 360px themes with zero CSP/console errors.
- Published Assets: `backend/migrations/004_published_assets.sql` (`published_assets`, `published_asset_likes`), lightweight metadata-only community presets with normalized tags, strict exporter preset allowlist, validated `*.rbxcdn.com` HTTPS thumbnails, likes, and per-user cap (50).
- Community/asset APIs: public `GET /api/community/assets`, `GET /api/community/assets/:publicId`, `GET /api/users/:username/assets`, authenticated like toggle, owner `/api/account/assets` CRUD with audits (`asset_published`/`asset_updated`/`asset_deleted`), and admin moderation `/api/admin/assets` with `admin_asset_moderated` audit logs.
- Frontend Community Assets view (no WIP badge): search, tag chips, rig filter, newest/popular sort, responsive cards with safe thumbnail fallback, likes, Open in Exporter preset handoff, User Lookup handoff, and Publish Avatar modal. Exporter Publish Preset convenience button prefills from the loaded avatar; `/u/:username` gains a Published Assets tab (owner CRUD + status pills, visitor read-only); `/admin` gains an Assets moderation tab with optional reasons.
- Backend tests for `004_published_assets.sql`, validators, guest reads, filters, owner CRUD/cross-user 404/cap/hidden preservation, like toggle/recount, API-key rejection, and admin moderation; frontend unit/Playwright coverage for community filters/likes/XSS escaping, preset handoff, owner/visitor published assets, admin moderation, and 360px mobile themes.
- WebAuthn passkeys: `backend/migrations/003_passkeys_oauth.sql`, `@simplewebauthn/server` registration/authentication with one-time hashed `auth_challenges` (5-minute TTL), discoverable sign-in, passkey list/rename/remove management, last-login-method protection, and `passkey_added` / `passkey_login` / `passkey_removed` audit logs.
- Discord OAuth2 (Authorization Code + PKCE `S256`, hashed 10-minute state) with `GET /api/auth/providers`, `/api/auth/discord/start|callback`, linked-account list/unlink, `503` when unconfigured, `oauth_linked`/`oauth_unlinked` audit logs, and account-takeover protection (never auto-links matching emails; directs users to Security → Connected Accounts).
- Frontend passkey and Discord login buttons driven by `/api/auth/providers`, native browser WebAuthn base64url helpers, Security tab Passkeys and Connected Accounts cards, OAuth callback query-flag toasts with query stripping, and 360px mobile-safe styling.
- Backend tests for provider discovery, passkey registration/sign-in/replay/counter/suspended/last-method guards, Discord OAuth state/signup/login/link/email-safety/unconfigured flows, and worker env exclusions; frontend unit/Playwright coverage for base64url helpers, provider-driven modal buttons, Security passkey/Discord management, OAuth error toasts, and mobile layout.
- User API keys (`aae_live_...`, SHA-256 hash-only storage) with `backend/migrations/002_api_keys.sql`, account create/list/revoke endpoints, per-key rate limits, best-effort usage counters, and optional `Authorization: Bearer` / `X-API-Key` auth across all `/api/roblox/*` routes (including `/api/roblox/profile/:userId`). Valid keys bypass `BLOCK_CF_WORKERS` but never `BLOCKED_IPS`.
- Admin API (`/api/admin/users`, `PATCH /api/admin/users/:publicId`, session revocation, global API keys, audit logs, and live system health) gated by session + `role === 'admin'` + Origin CSRF guard, plus `npm run admin:promote -- <username>` CLI bootstrap with audit logging.
- `/u/:username` API Keys tab (create key with copy-once reveal, list prefixes/usage/status, revoke) and Admin panel (Users, API Keys, Audit Log, System Health) with sidebar Admin navigation visible only to admins and a clean unauthorized state for direct `/admin` navigation by non-admins.
- Split auth vs account rate limiting: strict `AUTH_RATE_LIMIT_*` (10/15m per IP) only on login/register/password change, and generous `ACCOUNT_RATE_LIMIT_*` (60/min per account ID with IP fallback) on normal account endpoints.
- Backend tests for the rate-limit split, `002_api_keys.sql`, `promote-admin`, API key lifecycle/guards, Admin RBAC, audit logs, and health; frontend unit/Playwright coverage for API keys, Admin UI, and 360px mobile layout.
- Account profile editing (`PATCH /api/account/profile`), password change with other-session revocation (`POST /api/account/password`), active session listing/revocation (`GET /api/account/sessions`, `DELETE /api/account/sessions/:sessionRef`, `POST /api/account/sessions/revoke-others`), and whitelisted cross-device preferences sync (`GET`/`PUT /api/account/prefs`).
- `/u/:username` Account Panel owner tabs: Overview inline profile form, Security (password change + active sessions with Current badge and revoke controls), Preferences (synced preference summary), and API Keys. Security/Preferences/API Keys remain hidden from public visitors.
- Signed-in `aae_prefs` hydration and debounced sync (500 ms) for whitelisted keys only; Custom API base URL stays local-only in `localStorage`.
- Optional `DB_AUTO_MIGRATE` startup migrations (default `false`).

### Changed
- Requires Node.js `>=22` across root/backend/frontend manifests, CI, and documentation to match `@simplewebauthn/server@14.2.1`.
- `backend/db/repository.js` adds defensive `parseJsonColumn()` normalization for `prefs_json`/`metadata`/`scopes`/`transports`/`payload_json`/`tags_json`/`preset_json`/`validation_json` (parsed objects or raw JSON strings), plus new profile/password/session/prefs/API-key/admin/passkey/OAuth/challenge/published-asset/upload-review repository methods. Public community/user asset queries now require `visibility='public' AND moderation_status='active' AND review_status='approved'`.
- Added backend dependencies `busboy@^1.6.0`, `yauzl@^3.4.0`, and `sharp@^0.35.6` (prebuilt libvips binaries for Node 22 Linux x64; no native compilation required).
- `backend/db/migrate.js` resolves migrations relative to `__dirname` (supports nested and flattened layouts).
- Bumped active version strings to `1.4.0-beta.6`; documented account, passkey, Discord OAuth, Published Assets, uploads/media/review queue, API key, and Admin endpoints in `docs/API.md`.

### Fixed
- Passkey registration and sign-in no longer reject authenticators that cannot perform user verification: `generateRegistrationOptions` explicitly requests `authenticatorSelection.userVerification: "preferred"` and both `verifyRegistrationResponse` / `verifyAuthenticationResponse` now pass `requireUserVerification: false` to match SimpleWebAuthn v14's `"preferred"` policy instead of its `true` default.
- Avatar download/convert cache path is configurable via `DOWNLOADS_DIR` (`resolveDownloadsDir()`), fixing `500 EACCES: mkdir '/opt/avarixen/downloads'` on flattened deployments where the writable cache lives at `/opt/avarixen/backend/downloads`; `server.js`, `avatar-downloader.js`, and `convert.js` now share the same resolved directory.
- Settings page no longer renders the empty `GENERAL` section / “No general settings yet.” placeholder; the Admin sidebar item now gets the same active highlight and `aria-current="page"` state as other nav items (including direct `/admin` loads and reloads); avatar upload/change/remove controls moved inside a default-closed collapsible **Edit profile** section alongside display name/bio fields, with server validation errors and the full validation list surfaced inside the panel.
- Live MySQL test cleanup hook ordering (`Pool is closed.`): row/audit cleanup and `pool.end()` now run in a single `t.after()` with `try/finally`; migration assertions tolerate empty or pre-migrated databases without dropping tables.
- Prevented duplicate user IDs in exported filenames (e.g. `0xHarry_4437958744.glb` instead of `0xHarry_4437958744_4437958744.glb`) across GLB, glTF, FBX, and client-side OBJ ZIP exports; `/convert?name=` now uses the sanitized `name` directly as the complete filename stem.
- Renamed the filename template token `{user-id}` to `{userId}` and added automatic migration of saved `aae_prefs.exportName` templates using the legacy token.

## [1.3.1] - 2026-12-26

### Changed
- Promoted the tested `1.3.1-beta` release to stable `1.3.1` across packages, lockfiles, UI version strings, and API documentation.
- Unified theme persistence in `aae_prefs.theme` alongside accent presets, with a safe fallback migration from the legacy `aae_theme` key for existing users.

### Fixed
- Replaced the last hardcoded text-input color with the themed `--text` token so unclassed text inputs follow Obsidian, Daylight, and Midnight without bypassing theme tokens.

## [1.3.1-beta] - 2026-12-22

### Added
- Frontend asset split: inline `<style>` extracted to `frontend/styles.css` and inline `<script type="module">` extracted to `frontend/app.js`, both served by `frontend/server.js` with correct MIME types (`text/css; charset=utf-8` and `text/javascript; charset=utf-8`).
- Debug drawer diamond icons: canvas-corner toggle uses hollow diamond `◇` (closed) / hidden when open; drawer header uses filled diamond `◆` close button in a normal-flow flex row with `DEBUG` heading — zero overlap.
- Footer pinned to viewport bottom via flex column (`min-height: 100vh`, `flex: 1 0 auto` content, `footer { margin-top: auto }`) — not `position: fixed`.
- Sidebar: `Community Assets` always visible with `WIP` badge (Developer Mode gating removed); new `About Website` nav item above Settings with themed cards (what it does, project origin/links, supported formats & rigging modes, version `v1.3.1`, beta contact `@furehe`, Roblox disclaimer).
- Settings rebuilt as single-row tiles: Theme (Obsidian/Daylight/Midnight, live + `localStorage`), General (placeholder), Preferences (format, mesh quality, rig version, "Bend accessories" default, custom export filename with locked extension + 6-variable tip), Advanced (Custom API base URL with Apply/Unset, no reload).
- Client-side filename template expansion in `frontend/naming.mjs` (`expandFilenameTemplate`) resolving `{display}`, `{username}`, `{user-id}`, `{date}`, `{timestamp}`, `{is-rigged}`, with unsafe-char stripping, trailing-extension removal, and `{username}_{user-id}` fallback; resolved stem passed to `buildConversionParams({ name })` with zero backend changes.
- i18n: English + Indonesian keys for themes, Settings sections/preferences/filename tip, About Website, and diamond button aria-label/title.
- Accent color system in Settings (Blue default, Violet, Cyan, Emerald, Amber, Rose, Mono) persisted in `aae_prefs`, driven by `data-accent` CSS tokens (`--accent`, `--accent-hover`, `--accent-soft`, `--accent-border`, `--accent-contrast`) with automatic light/dark contrast adjustments and localized labels.

### Changed
- All three themes (Obsidian, Daylight, Midnight) now share complete CSS custom-property token sets for surfaces, borders, text, muted text, overlays, inputs, checkboxes, scrollbars, modals, toasts, footer, and the Debug drawer, with matching `color-scheme` (`dark`/`light`/`dark`) so native controls follow. The Three.js scene background, ground grid, bounding-box helper, and highlight colors sync with the active theme.
- `frontend/ui-helpers.mjs`: removed Developer Mode helpers (`resolveDevMode`, `serializeDevMode`, `DEV_MODE_KEY`); `?dev=` is harmlessly ignored.
- `frontend/test/ui-helpers.test.mjs`: removed Developer Mode tests.
- `frontend/test/naming.test.mjs`: added template expansion tests for all 6 tokens, empty fallback, unsafe-char stripping, and trailing-extension removal.

### Removed
- Developer Mode checkbox/setting from Settings; `View Changelog` moved from Settings to footer (already there).
- `devOnlyBadge` from Community Assets nav item and view.
- 3D preview upgrades: Blender-style 3/4 default camera with `3/4`/`Front`/`Side`/`Back`/`Reset` presets, ground grid at the model's feet, and a collapsible debug panel (FPS, triangles/vertices/draw calls, rig type and bone count, layered-clothing status, Grid/Wireframe/Bounding Box/Auto-Rotate toggles).
- Visual model tree with hierarchy branch connectors, type badges, per-node visibility (👁) toggles, and click-to-highlight in the preview; explicit export format entries (glTF Embedded/Separate ZIP, FBX Binary/FBX + Textures ZIP, OBJ ZIP), a custom export filename option, and an auto-detected hint when layered clothing auto-enables accessory bending.
- Changelog notice modal (shown when `APP_CHANGELOG_VERSION` differs from the stored version; reopenable from Settings/footer), stacked auto-dismissing toast notifications (export completion, layered auto-bend, rate limits, errors), a Settings custom API base URL override, and persisted default export preferences (subdivision, auto-rig).
- A `NODE_ENV=development` preset that applies friendlier local defaults for variables you have not set explicitly: `DOWNLOADS_TTL_HOURS=0` (disable the age sweep), `DOWNLOADS_MAX_BYTES=0` (no cache quota), `AAE_LOG_LEVEL=debug`, `LOG_REQUESTS=verbose`, `LOG_ASSETS=1`, effectively unlimited `RATE_LIMIT_MAX` and `DOWNLOAD_RATE_LIMIT_MAX`, and the stage profiler enabled (`AAE_PROFILE_STAGES=true`). Explicit variables always win, and a startup banner lists what was set and skipped. The preset does **not** change the SSRF allowlist, OBJ/body limits, `MAX_OUTPUT_FACES*`, worker heap/recycle limits, conversion/parts queues, or `DOWNLOADS_CACHE_FIRST_MS`.
- A message when the WebGL context is lost (with a localized string in every supported language), cleared automatically when the context is restored.
- The 3D viewer skips rendering while it is scrolled off-screen (via `IntersectionObserver`) and resumes when it becomes visible, avoiding wasted CPU/GPU.
- A GitHub Actions CI workflow: backend tests on Node 18/20/22/26 and a non-blocking `npm audit` (backend and frontend, also run weekly).
- A test covering the global error middleware: malformed JSON to an API route returns `400` with the `{ success: false, message }` shape.
- A selectable rig version (`rigVersion`): `Classic` (default, pre-`6fd3240` hierarchy/pivots) and `Roblox Standard` (current Roblox-aligned hierarchy/pivots with smooth R15 limb skinning), exposed as a `?rigVersion=classic|standard` query parameter on `/api/roblox/convert` and `/api/roblox/parts`, forwarded through worker and FBX export paths, and selectable via a new "Rig version" dropdown in Advanced settings.
- 3D Preview Inspector sidebar: toggleable right-side dock on the 3D canvas with Debug stats (FPS, Triangles, Draw calls, Bones (Rig), Layered Clothing) and Preview settings (Grid, Wireframe, Bounding box, Auto-rotate, Backface culling); replaces the floating Debug panel and Backface culling pill; `Bones (Rig)` now reflects the live backend bone count instead of traversing Three.js `isBone` objects; canvas resizes cleanly via `ResizeObserver` when the sidebar opens/closes.
- Model tree guide lines: proper CSS vertical trunks and horizontal elbow ticks for all hierarchy levels (1-level accessory children and deep multi-level RIG chains), with trunk lines stopping at the last child's elbow via `data-last` tracking.
- UI polish: subtle translucent theme-matched badges (BETA, Compatible, Experimental, API Online, WIP, Dev Only); dark custom checkboxes with SVG checkmarks; paired sidebar open/close buttons (`»`/`«` mirror); consistent top/page margins regardless of sidebar state; unboxed username search bar with matched 40px input/button heights; fused action buttons with `flex: 1` general-options panel on desktop and full-width on mobile; Advanced settings chevron arrow that rotates on open; larger 20px custom checkbox for Bend accessories flush right in its tile.
- Backend Worker / IP guard middleware: optional `BLOCK_CF_WORKERS`, `BLOCKED_IPS`, and `TRACE_BLOCKED_REQUESTS` env variables (all safe defaults off/empty). A new middleware on `/api/roblox` blocks requests from Cloudflare Workers (when enabled) or from IPs in `BLOCKED_IPS`, returning 403 with `{ error: "Automated or Worker requests are not permitted." }`. When `TRACE_BLOCKED_REQUESTS` is on (default), a compact `[worker-guard]` JSON line is logged for every match (blocked or traced). `/api/health` and `OPTIONS` requests are never affected.

### Changed
- The frontend now cancels superseded user-lookup, download, parts, and convert requests when a newer operation starts (in addition to the existing timeout and stale-response guards). Intentional cancellations are silent; a real timeout still shows its error. `AbortSignal.any` is feature-detected with a manual fallback when unavailable.
- Advanced Options exposes a split-mode selector (`separate` vs the legacy `compat` alias), and custom export filenames also rename the OBJ/MTL pair inside client-side OBJ ZIPs. The sidebar follows the 960px breakpoint (open by default on desktop, closed with a slide-over drawer on mobile).

### Fixed
- Mobile Account Information card now stays strictly inside the 3D preview below the HUD bar (clearing the Debug toggle), wraps long display names/usernames and compatibility pills, stays compact under 640px, and hides while the mobile Debug drawer is open.
- `DOWNLOADS_TTL_HOURS=0` now disables the cache age sweep (previously it fell back to the 24-hour default).
- Rig pivots and hierarchy now follow the Roblox R6/R15 standard: R6 root at the torso center (`RootJoint`), legs parented under `Torso` with the synthetic R6 `Waist` removed, R6 shoulder/hip pivots at the torso-edge Motor6D positions; R15 gets an explicit `Waist` pivot at the torso interface, elbow/knee/wrist/ankle pivots at the midpoint of facing segment boxes, body-type-aware shoulder/hip ratios (block vs mesh vs Rthro/skinned), smooth blended limb skinning across elbows/knees/wrists/ankles, and `HumanoidRootPart` as the root bone name for both rigs. Layered-clothing avatars (`deriveHasLayeredClothing === true`) now auto-enable accessory bending by default in the convert route and the frontend checkbox (explicit `bendAccessories=0/1` still wins).
- `.env` values (such as `RATE_LIMIT_MAX` / `DOWNLOAD_RATE_LIMIT_MAX`) are now loaded from `backend/.env` by absolute path regardless of the directory the server is launched from (previously `dotenv` looked in the launch cwd, so `node backend/server.js` from the repo root silently ignored the file and rate limits stayed at defaults). The effective rate limits are logged at startup, and AAE's own limiter 429 responses now carry a machine-readable `code` (`rate_limited` / `download_rate_limited`) distinct from upstream Roblox failures.
- Frontend layout polish: the top-right 3D viewport HUD now keeps `Backface culling` and `Debug` in one non-overlapping flex row (Debug drawer anchored below it), camera presets moved to the bottom-left and status to the bottom-right, the `THREE.GridHelper` renders from scene init, the redundant `About Website` accordion was removed, and the shell was normalized (card padding, section gaps, 36px form controls, CSS Grid advanced settings).
- The sidebar reopen button (`[≡] Avarixen`) is now always reachable at the top-left of the workspace when the sidebar is closed (desktop and mobile), hidden only while expanded; collapsing/expanding resizes the Three.js canvas via `ResizeObserver`.
- Export controls aligned 1:1 with the backend API: the format dropdown shows the 4 base formats (OBJ `.zip`, GLB `.glb`, glTF `.gltf`, FBX `.fbx`) with extension badges, a single `Separate assets` toggle sends `separate=1`, and the duplicate split-mode dropdown was removed. Custom export filenames still rename the OBJ/MTL pair in client-side OBJ ZIPs.
- The model tree now uses CSS guide lines (`1px solid #27272a`, 12px child indent) instead of ASCII prefixes, with compact single-line rows and right-aligned metadata/visibility toggles.
- Frontend layout: fixed the 3D viewport HUD so `Backface culling` and `Debug` no longer overlap (wrapped in a single `top`-right flex container), rendered the `THREE.GridHelper` from scene init, removed the redundant `About Website` accordion, and made the sidebar open by default on desktop (`>= 960px`) with a clean left-aligned shell and footer; on mobile the sidebar is a closed slide-over drawer behind the hamburger bar.
- Frontend refinement: replaced the fixed-position floating sidebar button with a non-sticky top-left utility bar (sidebar toggle + `Avarixen` brand + `API Online` badge) that never floats over the `BETA` banner or `Search Avatar` button; removed the 3D perspective preset buttons while keeping the 3/4 default view; moved the status message back to bottom-left; restyled `Account Information` to the dark minimalist theme (full-width card above the preview on mobile, floating top-left inside the canvas on desktop); un-fused the `Download` button and `▼` format trigger into two distinct buttons with a 6px gap; and compacted the footer bottom row (copyright, version, subtle Changelog button).
- Frontend layout: fused the `Download <FORMAT>` button and `▼` dropdown trigger into a single flush split button (0px gap); moved `Separate assets` and `Auto-rig (R6/R15) [Experimental]` into the same bordered action panel beside `Reload Model` and `Download`; unboxed `Advanced settings` (no border, `display: block`) with the new `Rig version` dropdown; swapped the footer so the Roblox disclaimer sits above the `© 2026 Avarixen / v1.3.0-beta.3 / View Changelog` bottom row.

### Removed
- The raw origin IP address from the `tools/` example files (`.env.example`, `convert-bench.sh`).
- The Docker-only performance harness under `tools/perf/` and the legacy Docker Compose development override (`compose.dev.yaml`) from `main`, along with Docker setup instructions in the README and configuration comments. Production deployment lives on the `deploy/backend` branch (hosting panel); local development uses native Node.js (`NODE_ENV=development npm start`). The CI workflow is unchanged (it never had a Docker job).

## 1.3.0-beta.2

### Added
- Conversions now run in a pool of worker threads, so a running export no longer blocks the event loop and health checks stay responsive. New environment variables: `MAX_WORKER_HEAP_MB`, `MAX_WORKER_RECYCLE_JOBS`, and `CONVERSION_DEADLINE_MS`.
- A stricter per-IP rate limit on the download endpoint, separate from the global API limit (`DOWNLOAD_RATE_LIMIT_MAX`, `DOWNLOAD_RATE_LIMIT_WINDOW_MS`).
- An optional, default-off cache-first download window (`DOWNLOADS_CACHE_FIRST_MS`) that can serve a recently cached avatar without re-fetching upstream.
- Startup recovery for downloads interrupted by a crash between the two commit renames.
- A Docker performance harness under `tools/perf/` (manual, not part of the automated test suite).
- An output-face budget that keeps memory bounded during mesh-quality subdivision (`MAX_OUTPUT_FACES`, `MAX_OUTPUT_FACES_FBX`).

### Changed
- A second simultaneous export or parts request from the same user now fails fast with `503` and a `Retry-After` header instead of queuing behind the first.
- Mesh-quality subdivision is capped by an output-face budget (500K for GLB/glTF, 400K for FBX); a requested subdivision level is lowered automatically when it would exceed the budget.
- Concurrent downloads for the same user are coalesced into a single upstream download.
- Recently used cache entries are protected from eviction for a configurable window (`DOWNLOADS_MIN_AGE_MS`).
- `/api/health` is exempt from the rate limiter, so uptime monitors are never throttled.

### Fixed
- The model explorer (parts) route no longer starves other users when one user has a long-running download or conversion.
- A deterministic worker out-of-memory now returns `503` without a `Retry-After` header (it is not transient).
- Interrupted downloads are restored on startup instead of being aged out.

### Security
- Metadata URLs are restricted to Roblox-owned hosts on the default HTTPS port (no non-default ports), preventing server-side request forgery.
- Asset hashes are validated against a strict URL-safe charset and length bound, preventing path/query injection into CDN URLs.

### Behavior changes
- A second simultaneous export or parts request from the same user now returns a fast `503` with `Retry-After` instead of queuing. (Per-tab the download button is disabled during a request, so normal single-tab use is unaffected; API clients and second tabs will see the 503.)
- Downloads are rate-limited per client IP (default 10 per minute; `DOWNLOAD_RATE_LIMIT_MAX` / `DOWNLOAD_RATE_LIMIT_WINDOW_MS`).
- Mesh-quality subdivision is capped by an output-face budget (500K GLB/glTF, 400K FBX), so a requested level can be lowered automatically.
- Conversion runs in worker threads. New environment variables: `MAX_WORKER_HEAP_MB`, `MAX_WORKER_RECYCLE_JOBS`, `CONVERSION_DEADLINE_MS`; a conversion that exceeds the deadline returns `504`.
- Recently used cache entries are protected from eviction (`DOWNLOADS_MIN_AGE_MS`); under quota pressure a new download can fail with `507` rather than evicting an active avatar.
- Startup recovery of interrupted downloads assumes ONE server instance per downloads volume (the per-user locks are in-process and the recovery renames files at startup).
- `/api/health` is exempt from the rate limiter.