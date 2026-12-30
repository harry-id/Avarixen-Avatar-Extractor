// Pure UI helpers for the redesigned frontend shell: changelog notice
// version constant, custom API base URL, camera presets, and model-tree
// branch prefixes. Kept side-effect free (storage/location are passed in) so
// they can be unit tested with the Node test runner.

// Changelog modal version marker kept for compatibility.
export const APP_CHANGELOG_VERSION = "frontend-redesign-1";

// Theme presets (persisted inside aae_prefs.theme, with a legacy aae_theme
// fallback read). Anything unknown falls back to Obsidian/dark.
export const THEME_DEFAULT = "dark";
export const THEME_PRESETS = ["dark", "light", "blue"];

export function normalizeTheme(value) {
    const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
    return THEME_PRESETS.includes(raw) ? raw : THEME_DEFAULT;
}

export function loadStoredTheme(storage) {
    const read = (key) => {
        try {
            return storage && typeof storage.getItem === "function"
                ? storage.getItem(key)
                : null;
        } catch {
            return null;
        }
    };

    const prefsRaw = read("aae_prefs");
    if (prefsRaw) {
        try {
            const parsed = JSON.parse(prefsRaw);
            const rawTheme = parsed && typeof parsed.theme === "string"
                ? parsed.theme.trim().toLowerCase()
                : "";
            if (THEME_PRESETS.includes(rawTheme)) {
                return rawTheme;
            }
        } catch {
            // Malformed prefs fall through to the legacy key.
        }
    }

    return normalizeTheme(read("aae_theme"));
}

// Accent color presets (persisted inside aae_prefs). "neutral" is accepted as
// an alias for the mono preset; anything unknown falls back to blue.
export const ACCENT_DEFAULT = "blue";
export const ACCENT_PRESETS = ["blue", "violet", "cyan", "emerald", "amber", "rose", "mono"];

export function normalizeAccent(value) {
    const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
    const normalized = raw === "neutral" ? "mono" : raw;
    return ACCENT_PRESETS.includes(normalized) ? normalized : ACCENT_DEFAULT;
}

export function loadStoredAccent(storage) {
    try {
        const raw = storage && typeof storage.getItem === "function"
            ? storage.getItem("aae_prefs")
            : null;
        if (!raw) {
            return ACCENT_DEFAULT;
        }
        const parsed = JSON.parse(raw);
        return normalizeAccent(parsed && parsed.accent);
    } catch {
        return ACCENT_DEFAULT;
    }
}

export function shouldShowChangelog(storedVersion, currentVersion = APP_CHANGELOG_VERSION) {
    return storedVersion !== currentVersion;
}

// Resolve the backend base URL: a non-empty stored override wins (trailing
// slashes stripped), otherwise the built-in default for this host.
export function resolveApiBaseUrl(stored, fallback) {
    const value = typeof stored === "string" ? stored.trim() : "";
    if (!value) {
        return fallback;
    }
    return value.replace(/\/+$/, "") || fallback;
}

// Camera presets as azimuth/elevation in degrees. Azimuth 0 is the front
// direction the preview already uses (camera on the -Z side looking toward
// +Z); positive azimuth rotates toward the avatar's left side. The 3/4
// reset view matches the Blender-style front-right-above framing.
export const CAMERA_PRESETS = {
    threequarter: { azimuth: 38, elevation: 20 },
    front: { azimuth: 0, elevation: 0 },
    side: { azimuth: 90, elevation: 0 },
    back: { azimuth: 180, elevation: 0 },
    reset: { azimuth: 38, elevation: 20 }
};

// Cartesian camera position for a preset around `target` at `distance`.
export function cameraPositionForPreset(presetName, target, distance) {
    const preset = CAMERA_PRESETS[presetName] || CAMERA_PRESETS.threequarter;
    const azimuth = (preset.azimuth * Math.PI) / 180;
    const elevation = (preset.elevation * Math.PI) / 180;
    const horizontal = distance * Math.cos(elevation);
    return [
        target[0] + horizontal * Math.sin(azimuth),
        target[1] + distance * Math.sin(elevation),
        target[2] - horizontal * Math.cos(azimuth)
    ];
}

