# Avarixen Avatar Extractor — API Reference

REST API for the AAE backend. It resolves Roblox users, downloads/caches avatar assets, and converts them to GLB/GLTF/FBX.

- **Base URL (production):** `https://api.harrycore.web.id`
- **Base URL (local dev):** `http://localhost:3000`
- **Content type:** `application/json` for requests/responses; multipart `form-data` for avatar/model uploads (conversions/downloads return binary).
- **Localization:** error `message` fields honor the `Accept-Language` header (`en`, `id`).
- **Runtime:** requires Node.js 22+ (for `@simplewebauthn/server` v14).

---

## Quick start

```bash
# 1. Resolve a username -> user ID
curl -s -X POST https://api.harrycore.web.id/api/roblox/user \
  -H 'Content-Type: application/json' \
  -d '{"username":"builderman"}'

# 2. Download/cache the avatar assets
curl -s "https://api.harrycore.web.id/api/roblox/download/156"

# 3. Convert to GLB
curl -s -o avatar.glb "https://api.harrycore.web.id/api/roblox/convert/156/glb"
```

---

## Conventions

### Success / error shape
All JSON endpoints return:
```json
{ "success": true, ... }      // success
{ "success": false, "message": "Human readable message" }   // error
```

### Status codes
| Code | Meaning |
|---|---|
| `200` | OK |
| `201` | Created (account registration) |
| `400` | Bad request (invalid ID, empty username, unsupported format, invalid account fields/prefs) |
| `401` | Authentication required or invalid credentials/current password |
| `403` | CSRF origin rejected or suspended account |
| `404` | Not found (unknown user, OBJ not cached, unknown session ref) |
| `409` | Username or email already registered |
| `413` | Input or asset exceeds a configured size limit |
| `415` | Mutation sent without `Content-Type: application/json` |
| `422` | Conversion failed (e.g. auto-rig failed) |
| `429` | Rate limited (`Retry-After` header) |
| `500` | Server/config error (missing API key, write failure) |
| `502` | Upstream Roblox failure |
| `503` | Conversion/download/parts queue full (retry later) |
| `504` | Upstream timeout |
| `507` | Cache quota or free-disk threshold reached |

### Rate limiting
`/api/*` is limited to **60 requests/minute per IP** (`RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS`). Exceeding it returns `429` with a `Retry-After` header (seconds). `/assets/*` and `/` are not rate-limited. In production, configure `TRUST_PROXY=cloudflare` behind Cloudflare Tunnel or a trusted hop/CIDR list; `TRUST_PROXY=true` is rejected.

Auth and account endpoints use a split limit:
- **Strict per-IP limiter** (`AUTH_RATE_LIMIT_MAX=10` / `AUTH_RATE_LIMIT_WINDOW_MS=900000`) applies only to `POST /api/auth/login`, `POST /api/auth/register`, and `POST /api/account/password`.
- **Generous per-account limiter** (`ACCOUNT_RATE_LIMIT_MAX=60` / `ACCOUNT_RATE_LIMIT_WINDOW_MS=60000`) applies to normal authenticated account endpoints (`/api/account/profile`, `/api/account/sessions*`, `/api/account/prefs`, `/api/account/api-keys*`), keyed by authenticated account ID with IP fallback.
- **Dedicated upload limiter** (`UPLOAD_RATE_LIMIT_MAX=10` / `UPLOAD_RATE_LIMIT_WINDOW_MS=900000`) applies only to multipart upload routes (`POST /api/account/avatar`, `POST /api/account/assets/upload`), keyed by account ID, so upload bursts never starve normal account calls.

Valid API keys presented on `/api/roblox/*` use their own per-key limit (`rate_limit_max`/minute, default 60) instead of the anonymous per-IP bucket. Requests carrying an invalid, revoked, or expired key return `401` and never fall back to guest access.

### Resource limits
Downloads are admitted by `MAX_CONCURRENT_DOWNLOADS` / `MAX_DOWNLOAD_QUEUE` and bounded by `MAX_ASSET_BYTES`, `MAX_AVATAR_BYTES`, and `DOWNLOAD_TIMEOUT_MS`. Conversion and explorer parsing are admitted by `MAX_CONCURRENT_CONVERSIONS` / `MAX_CONVERSION_QUEUE` and `MAX_CONCURRENT_PARTS` / `MAX_PARTS_QUEUE`. OBJ inputs are limited by `MAX_OBJ_BYTES`, `MAX_OBJ_VERTICES`, and `MAX_OBJ_FACES`. Oversized inputs return `413`; exhausted queues return `503`.

### CORS
Controlled by `CORS_ORIGINS` (comma-separated). Credentialed requests echo only exact allowlisted origins (never `*`) and set `Access-Control-Allow-Credentials: true`. If unset in development, CORS is permissive with a warning. Production requires explicit origins.

---

## Endpoints

### `GET /`
Service info.

**200**
```json
{ "status": "online", "name": "Avarixen Avatar Extractor", "version": "1.4.0-beta.7" }
```

---

### `GET /api/health`
Lightweight health probe.

**200**
```json
{ "status": "online", "version": "1.4.0-beta.7" }
```

---

## Accounts, sessions, and preferences

