// Client-side OBJ export naming helpers for the AAE frontend.

export const DEFAULT_OBJ_ASSET_FILES = ["avatar.obj", "avatar.mtl"];

// Locked export filename extensions that are always appended and stripped if
// the user types them into the custom filename template.
export const LOCKED_EXTENSIONS = [".obj", ".glb", ".gltf", ".fbx", ".zip"];

// Resolve the OBJ/MTL asset file list: prefer the backend-reported list, else
// fall back to the default avatar.obj + avatar.mtl pair.
export function resolveAssetFiles(currentAssetFiles) {
    if (Array.isArray(currentAssetFiles) && currentAssetFiles.length) {
        return currentAssetFiles.map((file) => String(file).split("/").pop());
    }

    return [...DEFAULT_OBJ_ASSET_FILES];
}

// Sanitize a display name / Roblox username for use in export file names.
export function sanitizeExportName(value, fallback = "Avarixen") {
    const safe = String(value || fallback)
        .replace(/[\\/:*?"<>|]/g, "_")
        .trim()
        .replace(/[. ]+$/g, "") || fallback;

    return safe;
}

// OBJ/MTL file name pair for a sanitized export name (lowercase base name).
export function objMtlFileNames(safeName) {
    const baseName = String(safeName).toLowerCase();

    return { obj: `${baseName}.obj`, mtl: `${baseName}.mtl` };
}

// Full in-archive path for an asset file.
export function zipEntryName(safeName, fileName) {
    return `${safeName}/${fileName}`;
}

// Supported filename template tokens:
//   {display}      — avatar display name
//   {username}     — Roblox username
//   {userId}       — Roblox numeric user ID
//   {date}         — current date as YYYY-MM-DD
//   {timestamp}    — Unix seconds (UTC)
//   {is-rigged}    — "rigged" or "unrigged"
export const DEFAULT_FILENAME_TEMPLATE = "{username}_{userId}";
export const FILENAME_TOKENS = ["{display}", "{username}", "{userId}", "{date}", "{timestamp}", "{is-rigged}"];

// Migrate templates saved before the token was renamed from {user-id}.
export function normalizeFilenameTemplate(template) {
    return String(template || "").replace(/\{user-id\}/g, "{userId}");
}

// Unsafe filename characters stripped from resolved token values.
const UNSAFE_NAME_CHARS = /[\\/:*?"<>|]/g;

// Snapshot the identity fields used for export naming before any async work.
// Callers can then clear or replace the current search state without changing
// filenames or targeting the wrong user.
export function snapshotExportIdentity({
    userId = null,
    username = null,
    displayName = null,
    rigType = null
} = {}) {
    return {
        userId: userId || null,
        username: username || null,
        displayName: displayName || null,
        rigType: rigType || null
    };
}

// Resolve the sanitized export stem from a previously captured identity.
// The resolved stem is the complete filename stem: no user ID is appended.
export function resolveExportFileStem(identity, customExportName = "") {
    const snapshot = identity || {};
    const display = snapshot.displayName || "";
    const username = snapshot.username || "";
    const userId = snapshot.userId || "";
    const template = String(customExportName || "").trim() || DEFAULT_FILENAME_TEMPLATE;
    const fileStem = expandFilenameTemplate(template, {
        display,
        username,
        userId,
        isRigged: Boolean(snapshot.rigType)
    });
    return sanitizeExportName(fileStem, "Avarixen");
}

// Resolve the final download filename from a previously captured identity.
// Custom templates resolve to the complete stem; an empty template uses the
// default {username}_{userId} template. No extra _userId suffix is appended.
export function resolveExportDownloadName(identity, { customExportName = "", extension = "zip" } = {}) {
    const safeName = resolveExportFileStem(identity || {}, customExportName);
    return `${safeName}.${extension}`;
}

// Expand a client-side filename template into a safe filename stem (no
// extension). Unsafe characters are stripped, trailing extensions are removed,
// legacy {user-id} tokens are migrated to {userId}, and an empty template
// falls back to {username}_{userId}.
export function expandFilenameTemplate(template, {
    display = "",
    username = "",
    userId = "",
    date = null,
    timestamp = null,
    isRigged = false
} = {}) {
    const stem = normalizeFilenameTemplate(template).trim() || DEFAULT_FILENAME_TEMPLATE;

    const now = date || new Date();
    const yyyy = String(now.getFullYear()).padStart(4, "0");
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const dateStr = `${yyyy}-${mm}-${dd}`;
    const ts = timestamp !== null && timestamp !== undefined ? Number(timestamp) : Math.floor(now.getTime() / 1000);
    const riggedStr = isRigged ? "rigged" : "unrigged";

    const resolved = stem
        .replace(/\{display\}/g, sanitizeExportName(display || ""))
        .replace(/\{username\}/g, sanitizeExportName(username || ""))
        .replace(/\{userId\}/g, String(userId || ""))
        .replace(/\{date\}/g, dateStr)
        .replace(/\{timestamp\}/g, String(ts))
        .replace(/\{is-rigged\}/g, riggedStr)
        .replace(UNSAFE_NAME_CHARS, "_")
        .replace(/[. ]+$/g, "");

    // Strip any trailing locked extension so it is never duplicated.
    let clean = resolved;
    for (const ext of LOCKED_EXTENSIONS) {
        if (clean.toLowerCase().endsWith(ext)) {
            clean = clean.slice(0, -ext.length);
            break;
        }
    }

    return clean || "avatar";
}