// Branch glyph for a model-tree row: depth 0 rows are roots, deeper rows
// get a connector so the hierarchy reads as a tree.
export function treeBranchPrefix(depth, isLast = false) {
    if (!depth || depth < 1) {
        return "";
    }
    return isLast ? "└─" : "├─";
}

// Whitelisted cross-device preference keys (must match backend validation).
// Local-only settings such as the Custom API base URL are never included.
export const REMOTE_PREF_KEYS = Object.freeze([
    "theme",
    "accent",
    "format",
    "subdivision",
    "rigVersion",
    "bendAllByDefault",
    "autoRigDefault",
    "exportName"
]);

// Convert local aae_prefs into the backend PUT /api/account/prefs payload.
// Local key `autoRigByDefault` maps to backend `autoRigDefault`; boolean-ish
// strings become real booleans; unknown/local-only keys are dropped.
export function toRemotePrefsPayload(prefs = {}) {
    const source = prefs && typeof prefs === "object" ? prefs : {};
    const payload = {};
    if (source.theme !== undefined) payload.theme = normalizeTheme(source.theme);
    if (source.accent !== undefined) payload.accent = normalizeAccent(source.accent);
    if (["glb", "obj", "gltf", "fbx"].includes(source.format)) payload.format = source.format;
    if (["0", "1", "2", "3", "4"].includes(String(source.subdivision))) {
        payload.subdivision = String(source.subdivision);
    }
    if (source.rigVersion === "classic" || source.rigVersion === "standard") {
        payload.rigVersion = source.rigVersion;
    }
    if (source.bendAllByDefault !== undefined) {
        payload.bendAllByDefault = source.bendAllByDefault === true || source.bendAllByDefault === "true";
    }
    if (source.autoRigByDefault !== undefined) {
        payload.autoRigDefault = source.autoRigByDefault === true || source.autoRigByDefault === "true";
    }
    if (typeof source.exportName === "string" && source.exportName.length <= 128) {
        payload.exportName = source.exportName;
    }
    return payload;
}

// Merge a whitelisted account prefs payload (GET /api/account/prefs) into
// local aae_prefs. Returns { prefs, touched } so callers can skip UI work when
// the account has no valid values. Unknown/local-only remote keys are ignored.
export function mergeRemotePrefs(localPrefs = {}, remotePrefs = {}) {
    const base = localPrefs && typeof localPrefs === "object" ? { ...localPrefs } : {};
    const remote = remotePrefs && typeof remotePrefs === "object" ? remotePrefs : {};
    let touched = false;

    if (typeof remote.theme === "string") {
        base.theme = normalizeTheme(remote.theme);
        touched = true;
    }
    if (typeof remote.accent === "string") {
        base.accent = normalizeAccent(remote.accent);
        touched = true;
    }
    if (["glb", "obj", "gltf", "fbx"].includes(remote.format)) {
        base.format = remote.format;
        touched = true;
    }
    if (["0", "1", "2", "3", "4"].includes(String(remote.subdivision))) {
        base.subdivision = String(remote.subdivision);
        touched = true;
    }
    if (remote.rigVersion === "classic" || remote.rigVersion === "standard") {
        base.rigVersion = remote.rigVersion;
        touched = true;
    }
    if (remote.bendAllByDefault !== undefined) {
        base.bendAllByDefault = String(
            remote.bendAllByDefault === true || remote.bendAllByDefault === "true"
        );
        touched = true;
    }
    if (remote.autoRigDefault !== undefined) {
        base.autoRigByDefault = String(
            remote.autoRigDefault === true || remote.autoRigDefault === "true"
        );
        touched = true;
    }
    if (typeof remote.exportName === "string" && remote.exportName.length <= 128) {
        base.exportName = remote.exportName;
        touched = true;
    }

    return { prefs: base, touched };
}

// Parse the account panel SPA route (/u/:username). Returns the decoded
// username or null for any other path. Kept pure for unit tests.
export function parseAccountPath(pathname) {
    const raw = typeof pathname === "string" ? pathname : "";
    const match = /^\/u\/([^/]+)\/?$/.exec(raw);
    if (!match) {
        return null;
    }
    try {
        return decodeURIComponent(match[1]);
    } catch {
        return null;
    }
}