Accounts are optional: when `AUTH_ENABLED=false` or MySQL (`DB_*`) is not configured, `/api/auth/*`, `/api/account/*`, and `/api/users/:username` return `503` with `code: "auth_unavailable"` while `/api/health` and `/api/roblox/*` keep working. Session cookies are host-only (`Path=/; HttpOnly; SameSite=Lax`; `Secure` when `COOKIE_SECURE=true`). Mutating endpoints require a valid session cookie, JSON content type, and — when an `Origin` header is present — an exact match in `CORS_ORIGINS`.

### Auth endpoints
| Method | Path | Description |
|---|---|---|
| `POST` | `/api/auth/register` | Create account (`username`, `email`, `password`, optional `displayName`), start session, set cookie. `409` on duplicate username/email. |
| `POST` | `/api/auth/login` | Sign in with `identifier` (username or email) + `password`. Generic `401` on failure; `403` for suspended accounts. |
| `POST` | `/api/auth/logout` | Delete current session row and clear cookie. |
| `GET` | `/api/auth/me` | Returns `{ authenticated: true, user }` or `{ authenticated: false, user: null }` (`200`, no console-spamming `401`). |
| `GET` | `/api/auth/providers` | Provider discovery: `{ authEnabled, passkeys, discord }` so the frontend hides unconfigured login options. |
| `POST` | `/api/auth/passkey/options` | Discoverable/usernameless passkey sign-in options (optional `identifier` narrows `allowCredentials`). Stores a one-time 5-minute `webauthn_auth` challenge. Strict auth limiter. |
| `POST` | `/api/auth/passkey/verify` | Verify passkey assertion + signature counter, update `counter`/`last_used_at`, set session cookie, audit `passkey_login`. `403` for suspended accounts. Strict auth limiter. |
| `GET` | `/api/auth/discord/start` | Start Discord OAuth2 (`?mode=login|link`, PKCE `S256`, hashed one-time state). `mode=link` requires an active session; `503` when Discord env is unset. |
| `GET` | `/api/auth/discord/callback` | Validate/consume OAuth state, exchange code with timeout, fetch `/users/@me`, sign in or link, set session cookie, redirect to the frontend. Never auto-links matching emails; returns `?oauth_error=discord_email_in_use`. |
| `GET` | `/api/users/:username` | Public profile: `publicId`, `username`, `displayName`, `bio`, `avatarUrl` (derived `/api/media/avatars/...` or `null`), `robloxUserId`, `createdAt`, `role` only. |

### Account endpoints (session required)
| Method | Path | Description |
|---|---|---|
| `PATCH` | `/api/account/profile` | Update `displayName` (1–48 chars), `bio` (0–280), optional `robloxUserId` (digits or `null`). Snake_case aliases accepted. Audit-logged as `profile_updated`. |
| `POST` | `/api/account/password` | Requires `currentPassword` + `newPassword` (8–128). Wrong current password → `401`; revokes all other sessions and audit-logs `password_changed`. |
| `GET` | `/api/account/sessions` | Active sessions with `ref` (16-char hash prefix; never raw tokens/full hashes), `userAgent`, `ipPrefix`, `createdAt`, `lastUsedAt`, `expiresAt`, `isCurrent`. |
| `DELETE` | `/api/account/sessions/:sessionRef` | Revoke one session owned by the current user (`404` for unknown/cross-user refs). |
| `POST` | `/api/account/sessions/revoke-others` | Revoke every session except the current one. |
| `GET` | `/api/account/prefs` | Return whitelisted synced prefs (or `{}`). |
| `PUT` | `/api/account/prefs` | Save whitelisted prefs: `theme`, `accent`, `format`, `subdivision`, `rigVersion`, `bendAllByDefault`, `autoRigDefault`, `exportName`. Unknown/local-only keys (e.g. custom API URL) are rejected with `400`. |
| `GET` | `/api/account/api-keys` | List the caller's API keys (`publicId`, `name`, `keyPrefix`, `scopes`, `rateLimitMax`, `requestCount`, `lastUsedAt`, `expiresAt`, `revokedAt`, `createdAt`). Never returns `keyHash`. |
| `POST` | `/api/account/api-keys` | Create an API key (`name` 1–64 chars, optional `expiresInDays` 1–365). Returns the raw `apiKey` (`aae_live_...`) once with `201`; max 10 active keys per user (`409`). Audit-logged as `api_key_created`. |
| `DELETE` | `/api/account/api-keys/:publicId` | Revoke one key owned by the caller (`404` for unknown/cross-user). Audit-logged as `api_key_revoked`. |
| `POST` | `/api/account/passkeys/options` | Generate passkey registration options (`userID` = opaque `public_id` bytes, excludes existing credentials). Stores a one-time 5-minute `webauthn_reg` challenge. |
| `POST` | `/api/account/passkeys/verify` | Consume/delete registration challenge, verify attestation against `WEBAUTHN_RP_ID` + `WEBAUTHN_ORIGIN`, store credential + optional label (1–64 chars), audit `passkey_added`. |
| `GET` | `/api/account/passkeys` | List caller's passkeys (`publicId`, `label`, `deviceType`, `backedUp`, `transports`, `lastUsedAt`, `createdAt`). Never returns `public_key` or `credential_id`. |
| `PATCH` | `/api/account/passkeys/:publicId` | Rename a caller-owned passkey label (1–64 chars; cross-user `404`). |
| `DELETE` | `/api/account/passkeys/:publicId` | Remove a caller-owned passkey. Blocked with `409` if it is the caller's last login method. Audit `passkey_removed`. |
| `GET` | `/api/account/oauth` | List linked OAuth providers (`provider`, `providerUsername`, `createdAt`). |
| `DELETE` | `/api/account/oauth/:provider` | Unlink a provider; blocked with `409` if it is the caller's last login method. Audit `oauth_unlinked`. |
| `POST` | `/api/account/avatar` | Multipart `avatar` field. PNG/JPEG/WebP only (SVG and mismatched magic bytes rejected); max `AVATAR_UPLOAD_MAX_BYTES` (2 MiB), re-encoded to 512px WebP with EXIF/metadata stripped and stored as `avatars/<userPublicId>/<hash16>.webp`. Updates `users.avatar_key`, removes the previous file after DB commit, audits `avatar_updated`, returns `{ avatarUrl }`. |
| `DELETE` | `/api/account/avatar` | Clear `users.avatar_key`, remove the stored file, audit `avatar_removed`, return `{ avatarUrl: null }`. |
| `GET` | `/api/account/assets` | List the caller's published assets across `public`/`unlisted`/`hidden` and review states, including `moderationReason`/`reviewNote` when present. Never exposes internal IDs or email. |
| `POST` | `/api/account/assets` | Publish a Roblox preset (`title` 1–64, `description` 0–280, `robloxUserId`, optional `robloxUsername`, `tags`, `preset`, `thumbnailUrl`, `visibility`, optional `category`/`license`). Presets default to `review_status='approved'`. Max 50 assets per user (`409`). Audit `asset_published`. |
| `POST` | `/api/account/assets/upload` | Multipart 3D model upload (`file` `.zip` OBJ/MTL/PNG or `.glb`, optional `thumbnail`, plus `title`, `description`, `tags`, `category`, `license`, `visibility`, optional `robloxUserId`/`robloxUsername`). Validated off-thread; enters `pending_review` (admins may opt into `autoApprove`). Returns `201` with asset, or `422` with structured `errors` on validation failure (audit `asset_upload_rejected_validation`). Audit `asset_submitted`. |
| `PATCH` | `/api/account/assets/:publicId` | Owner-only update of `title`, `description`, `tags`, `preset`, `thumbnailUrl`, `visibility`, `category`, and `license` (`404` cross-user). Owners cannot change `review_status` or `moderation_status` (fields ignored; `400 asset_no_changes` when only those are sent). Audit `asset_updated`. |
| `DELETE` | `/api/account/assets/:publicId` | Owner-only delete (`404` cross-user); likes cascade; uploaded model `pending/`/`approved/` storage and cached downloads are removed. Audit `asset_deleted`. |

