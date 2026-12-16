// Pure UI helpers for the redesigned frontend shell: changelog notice
// gating, developer-mode resolution, custom API base URL, camera presets,
// and model-tree branch prefixes. Kept side-effect free (storage/location
// are passed in) so they can be unit tested with the Node test runner.

// Bump when the changelog modal content changes materially; returning
// visitors whose stored version differs get the notice once more.
export const APP_CHANGELOG_VERSION = "frontend-redesign-1";

export function shouldShowChangelog(storedVersion, currentVersion = APP_CHANGELOG_VERSION) {
    return storedVersion !== currentVersion;
}

const DEV_MODE_KEY = "aae_dev_mode";

// Developer Mode is on when ?dev=1 is present (overrides storage for the
// session), off when ?dev=0 is present, otherwise follows the stored
// preference ("1" = on, anything else = off).
export function resolveDevMode({ search = "", stored = null } = {}) {
    const params = new URLSearchParams(
        typeof search === "string" && search.startsWith("?")
            ? search.slice(1)
            : search
    );
    if (params.has("dev")) {
        return params.get("dev") === "1";
    }
    return stored === "1";
}

export function serializeDevMode(enabled) {
    return enabled ? "1" : "0";
}

export { DEV_MODE_KEY };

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