// True when the signed-in user is viewing their own account panel.
export function isOwnProfile(currentUser, profile) {
    if (!currentUser || !profile) {
        return false;
    }
    const current = typeof currentUser.username === "string"
        ? currentUser.username.trim().toLowerCase()
        : "";
    const viewed = typeof profile.username === "string"
        ? profile.username.trim().toLowerCase()
        : "";
    return Boolean(current && viewed && current === viewed);
}

// ---- User Lookup helpers ----

export function formatAccountAge(created, now = new Date()) {
    if (!created) {
        return "";
    }

    const createdDate = created instanceof Date ? created : new Date(created);
    const nowDate = now instanceof Date ? now : new Date(now);

    if (Number.isNaN(createdDate.getTime()) || Number.isNaN(nowDate.getTime())) {
        return "";
    }

    if (nowDate.getTime() < createdDate.getTime()) {
        return "0d";
    }

    let years = nowDate.getUTCFullYear() - createdDate.getUTCFullYear();
    let months = nowDate.getUTCMonth() - createdDate.getUTCMonth();

    if (nowDate.getUTCDate() < createdDate.getUTCDate()) {
        months -= 1;
    }

    if (months < 0) {
        years -= 1;
        months += 12;
    }

    if (years < 0) {
        return "0d";
    }

    if (years > 0) {
        return months > 0 ? `${years}y ${months}m` : `${years}y`;
    }

    if (months > 0) {
        return `${months}m`;
    }

    const days = Math.max(0, Math.floor((nowDate.getTime() - createdDate.getTime()) / 86_400_000));
    return `${days}d`;
}

export function formatJoinedDate(created, lang = "en") {
    if (!created) {
        return "—";
    }

    const date = created instanceof Date ? created : new Date(created);
    if (Number.isNaN(date.getTime())) {
        return "—";
    }

    const locale = String(lang).toLowerCase().startsWith("id") ? "id-ID" : "en-US";

    try {
        return new Intl.DateTimeFormat(locale, {
            year: "numeric",
            month: "short",
            day: "numeric",
            timeZone: "UTC"
        }).format(date);
    } catch {
        return date.toISOString().slice(0, 10);
    }
}

export function formatProfileCount(value, lang = "en") {
    if (value === null || value === undefined || value === "") {
        return "—";
    }

    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
        return "—";
    }

    const locale = String(lang).toLowerCase().startsWith("id") ? "id-ID" : "en-US";

    try {
        return numeric.toLocaleString(locale);
    } catch {
        return String(numeric);
    }
}

export function filterGroups(groups, query) {
    if (!Array.isArray(groups)) {
        return [];
    }

    const term = typeof query === "string" ? query.trim().toLowerCase() : "";
    if (!term) {
        return groups.slice();
    }

    return groups.filter((entry) => {
        if (!entry || typeof entry !== "object") {
            return false;
        }

        const name = typeof entry.name === "string" ? entry.name.toLowerCase() : "";
        const roleName = entry.role && typeof entry.role.name === "string"
            ? entry.role.name.toLowerCase()
            : "";

        return name.includes(term) || roleName.includes(term);
    });
}

export function isPartialFailure(profile, section) {
    return Boolean(
        profile &&
        Array.isArray(profile.partialFailures) &&
        profile.partialFailures.includes(section)
    );
}

const ASSET_ID_RE = /^[1-9]\d{0,19}$/;

export function isValidAssetId(value) {
    if (typeof value === "number") {
        return Number.isSafeInteger(value) && value > 0 && ASSET_ID_RE.test(String(value));
    }
    return typeof value === "string" && ASSET_ID_RE.test(value);
}

export function catalogItemUrl(id) {
    if (!isValidAssetId(id)) {
        return null;
    }
    return `https://www.roblox.com/catalog/${String(id)}`;
}

export function formatAssetType(value) {
    let raw = "";
    if (typeof value === "string") {
        raw = value;
    } else if (value && typeof value === "object" && typeof value.name === "string") {
        raw = value.name;
    }

    if (!raw) {
        return "";
    }

    return raw
        .replace(/[_-]+/g, " ")
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .replace(/\s+/g, " ")
        .trim();
}