### Passkeys (WebAuthn) & Discord OAuth2

Passkeys use `@simplewebauthn/server` on the backend and native `navigator.credentials.create` / `.get` in the browser (no external scripts or CSP loosening). Challenges are stored hashed in `auth_challenges` (`backend/migrations/003_passkeys_oauth.sql`) and deleted atomically on verification.

Environment variables:
| Variable | Default | Description |
|---|---|---|
| `WEBAUTHN_ENABLED` | `true` when `AUTH_ENABLED=true` and RP ID/Origin set | Enable passkey registration and sign-in. |
| `WEBAUTHN_RP_NAME` | `Avarixen Avatar Extractor` | Relying-party display name. |
| `WEBAUTHN_RP_ID` | `rblx.harrycore.web.id` | Relying-party domain. |
| `WEBAUTHN_ORIGIN` | `https://rblx.harrycore.web.id` | Expected origin (also used as OAuth frontend redirect origin). |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` / `DISCORD_REDIRECT_URI` | empty | Discord OAuth2 app credentials. All three are required; `/api/auth/discord*` returns `503` when unset. |

Discord login never auto-links an unrecognized Discord identity to an existing account by matching email; users must sign in and link from Security → Connected Accounts. New Discord-only accounts are created with `password_hash = NULL` and `email_verified_at` set only when Discord reports `verified: true`. All `WEBAUTHN_*`, `DISCORD_*`, `DB_*`, and `SESSION_*` variables are excluded from the conversion worker environment allowlist.

### Published Assets, Uploads & Community

Published assets are rows in `published_assets` (`backend/migrations/004_published_assets.sql`, extended by `005_uploads_review_queue.sql`). Two source types share the table:

- **`roblox_preset`** (`source_format='roblox'`, default `review_status='approved'`): Roblox user ID/username, title/description, normalized tags (up to 5 lowercase `[a-z0-9-]` tags, max 20 chars each), strict allowlisted exporter preset (`format`, `subdivision`, `rigVersion`, `bendAll`, `autoRig`), and optional HTTPS `*.rbxcdn.com` thumbnail URL.
- **`uploaded_model`** (`source_format='obj'|'glb'`): metadata-only row pointing at validated files under `STORAGE_DIR` (`models/pending/<assetPublicId>/` or `models/approved/<assetPublicId>/`). No user uploads are ever served via `express.static`; all media goes through `/api/media/*`.

Upload dependencies (all Node 22 Linux x64 prebuilt/JS-safe, no node-gyp compilation): `busboy` for streaming multipart parsing with strict file/field/size caps, `yauzl` for streaming ZIP inspection (no naive extract-all), and `sharp` (prebuilt libvips) for magic-byte/format validation, dimension caps, EXIF stripping, and WebP re-encoding. ZIP entries are inspected for Zip Slip (`../`/absolute), symlinks, encryption, nested archives, disallowed extensions (only `.obj`/`.mtl`/`.png`/`.jpg`/`.jpeg`/`.webp`), and streaming uncompressed byte budgets; `.mtl` external/absolute/traversal references are stripped and textures are validated/re-encoded; `.glb` verifies magic/version/chunk bounds/JSON cap and rejects external buffer or image URIs. Geometry budgets enforce non-empty finite OBJ/GLB geometry and `MODEL_MAX_TRIANGLES`; duplicate SHA-256 matches are flagged as review warnings, not silently rejected. Validation runs in a dedicated worker thread with an empty environment (no `STORAGE_*`, `UPLOAD_*`, `MODEL_*`, `AVATAR_*`, `DB_*`, `SESSION_*`, `WEBAUTHN_*`, or `DISCORD_*` variables forwarded).

Storage configuration (`backend/config.js`, `backend/.env.example` → § Media Storage & Uploads):
| Variable | Default | Description |
|---|---|---|
| `DOWNLOADS_DIR` | `<repo>/downloads` | Writable avatar download/convert cache (served at `/assets`). Flattened deployments set this to their writable cache dir (e.g. `/opt/avarixen/backend/downloads`). |
| `STORAGE_DIR` | `<backend>/storage` | Root for avatars, models, tmp, and download cache; gitignored, never inside `public/`. |
| `STORAGE_MAX_BYTES` | `1073741824` | Global hard cap across stored uploads (1 GiB). |
| `USER_STORAGE_QUOTA_BYTES` | `52428800` | Per-user quota across avatar + model uploads (50 MiB). |
| `AVATAR_UPLOAD_MAX_BYTES` | `2097152` | Avatar/thumbnail max bytes (2 MiB). |
| `MODEL_UPLOAD_MAX_BYTES` | `15728640` | Model archive max compressed bytes (15 MiB). |
| `MODEL_UNCOMPRESSED_MAX_BYTES` | `52428800` | Streaming uncompressed archive budget (50 MiB). |
| `MODEL_MAX_TRIANGLES` | `100000` | OBJ/GLB triangle budget. |
| `MAX_PENDING_UPLOADS_PER_USER` | `3` | Pending-review uploads allowed per user. |
| `REJECTED_UPLOAD_TTL_DAYS` | `7` | Rejected folder retention before pruning. |
| `UPLOAD_RATE_LIMIT_MAX` / `UPLOAD_RATE_LIMIT_WINDOW_MS` | `10` / `900000` | Dedicated upload limiter keyed by account ID (does not consume normal account route budget). |

On-disk layout:
```text
<STORAGE_DIR>/
├── avatars/<userPublicId>/<sha256_16>.webp
├── models/pending/<assetPublicId>/{source.glb | model.obj, model.mtl?, textures/*, thumb.webp?, manifest.json}
├── models/approved/<assetPublicId>/{...}
├── downloads/<assetPublicId>/...      # temporary on-demand conversion cache
└── tmp/                              # upload scratch, cleaned in finally
```

Public community reads strictly require `visibility = 'public' AND moderation_status = 'active' AND review_status = 'approved'`; unlisted/hidden/pending/rejected assets return `404` to guests unless the caller is the owner or an admin.

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/community/assets` | Guest | Paginated public approved list (`?q=&tag=&rig=&sort=newest\|popular&page=&limit=`). Author `{ publicId, username, displayName, avatarUrl }` only; `likedByMe` reflects a valid session cookie. |
| `GET` | `/api/community/assets/:publicId` | Guest | Single approved public asset; `404` unless public+active+approved (owner/admin may also view their own/unlisted/hidden states). |
| `GET` | `/api/users/:username/assets` | Guest | Public approved assets owned by `:username`. |
| `POST` | `/api/community/assets/:publicId/like` | Session + Origin | Toggle like in a transaction/atomic recount; returns `{ liked, likeCount }`. `404` for hidden/unapproved/missing assets. |
| `GET` | `/api/community/assets/:publicId/download/:format` | Guest/owner/admin | Approved uploaded model download. `format=zip` streams `model.obj`/`model.mtl`/`textures/*` for OBJ sources; `glb`/`gltf`/`fbx` run on-demand through the OBJ conversion worker pool and cache under `downloads/` (cleaned periodically, not stored permanently). `source_format='glb'` serves `source.glb` directly for `glb` and returns `501` for other formats (full GLB re-conversion is deferred to v1.5.0). |
| `GET` | `/api/media/avatars/:userPublicId/:filename` | Guest | Strict regex (`^[A-Za-z0-9_-]{8,24}$` + `^[a-f0-9]{16}\.webp$`), `Cache-Control: public, max-age=86400, immutable`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: cross-origin`. |
| `GET` | `/api/media/models/approved/:assetPublicId/*` | Guest/owner/admin | Allowlisted relative paths (`model.obj`, `model.mtl`, `source.glb`, `thumb.webp`, `textures/<safe>`); only when approved+active, visibility public or owner/admin. `Cache-Control: public, max-age=3600`. |
| `GET` | `/api/media/models/pending/:assetPublicId/*` | Session owner/admin | Private preview files; `401` for guests, `403` for other users (including `trusted`), `Cache-Control: private, no-store`. |
| `GET` | `/api/site/status` | Guest | Public cached site controls snapshot: `registrationsPaused`, `apiKeysFrozen`, `uploadsPaused`, `queuesPaused`, `maintenanceMode`, and `announcement` (`enabled`, `level`, `message`). |

Admin moderation routes (session + `role === 'admin'` + Origin CSRF + JSON):
| Method | Path | Description |
|---|---|---|
| `GET` | `/api/admin/review-queue` | Paginated (`?status=pending_review\|approved\|rejected\|hidden\|all&q=&page=&limit=`, default `pending_review`) queue with author username/avatar/email, validation stats, duplicate SHA-256 warnings, thumbnail/preview URLs, and `pendingCount`. |
| `POST` | `/api/admin/review-queue/:publicId/approve` | Move `pending/<id>` → `approved/<id>` (EXDEV copy+unlink fallback), set `review_status='approved'`, `moderation_status='active'`, reviewer/timestamp/optional note; audit `admin_asset_approved`. |
| `POST` | `/api/admin/review-queue/:publicId/reject` | Require `reason` (1–280 chars); set `review_status='rejected'`, `review_note`, reviewer/timestamp; audit `admin_asset_rejected`. Files remain private until pruned. |
| `GET` | `/api/admin/assets` | Paginated global moderation list (`?q=&status=active\|hidden&user=&page=&limit=`). |
| `PATCH` | `/api/admin/assets/:publicId` | Hide/restore (`moderationStatus`, optional `moderationReason` 0–200 chars) and/or edit metadata (`title`, `description`, `tags`, `category`, `license`, `visibility`). Audit `admin_asset_moderated` / `admin_asset_updated`. |
| `POST` | `/api/admin/assets/:publicId/transfer` | Transfer ownership to `targetUsername` (active target, not same owner). Audit `admin_asset_transferred`. |
| `DELETE` | `/api/admin/assets/:publicId` | Permanently delete an asset row and its stored model/download files. Audit `admin_asset_deleted`. |
| `POST` | `/api/admin/assets/bulk` | Bulk `approve`, `reject`, `hide`, `restore`, or `delete` up to 25 `publicIds` with optional `reason`; returns `{ succeeded, failed }` per-item results. |

`npm run storage:prune` (and a daily unref'd timer in `server.js`) runs `pruneRejectedUploads()`, deleting rejected folders older than `REJECTED_UPLOAD_TTL_DAYS`, purging revoked API keys older than 7 days, expired sessions, and expired auth challenges, and never touching approved assets or `audit_logs`. It returns `{ rejectedUploadsDeleted, revokedApiKeysPurged, expiredSessionsPurged, expiredChallengesPurged }`.

### Example — profile and preferences
```bash
# Sign in (cookie jar)
curl -s -c cookies.txt -X POST https://api.harrycore.web.id/api/auth/login \
  -H 'Content-Type: application/json' -H 'Origin: https://rblx.harrycore.web.id' \
  -d '{"identifier":"demo","password":"correct-horse-battery"}'

# Update profile
curl -s -b cookies.txt -X PATCH https://api.harrycore.web.id/api/account/profile \
  -H 'Content-Type: application/json' -H 'Origin: https://rblx.harrycore.web.id' \
  -d '{"displayName":"Demo","bio":"Hello","robloxUserId":"4437958744"}'

# Save synced preferences (custom API base URL is local-only and rejected here)
curl -s -b cookies.txt -X PUT https://api.harrycore.web.id/api/account/prefs \
  -H 'Content-Type: application/json' -H 'Origin: https://rblx.harrycore.web.id' \
  -d '{"prefs":{"theme":"dark","accent":"blue","format":"glb","subdivision":"0","rigVersion":"classic","bendAllByDefault":false,"autoRigDefault":false,"exportName":"{username}_{userId}"}}'
```

---

## API keys and Admin

API keys are optional programmatic credentials for `/api/roblox/*` (user lookup, avatar, profile, download, parts, and convert). They are **never** accepted on `/api/auth/*`, `/api/account/*`, or `/api/admin/*`; those routes require a session cookie. When `AUTH_ENABLED=true`, send a key with either `Authorization: Bearer aae_live_...` or `X-API-Key: aae_live_...`. Guest access without a key remains open.

Raw keys are `aae_live_` + 32 random bytes base64url. Only the short `key_prefix` (e.g. `aae_live_9f2a`) and SHA-256 `key_hash` are stored (`backend/migrations/002_api_keys.sql`). A presented key must be unrevoked, unexpired, owned by an `active` user, and carry the `roblox:read` scope; otherwise the request returns `401`. Valid keys bypass `BLOCK_CF_WORKERS` but never `BLOCKED_IPS`. Usage counters (`request_count`, `last_used_at`) are updated best-effort so database hiccups never stall requests.

Roles: `user`, `trusted`, and `admin`. Central limits live in `backend/roles.js` (`ROLE_LIMITS`); `GET /api/auth/me` exposes safe per-role `limits`. `trusted` bypasses manual upload review only — all automated validation, quota, and SHA-256 checks still run — and receives `403` on `/api/admin/*` and on other users' pending media. `admin` and `trusted` accounts receive higher API-key/account rate limits, storage quota, pending upload, API key, and published asset limits.

Global site controls are stored in `site_settings` (`backend/migrations/006_roles_site_controls.sql`) and cached for 10 seconds with immediate invalidation on write. `registrations_paused` blocks password registration and new Discord account creation (`503`) while existing logins keep working; `api_keys_frozen` returns `503` `code: "api_keys_frozen"` for `aae_live_...` keys without affecting sessions; `uploads_paused` returns `503` on upload routes; `maintenance_mode` blocks non-admin mutations (`503`, except login/logout/health/site-status) while reads and admin actions remain available; `queues_paused` is persisted and exposed for workers/UI.

Promote an existing account to admin from the CLI (no default admin accounts or passwords):
```bash
cd backend && npm run admin:promote -- <username>
```

### Admin endpoints (session + `role === 'admin'`)
Guests receive `401`; authenticated non-admins receive `403` (`code: "admin_forbidden"`). Mutations require JSON and the `Origin` CSRF guard. Responses never include `password_hash`, raw tokens, or `key_hash`.

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/admin/users` | Paginated search (`?q=&role=user\|trusted\|admin&status=&page=&limit=`). Returns safe user fields plus active key/session counts and role limits. |
| `GET` | `/api/admin/users/:usernameOrId` | User Inspector detail (username, public ID, or numeric ID): safe profile, role limits, and summary stats (uploads, assets, keys, passkeys, OAuth providers, account age, last login). |
| `PATCH` | `/api/admin/users/:usernameOrId` | Update `displayName`, `bio`, `robloxUserId`, `role` (`user`/`trusted`/`admin`), and/or `status` (`active`/`suspended`). Self-demote/self-suspend is blocked (`409`). Suspending revokes all target sessions. Audit-logged as `admin_user_updated` / `admin_user_suspended`. |
| `POST` | `/api/admin/users/:usernameOrId/revoke-sessions` | Force-logout a user (revoke all sessions). Audit-logged as `admin_sessions_revoked` / `admin_user_sessions_revoked`. |
| `DELETE` | `/api/admin/users/:usernameOrId` | Hard-delete a user and owned rows/files; requires `confirmUsername` matching the target, blocks self-delete and last-admin deletion (`409`). Audit-logged as `admin_user_deleted`. |
| `GET` | `/api/admin/api-keys` | Paginated list across all users (prefix, owner username, usage, status; never `keyHash`); supports scoped `?user=`. |
| `DELETE` | `/api/admin/api-keys/:publicId` | Revoke any key. Audit-logged as `admin_api_key_revoked`. |
| `GET` | `/api/admin/assets` | Paginated global published asset list (`?q=&status=active\|hidden&user=&page=&limit=`) with author username, visibility, moderation status, and like count. |
| `PATCH` | `/api/admin/assets/:publicId` | Edit metadata and/or hide/restore an asset (`title`, `description`, `tags`, `category`, `license`, `visibility`, `moderationStatus`, optional `moderationReason` 0–200 chars). Audit-logged as `admin_asset_updated` / `admin_asset_moderated`. |
| `POST` | `/api/admin/assets/:publicId/transfer` | Transfer ownership to `targetUsername`. Audit-logged as `admin_asset_transferred`. |
| `DELETE` | `/api/admin/assets/:publicId` | Delete an asset and its stored files. Audit-logged as `admin_asset_deleted`. |
| `POST` | `/api/admin/assets/bulk` | Bulk actions (`approve`, `reject`, `hide`, `restore`, `delete`) for up to 25 assets. |
| `GET` | `/api/admin/site-controls` | Current cached site controls, per-key update metadata (user/timestamp), cache state, and disk usage breakdown. |
| `PATCH` | `/api/admin/site-controls` | Update any of `registrationsPaused`, `apiKeysFrozen`, `uploadsPaused`, `queuesPaused`, `maintenanceMode`, and `announcement` (`enabled`, `level: info\|warn`, `message` ≤ 240 chars). Invalidates cache immediately; audit `admin_site_controls_updated`. |
| `POST` | `/api/admin/site-controls/prune` | Run storage/database cleanup now; returns the four structured prune counts; audit `admin_site_controls_pruned`. |
| `POST` | `/api/admin/site-controls/flush-cache` | Flush site-settings cache and profile/runtime caches; audit `admin_cache_flushed`. |
| `GET` | `/api/admin/review-queue` | Paginated upload review queue (`?status=pending_review\|approved\|rejected\|hidden\|all&q=&page=&limit=`) with `pendingCount`, validation stats, duplicate SHA-256 warnings, and private preview base URLs. |
| `POST` | `/api/admin/review-queue/:publicId/approve` | Approve a pending uploaded model (moves storage `pending/` → `approved/`). Audit `admin_asset_approved`. |
| `POST` | `/api/admin/review-queue/:publicId/reject` | Reject a pending uploaded model with required `reason` (1–280 chars). Audit `admin_asset_rejected`. |
| `GET` | `/api/admin/audit-logs` | Paginated newest-first audit log with actor username, action, target, parsed metadata, timestamp; optional `?action=` filter and scoped `?user=`. |
| `GET` | `/api/admin/health` | Live non-secret runtime snapshot: uptime, version, auth flag, DB ping status, RSS/heap memory, worker pool stats, queue depths, and profile cache entries/TTL. |

---

### `POST /api/roblox/user`
Resolve a Roblox username to a user ID.

**Request**
```json
{ "username": "builderman" }
```

**200**
```json
{
  "success": true,
  "user": { "id": 156, "username": "builderman", "displayName": "builderman" }
}
```

**Errors**
| Status | Message key |
|---|---|
| `400` | `user.empty` (blank), `user.invalid` (too long) |
| `404` | `user.not_found` |
| `502` | `user.upstream_failed` |
| `504` | `user.timeout` |
| `500` | `user.lookup_failed` |

---

### `GET /api/roblox/profile/:userId`
Aggregated public Roblox profile: core account info plus best-effort counts, headshot thumbnail, groups/roles, and currently worn avatar items. Uses only unauthenticated public Roblox endpoints (`users.roblox.com`, `friends.roblox.com`, `thumbnails.roblox.com`, `groups.roblox.com`, and `avatar.roblox.com`); it does not call inventory endpoints or catalog pricing/detail endpoints.

**Path**
| Param | Description |
|---|---|
| `userId` | Positive numeric Roblox user ID (`^[1-9]\d{0,19}$`) |

**200**
```json
{
  "success": true,
  "profile": {
    "id": 1,
    "name": "builderman",
    "displayName": "builderman",
    "description": "...",
    "created": "2006-09-01T00:00:00.000Z",
    "isBanned": false,
    "hasVerifiedBadge": false,
    "headshotUrl": "https://tr.rbxcdn.com/...",
    "avatarType": "R15",
    "counts": { "friends": 0, "followers": 0, "following": 0 },
    "equipped": [
      {
        "id": 301811432,
        "name": "Oakley Pants",
        "assetType": { "id": 12, "name": "Pants" },
        "thumbnailUrl": "https://tr.rbxcdn.com/.../150/150/Pants/Png/noFilter"
      }
    ],
    "groups": [
      {
        "id": 123,
        "name": "Example Group",
        "memberCount": 456,
        "isVerifiedBadge": true,
        "role": { "name": "Member", "rank": 1 }
      }
    ],
    "partialFailures": []
  }
}
```
Secondary sections are fetched in parallel with `Promise.allSettled`. A failed secondary endpoint becomes `null` (`counts.friends`, `counts.followers`, `counts.following`, `headshotUrl`, `groups`, `equipped`, or `avatarType`) and its section key (`friends`, `followers`, `following`, `headshot`, `groups`, or `equipped`) is added to `partialFailures`; the response is still `200`.

`avatarType` is `"R6"`, `"R15"`, or `null`. `equipped` comes from `GET https://avatar.roblox.com/v1/users/{userId}/avatar`; only assets with a positive numeric ID are kept (capped at `100`), normalized to `{ id, name, assetType: { id, name }, thumbnailUrl }`. Thumbnails come from `GET https://thumbnails.roblox.com/v1/assets` in chunks of up to `50` asset IDs, only when at least one valid asset exists. `thumbnailUrl` is `null` for missing, non-`Completed`, or invalid URLs; any missing/invalid thumbnail or thumbnail request failure keeps the equipped items and adds `"equippedThumbnails"` to `partialFailures`. If the avatar endpoint itself fails, `equipped` and `avatarType` are `null` and `"equipped"` is added to `partialFailures`. Headshot and item thumbnail URLs are returned only when they are `https://` on `*.rbxcdn.com`. Successful responses are cached in memory for `PROFILE_CACHE_TTL_MS` (default `90000` ms, max `200` entries); `5xx`/network errors are not cached.

**Errors**
| Status | Message key |
|---|---|
| `400` | `profile.invalid_user_id` |
| `404` | `profile.not_found` |
| `502` | `profile.upstream_failed` |
| `504` | `profile.timeout` |

---

### `GET /api/roblox/avatar/:userId`
Fetch raw Roblox avatar-3D metadata (thumbnail image URL).

**200**
```json
{ "success": true, "avatar": { "...": "raw Roblox avatar-3d payload" } }
```

**Errors**
| Status | Message key |
|---|---|
| `400` | `avatar.invalid_user_id` |
| `500` | `avatar.not_configured` (no API key) |
| `502` | `avatar.upstream_failed` |
| `504` | `avatar.timeout` |
| `500` | `avatar.failed` |

---

### `GET /api/roblox/download/:userId`
Download the avatar's OBJ/MTL/textures and cache them under `downloads/<userId>/`. **Must be called before `/convert`.**

**200**
```json
{
  "success": true,
  "message": "Avatar downloaded successfully.",
  "textureCount": 3,
  "files": [
    "/assets/156/avatar.obj",
    "/assets/156/avatar.mtl",
    "/assets/156/texture1.png"
  ],
  "totalSize": 2043322,
  "rigType": "R6",
  "robloxType": "R6",
  "compatibility": { "status": "compatible", "matched": 6, "expected": 6, "missing": [] }
}
```
`rigType` and `robloxType` are `"R6"`, `"R15"`, or `null`. `compatibility` describes geometry-based body-part matching.

**Errors**
| Status | Message key |
|---|---|
| `400` | `download.invalid_user_id` |
| `413` | `download.too_large` |
| `500` | `download.not_configured`, `download.write_failed`, `download.failed` |
| `502` | `download.upstream_avatar_failed`, `download.metadata_failed`, `download.metadata_invalid`, `download.metadata_incomplete` |
| `503` | `download.busy` (`Retry-After`) |
| `504` | `download.timeout` |
| `507` | `download.no_space` |

---

### `GET /assets/:userId/:file`
Static avatar files (served with CORS). Files: `avatar.obj`, `avatar.mtl`, `texture1.png`, `texture2.png`, …

Used by the 3D viewer and the client-side OBJ download.

---

### `GET /api/roblox/parts/:userId`
Part/group metadata for the model explorer sidebar.

**200**
```json
{
  "success": true,
  "rigType": "R6",
  "groups": [
    { "name": "Torso", "vertices": 44, "faces": 12, "type": "player", "part": "Torso" }
  ]
}
```
`rigType` may be `null`; `part` may be `null` for accessories.

**Errors**
| Status | Message key |
|---|---|
| `400` | `convert.invalid_user_id` |
| `404` | `convert.no_obj` |
| `413` | `convert.too_large` |
| `500` | `convert.failed` |
| `503` | `parts.busy` (analysis queue full; `Retry-After`) |

---

### `GET /api/roblox/convert/:userId/:format`
Convert a cached avatar to a 3D format.

**Path**
| Param | Values |
|---|---|
| `userId` | numeric Roblox user ID |
| `format` | `glb`, `gltf`, `fbx` |

**Query parameters**
| Param | Values | Description |
|---|---|---|
| `rig` | `1` | Auto-rig (GLB/GLTF/FBX) |
| `moreJoints` | `1` | R6 extra bones (hands, elbows, knees, feet, waist); requires `rig=1` |
| `subdivision` | `0`–`4` | Mesh quality: 0 Minimal (Default), 1 Low, 2 Medium, 3 High, 4 Extreme |
| `separate` | `1` | ZIP with external `.bin`/textures (GLTF/FBX only; ignored for GLB) |
| `compat` | `1` | Alias for `separate` |
| `bendAccessories` | `0`/`1` | Skin multi-part R15 clothing (requires `rig=1`) |
| `name` | string | Download filename stem and root object name. Sanitized, trailing locked extensions stripped, and used directly as the complete filename stem (no `_userId` suffix is appended). Defaults to `<userId>` for filenames and `Avatar` for the root object name. |

**Responses**
| Format | Success | `separate=1` |
|---|---|---|
| `glb` | `model/gltf-binary` (`.glb`) | n/a (always single file) |
| `gltf` | `model/gltf+json` (`.gltf`) | `application/zip` (`.gltf` + `.bin` + textures) |
| `fbx` | `application/octet-stream` (`.fbx`) | `application/zip` (`.fbx` + textures) |

Files are sent with `Content-Disposition: attachment; filename="<name>.<ext>"`, where `<name>` is the sanitized `name` query parameter or `<userId>` when `name` is omitted/empty. For example, `?name=0xHarry_4437958744` produces `0xHarry_4437958744.glb` (not `0xHarry_4437958744_4437958744.glb`). Separate-assets ZIP responses use `<name>.zip` and contain `<name>.gltf` or `<name>.fbx`.

**Errors**
| Status | Message key |
|---|---|
| `400` | `convert.invalid_user_id`, `convert.unsupported` |
| `404` | `convert.no_obj` (download first) |
| `422` | `convert.rig_failed` (auto-rig error when `rig=1`) |
| `503` | `convert.busy` (conversion queue full; retry later) |
| `500` | `convert.failed` |

`HEAD` requests to `/download` and `/convert` return `405`; these endpoints have side effects.

### Example — parallel conversions
```bash
for fmt in glb gltf fbx; do
  curl -s -o "/tmp/avatar.$fmt" \
    "https://api.harrycore.web.id/api/roblox/convert/156/$fmt?rig=1&subdivision=2" &
done
wait
```

---

## Typical flow
1. `POST /api/roblox/user` → `user.id`
2. `GET /api/roblox/download/:id` → cache OBJ/MTL/textures
3. (optional) `GET /api/roblox/parts/:id` → explorer data
4. `GET /api/roblox/convert/:id/:format` → download the model

## Notes
- `/convert` requires a prior `/download` for that user (files cached under `downloads/<id>/`).
- Cached downloads are deleted after `DOWNLOADS_TTL_HOURS` (default **24h**) or when `DOWNLOADS_MAX_BYTES` is exceeded (default **5 GiB**; `0` explicitly means unlimited). `MIN_FREE_DISK_BYTES` blocks new downloads when free space is low.
- Conversion is CPU-bound and bounded by `MAX_CONCURRENT_CONVERSIONS` / `MAX_CONVERSION_QUEUE`; parallel requests share the same process/cores.
- `subdivision` refines the **body only** (Head + `Handle*` accessories excluded). Capped at ~3.5M faces.
- `rig`/`moreJoints` apply to GLB/GLTF/FBX; OBJ is always the original geometry.