export function filterEquipped(items, query) {
    if (!Array.isArray(items)) {
        return [];
    }

    const term = typeof query === "string" ? query.trim().toLowerCase() : "";
    if (!term) {
        return items.slice();
    }

    return items.filter((item) => {
        if (!item || typeof item !== "object") {
            return false;
        }

        const name = typeof item.name === "string" ? item.name.toLowerCase() : "";
        const formattedType = formatAssetType(item.assetType).toLowerCase();
        const rawType = typeof item.assetType === "string"
            ? item.assetType.toLowerCase()
            : item.assetType && typeof item.assetType === "object" && typeof item.assetType.name === "string"
                ? item.assetType.name.toLowerCase()
                : "";

        return name.includes(term) || formattedType.includes(term) || rawType.includes(term);
    });
}

export function escapeHTML(value) {
    return String(value).replace(
        /[&<>"']/g,
        character => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#039;"
        })[character]
    );
}

export function disposeMaterial(material) {
    if (!material) {
        return;
    }
    for (const value of Object.values(material)) {
        if (value && value.isTexture && typeof value.dispose === "function") {
            value.dispose();
        }
    }
    if (typeof material.dispose === "function") {
        material.dispose();
    }
}

// Dispose every material/texture owned by an MTLLoader MaterialCreator.
export function disposeMaterialCreator(creator) {
    if (!creator) {
        return;
    }
    const materials = creator.materials || creator;
    if (materials && typeof materials === "object") {
        for (const material of Object.values(materials)) {
            disposeMaterial(material);
        }
    }
}

// Release geometries, materials, and textures owned by a loaded model.
export function disposeObject(root) {
    if (!root || typeof root.traverse !== "function") {
        return;
    }
    root.traverse((child) => {
        if (!child.isMesh) {
            return;
        }
        if (child.geometry && typeof child.geometry.dispose === "function") {
            child.geometry.dispose();
        }
        const materials = Array.isArray(child.material)
            ? child.material
            : [child.material];
        for (const material of materials) {
            disposeMaterial(material);
        }
    });
}

export function explorerNode(name, meta, cls, depth, warning = null, targetName = null, isLast = false) {
    const d = depth || 0;
    const pad = 10 + d * 16; /* indent room for the CSS guide lines */
    const metaHtml = meta !== null && meta !== undefined
        ? `<span class="node-meta">${escapeHTML(meta)}</span>`
        : "";
    const warningHtml = warning
        ? `<span class="node-warning" title="${escapeHTML(warning)}">⚠</span>`
        : "";
    const badgeHtml = targetName
        ? `<span class="node-badge">${escapeHTML(cls)}</span>`
        : "";
    const eyeHtml = targetName
        ? `<button type="button" class="node-eye" data-eye-target="${escapeHTML(targetName)}" title="👁" aria-label="Toggle visibility">👁</button>`
        : "";
    const targetAttr = targetName
        ? ` data-preview-target="${escapeHTML(targetName)}" tabindex="0"`
        : "";
    const lastAttr = isLast ? ` data-last="true"` : "";
    return `<div class="explorer-node" data-depth="${d}"${lastAttr} style="padding-left:${pad}px" title="${escapeHTML(name)}"${targetAttr}>`
        + `<span class="node-icon ${cls}"></span>`
        + `<span class="node-name">${escapeHTML(name)}</span>`
        + badgeHtml
        + warningHtml
        + metaHtml
        + eyeHtml
        + `</div>`;
}

// ---- API keys and Admin display helpers ----

export function formatBytesCompact(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) {
        return "—";
    }
    if (value < 1024) {
        return `${value} B`;
    }
    const units = ["KB", "MB", "GB", "TB"];
    let size = value / 1024;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
        size /= 1024;
        index += 1;
    }
    return `${size.toFixed(size >= 100 ? 0 : 1)} ${units[index]}`;
}

export function formatUptimeCompact(totalSeconds) {
    const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    const parts = [];
    if (days) parts.push(`${days}d`);
    if (hours || days) parts.push(`${hours}h`);
    if (minutes || hours || days) parts.push(`${minutes}m`);
    parts.push(`${secs}s`);
    return parts.join(" ");
}

export function apiKeyDisplayStatus(key, now = Date.now()) {
    if (key && key.revokedAt) {
        return "revoked";
    }
    if (key && key.expiresAt && new Date(key.expiresAt).getTime() <= now) {
        return "expired";
    }
    return "active";
}

export function formatAuditMetadata(metadata) {
    if (metadata === null || metadata === undefined || metadata === "") {
        return "—";
    }
    if (typeof metadata === "string") {
        return metadata;
    }
    if (typeof metadata === "object" && !Array.isArray(metadata)) {
        const entries = Object.entries(metadata);
        if (!entries.length) {
            return "—";
        }
        return entries
            .map(([key, value]) => {
                const rendered = value === null || value === undefined
                    ? "null"
                    : typeof value === "object"
                        ? JSON.stringify(value)
                        : String(value);
                return `${key}=${rendered}`;
            })
            .join(", ");
    }
    try {
        return JSON.stringify(metadata);
    } catch {
        return String(metadata);
    }
}

// ---- WebAuthn / base64url helpers ----

export function base64urlToBytes(value) {
    const input = String(value || "").trim();
    if (!input) {
        return new Uint8Array(0);
    }
    const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    if (typeof atob === "function") {
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }
    return new Uint8Array(Buffer.from(padded, "base64"));
}

export function bytesToBase64url(value) {
    if (value === null || value === undefined) {
        return "";
    }
    let bytes;
    if (value instanceof Uint8Array) {
        bytes = value;
    } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
    } else if (typeof value === "string") {
        bytes = new TextEncoder().encode(value);
    } else {
        bytes = new Uint8Array(value);
    }
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) {
        binary += String.fromCharCode(bytes[i]);
    }
    const base64 = typeof btoa === "function"
        ? btoa(binary)
        : Buffer.from(bytes).toString("base64");
    return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export const fromBase64url = base64urlToBytes;
export const toBase64url = bytesToBase64url;

export function normalizeWebAuthnCreationOptions(options) {
    if (!options || typeof options !== "object") {
        return options;
    }
    return {
        ...options,
        challenge: base64urlToBytes(options.challenge),
        user: options.user
            ? { ...options.user, id: base64urlToBytes(options.user.id) }
            : options.user,
        excludeCredentials: Array.isArray(options.excludeCredentials)
            ? options.excludeCredentials.map((entry) => ({
                ...entry,
                id: base64urlToBytes(entry.id)
            }))
            : options.excludeCredentials
    };
}

export function normalizeWebAuthnRequestOptions(options) {
    if (!options || typeof options !== "object") {
        return options;
    }
    return {
        ...options,
        challenge: base64urlToBytes(options.challenge),
        allowCredentials: Array.isArray(options.allowCredentials)
            ? options.allowCredentials.map((entry) => ({
                ...entry,
                id: base64urlToBytes(entry.id)
            }))
            : options.allowCredentials
    };
}

function clientExtensionResults(credential) {
    if (!credential) {
        return {};
    }
    if (typeof credential.getClientExtensionResults === "function") {
        try {
            return credential.getClientExtensionResults() || {};
        } catch {
            return {};
        }
    }
    return credential.clientExtensionResults || {};
}

export function serializeRegistrationCredential(credential) {
    if (!credential) {
        return null;
    }
    const response = credential.response || {};
    const transports = typeof response.getTransports === "function"
        ? response.getTransports()
        : Array.isArray(response.transports)
            ? response.transports
            : undefined;
    return {
        id: credential.id,
        rawId: bytesToBase64url(credential.rawId),
        type: credential.type || "public-key",
        ...(credential.authenticatorAttachment
            ? { authenticatorAttachment: credential.authenticatorAttachment }
            : {}),
        clientExtensionResults: clientExtensionResults(credential),
        response: {
            clientDataJSON: bytesToBase64url(response.clientDataJSON),
            attestationObject: bytesToBase64url(response.attestationObject),
            ...(transports ? { transports } : {})
        }
    };
}

export function serializeAuthenticationCredential(credential) {
    if (!credential) {
        return null;
    }
    const response = credential.response || {};
    return {
        id: credential.id,
        rawId: bytesToBase64url(credential.rawId),
        type: credential.type || "public-key",
        ...(credential.authenticatorAttachment
            ? { authenticatorAttachment: credential.authenticatorAttachment }
            : {}),
        clientExtensionResults: clientExtensionResults(credential),
        response: {
            clientDataJSON: bytesToBase64url(response.clientDataJSON),
            authenticatorData: bytesToBase64url(response.authenticatorData),
            signature: bytesToBase64url(response.signature),
            ...(response.userHandle
                ? { userHandle: bytesToBase64url(response.userHandle) }
                : {})
        }
    };
}

// ---- Published Assets / Community helpers ----

export function isAllowedAssetThumbnailUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) {
        return false;
    }
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        return false;
    }
    if (url.protocol !== "https:" || url.username || url.password) {
        return false;
    }
    if (url.port && url.port !== "443") {
        return false;
    }
    const hostname = url.hostname.toLowerCase();
    return hostname === "rbxcdn.com" || hostname.endsWith(".rbxcdn.com");
}

export function parseTagInput(value) {
    const raw = typeof value === "string" ? value : "";
    const tags = [];
    const seen = new Set();
    for (const part of raw.split(",")) {
        const tag = part.trim().toLowerCase();
        if (!tag || seen.has(tag)) {
            continue;
        }
        seen.add(tag);
        tags.push(tag);
    }
    return tags;
}

export function presetFromPrefs(prefs = {}) {
    const source = prefs && typeof prefs === "object" ? prefs : {};
    const format = ["glb", "obj", "gltf", "fbx"].includes(source.format)
        ? source.format
        : "glb";
    const subdivision = ["0", "1", "2", "3", "4"].includes(String(source.subdivision))
        ? String(source.subdivision)
        : "0";
    const rigVersion = source.rigVersion === "standard" ? "standard" : "classic";
    return {
        format,
        subdivision,
        rigVersion,
        bendAll: source.bendAllByDefault === true || source.bendAllByDefault === "true",
        autoRig: source.autoRigByDefault === true || source.autoRigByDefault === "true"
    };
}

export function buildCommunityQuery(params = {}) {
    const source = params && typeof params === "object" ? params : {};
    const query = new URLSearchParams();
    const q = typeof source.q === "string" ? source.q.trim() : "";
    const tag = typeof source.tag === "string" ? source.tag.trim().toLowerCase() : "";
    const rig = typeof source.rig === "string" ? source.rig.trim().toLowerCase() : "";
    const sort = source.sort === "popular" ? "popular" : "newest";
    if (q) query.set("q", q);
    if (tag) query.set("tag", tag);
    if (rig) query.set("rig", rig);
    query.set("sort", sort);
    const page = Number.parseInt(String(source.page ?? ""), 10);
    const limit = Number.parseInt(String(source.limit ?? ""), 10);
    query.set("page", String(Number.isFinite(page) && page >= 1 ? page : 1));
    if (Number.isFinite(limit) && limit >= 1) {
        query.set("limit", String(Math.min(50, limit)));
    }
    return query.toString();
}

// ---- v1.4.0-beta.6: media URLs, upload pre-checks, status labels ----

export function isAllowedMediaPath(pathName) {
    if (typeof pathName !== "string" || !pathName) {
        return false;
    }
    if (
        pathName.includes("..") ||
        pathName.includes("\\") ||
        pathName.includes("\0") ||
        pathName.startsWith("//")
    ) {
        return false;
    }
    return /^\/api\/media\/(avatars|models)\/[A-Za-z0-9._~\/-]+$/.test(pathName);
}

export function resolveMediaUrl(pathName, backendUrl = "") {
    if (!isAllowedMediaPath(pathName)) {
        return null;
    }
    const base = typeof backendUrl === "string" ? backendUrl.replace(/\/+$/, "") : "";
    return `${base}${pathName}`;
}

export function resolveAssetImageUrl(asset, backendUrl = "") {
    if (!asset || typeof asset !== "object") {
        return null;
    }
    if (isAllowedAssetThumbnailUrl(asset.thumbnailUrl)) {
        return asset.thumbnailUrl;
    }
    if (isAllowedMediaPath(asset.thumbnailMediaUrl)) {
        return resolveMediaUrl(asset.thumbnailMediaUrl, backendUrl);
    }
    return null;
}

export function validateAvatarUploadFile(file, maxBytes = 2 * 1024 * 1024) {
    if (!file) {
        return "avatarFileRequired";
    }
    const name = String(file.name || "").toLowerCase();
    if (!/\.(png|jpe?g|webp)$/.test(name)) {
        return "avatarFileType";
    }
    const type = String(file.type || "").toLowerCase();
    if (type && !["image/png", "image/jpeg", "image/jpg", "image/webp"].includes(type)) {
        return "avatarFileType";
    }
    if (Number(file.size) > maxBytes) {
        return "avatarFileTooLarge";
    }
    return null;
}

export function validateModelUploadFile(file, maxBytes = 15 * 1024 * 1024) {
    if (!file) {
        return "modelFileRequired";
    }
    const name = String(file.name || "").toLowerCase();
    if (!/\.(zip|glb)$/.test(name)) {
        return "modelFileType";
    }
    if (Number(file.size) > maxBytes) {
        return "modelFileTooLarge";
    }
    return null;
}

export function assetStatusKey(asset) {
    if (!asset || typeof asset !== "object") {
        return "accountAssetStatusApproved";
    }
    if (asset.moderationStatus === "hidden") {
        return "accountAssetStatusHidden";
    }
    if (asset.reviewStatus === "rejected") {
        return "accountAssetStatusRejected";
    }
    if (
        asset.reviewStatus === "pending_review" ||
        asset.reviewStatus === "validating" ||
        asset.reviewStatus === "validation_failed"
    ) {
        return "accountAssetStatusPending";
    }
    if (asset.visibility === "unlisted") {
        return "accountAssetStatusUnlisted";
    }
    return "accountAssetStatusApproved";
}

export function assetFormatLabel(asset) {
    if (!asset || typeof asset !== "object") {
        return "Preset";
    }
    if (asset.sourceType !== "uploaded_model") {
        return "Preset";
    }
    const format = String(asset.sourceFormat || "").toLowerCase();
    if (format === "glb") {
        return "GLB";
    }
    if (format === "obj") {
        return "OBJ";
    }
    return "Model";
}

export function validateConverterUploadFile(file, maxBytes = 20 * 1024 * 1024) {
    if (!file) {
        return "converterFileRequired";
    }
    const name = String(file.name || "").toLowerCase();
    if (!/\.(rbxl|rbxlx|rbxm|rbxmx)$/.test(name)) {
        return "converterFileType";
    }
    if (Number(file.size) > maxBytes) {
        return "converterFileTooLarge";
    }
    return null;
}

export function parseConverterKeywords(value) {
    if (Array.isArray(value)) {
        return value.map((entry) => String(entry || "").trim().toLowerCase()).filter(Boolean).slice(0, 64);
    }
    if (typeof value !== "string") {
        return [];
    }
    return value.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean).slice(0, 64);
}

const CONVERTER_ERROR_KEY_MAP = Object.freeze({
    converter_file_missing: "converterErrorFileMissing",
    converter_invalid_type: "converterErrorInvalidType",
    converter_empty_file: "converterErrorEmptyFile",
    converter_too_large: "converterErrorTooLarge",
    converter_invalid_magic: "converterErrorInvalidMagic",
    converter_extension_mismatch: "converterErrorExtensionMismatch",
    converter_xxe_rejected: "converterErrorXxe",
    converter_corrupt_file: "converterErrorCorrupt",
    converter_unsupported_chunk: "converterErrorUnsupportedChunk",
    converter_encrypted_chunk: "converterErrorEncryptedChunk",
    converter_decompression_bomb: "converterErrorBomb",
    converter_too_many_instances: "converterErrorTooManyInstances",
    converter_too_many_triangles: "converterErrorTooManyTriangles",
    converter_timeout: "converterErrorTimeout",
    converter_job_not_found: "converterErrorExpired",
    converter_job_expired: "converterErrorExpired",
    converter_invalid_job_id: "converterErrorExpired",
    converter_rate_limited: "converterErrorRateLimited",
    converter_invalid_request: "converterErrorGeneric",
    converter_invalid_multipart: "converterErrorGeneric",
    converter_invalid_filters: "converterErrorGeneric",
    converter_invalid_options: "converterErrorGeneric",
    converter_failed: "converterErrorGeneric"
});

export function converterErrorKey(code) {
    return CONVERTER_ERROR_KEY_MAP[String(code || "")] || null;
}
