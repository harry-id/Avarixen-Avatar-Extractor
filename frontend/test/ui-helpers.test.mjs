import { test } from "node:test";
import assert from "node:assert/strict";

import {
    APP_CHANGELOG_VERSION,
    ACCENT_DEFAULT,
    ACCENT_PRESETS,
    normalizeAccent,
    loadStoredAccent,
    THEME_DEFAULT,
    THEME_PRESETS,
    normalizeTheme,
    loadStoredTheme,
    shouldShowChangelog,
    resolveApiBaseUrl,
    parseAccountPath,
    isOwnProfile,
    REMOTE_PREF_KEYS,
    toRemotePrefsPayload,
    mergeRemotePrefs,
    cameraPositionForPreset,
    treeBranchPrefix,
    escapeHTML,
    explorerNode,
    disposeMaterial,
    disposeMaterialCreator,
    disposeObject
} from "../ui-helpers.mjs";

test("changelog notice shows when stored version differs", () => {
    assert.equal(shouldShowChangelog(null), true);
    assert.equal(shouldShowChangelog("older-version"), true);
    assert.equal(shouldShowChangelog(APP_CHANGELOG_VERSION), false);
    assert.equal(shouldShowChangelog("v1", "v1"), false);
    assert.equal(shouldShowChangelog("v1", "v2"), true);
});

test("api base url override trims and strips trailing slashes", () => {
    assert.equal(resolveApiBaseUrl("https://api.example.com/", "https://fallback"), "https://api.example.com");
    assert.equal(resolveApiBaseUrl("  https://x.test//  ", "https://fallback"), "https://x.test");
    assert.equal(resolveApiBaseUrl("", "https://fallback"), "https://fallback");
    assert.equal(resolveApiBaseUrl(null, "https://fallback"), "https://fallback");
    assert.equal(resolveApiBaseUrl("///", "https://fallback"), "https://fallback");
});

test("default camera preset is the 38/20 three-quarter view", () => {
    const [x, y, z] = cameraPositionForPreset("threequarter", [0, 0, 0], 10);
    const azimuth = Math.atan2(x, -z);
    const elevation = Math.asin(y / 10);
    assert.ok(Math.abs((azimuth * 180) / Math.PI - 38) < 1e-9);
    assert.ok(Math.abs((elevation * 180) / Math.PI - 20) < 1e-9);

    // Reset mirrors the default framing.
    assert.deepEqual(
        cameraPositionForPreset("reset", [0, 0, 0], 10),
        cameraPositionForPreset("threequarter", [0, 0, 0], 10)
    );
    // Unknown presets fall back to the default view.
    assert.deepEqual(
        cameraPositionForPreset("nope", [0, 0, 0], 10),
        cameraPositionForPreset("threequarter", [0, 0, 0], 10)
    );
});

test("front/side/back presets sit on the expected axes around the target", () => {
    const target = [1, 2, 3];
    assert.deepEqual(cameraPositionForPreset("front", target, 10), [1, 2, -7]);
    const [sx, sy, sz] = cameraPositionForPreset("side", target, 10);
    assert.ok(Math.abs(sx - 11) < 1e-9 && Math.abs(sy - 2) < 1e-9 && Math.abs(sz - 3) < 1e-9);
    const [bx, by, bz] = cameraPositionForPreset("back", target, 10);
    assert.ok(Math.abs(bx - 1) < 1e-9 && Math.abs(bz - 13) < 1e-9);
    assert.equal(by, 2);
});

test("tree branch prefixes reflect depth and last-sibling state", () => {
    assert.equal(treeBranchPrefix(0), "");
    assert.equal(treeBranchPrefix(1), "├─");
    assert.equal(treeBranchPrefix(1, true), "└─");
    assert.equal(treeBranchPrefix(3, true), "└─");
});

test("explorerNode escapes untrusted meta markup", () => {
    const meta = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    const html = explorerNode("Name", meta, "player", 0);

    assert.equal(html.includes("<img"), false);
    assert.equal(html.includes("<script>"), false);
    assert.equal(html.includes(escapeHTML(meta)), true);
    assert.equal(html.includes('<span class="node-meta">'), true);
});

test("explorerNode keeps plain meta text intact", () => {
    const html = explorerNode("Torso", "12 v", "player", 0);
    assert.equal(html.includes('<span class="node-meta">12 v</span>'), true);
});

test("disposeMaterialCreator disposes every MTL texture and material", () => {
    const disposed = [];
    const texture = { isTexture: true, dispose: () => disposed.push("texture") };
    const material = { map: texture, dispose: () => disposed.push("material") };
    disposeMaterialCreator({ materials: { cloth: material } });
    assert.deepEqual(disposed, ["texture", "material"]);
});

test("disposeMaterial disposes textures and material on a mesh", () => {
    const disposed = [];
    const texture = { isTexture: true, dispose: () => disposed.push("texture") };
    const material = { map: texture, dispose: () => disposed.push("material") };
    const geometry = { dispose: () => disposed.push("geometry") };
    const root = {
        traverse(callback) {
            callback({ isMesh: true, geometry, material });
            callback({ isMesh: false });
        }
    };
    disposeMaterial(material);
    disposeObject(root);
    assert.deepEqual(disposed, [
        "texture", "material",
        "geometry", "texture", "material"
    ]);
});

test("accent presets normalize to curated values and default to blue", () => {
    assert.equal(ACCENT_DEFAULT, "blue");
    assert.deepEqual(ACCENT_PRESETS, ["blue", "violet", "cyan", "emerald", "amber", "rose", "mono"]);
    for (const preset of ACCENT_PRESETS) {
        assert.equal(normalizeAccent(preset), preset);
    }
    assert.equal(normalizeAccent("  VIOLET "), "violet");
    assert.equal(normalizeAccent("neutral"), "mono");
    assert.equal(normalizeAccent("unknown"), "blue");
    assert.equal(normalizeAccent(""), "blue");
    assert.equal(normalizeAccent(null), "blue");
    assert.equal(normalizeAccent(42), "blue");
});

test("loadStoredAccent reads aae_prefs safely and defaults to blue", () => {
    assert.equal(loadStoredAccent({
        getItem(key) {
            assert.equal(key, "aae_prefs");
            return JSON.stringify({ accent: "emerald" });
        }
    }), "emerald");
    assert.equal(loadStoredAccent({
        getItem() { return JSON.stringify({ accent: "bogus" }); }
    }), "blue");
    assert.equal(loadStoredAccent({ getItem() { return null; } }), "blue");
    assert.equal(loadStoredAccent({ getItem() { return "not-json"; } }), "blue");
    assert.equal(loadStoredAccent({
        getItem() { throw new Error("storage blocked"); }
    }), "blue");
    assert.equal(loadStoredAccent(null), "blue");
});

test("theme presets normalize to curated values and default to dark", () => {
    assert.equal(THEME_DEFAULT, "dark");
    assert.deepEqual(THEME_PRESETS, ["dark", "light", "blue"]);
    for (const preset of THEME_PRESETS) {
        assert.equal(normalizeTheme(preset), preset);
    }
    assert.equal(normalizeTheme("  LIGHT "), "light");
    assert.equal(normalizeTheme("midnight"), "dark");
    assert.equal(normalizeTheme(""), "dark");
    assert.equal(normalizeTheme(null), "dark");
    assert.equal(normalizeTheme(42), "dark");
});

test("loadStoredTheme reads aae_prefs first and migrates legacy aae_theme fallback", () => {
    assert.equal(loadStoredTheme({
        getItem(key) {
            assert.equal(key, "aae_prefs");
            return JSON.stringify({ theme: "light" });
        }
    }), "light");

    const seen = [];
    assert.equal(loadStoredTheme({
        getItem(key) {
            seen.push(key);
            if (key === "aae_prefs") return JSON.stringify({ accent: "violet" });
            if (key === "aae_theme") return "blue";
            return null;
        }
    }), "blue");
    assert.deepEqual(seen, ["aae_prefs", "aae_theme"]);

    assert.equal(loadStoredTheme({
        getItem(key) {
            if (key === "aae_prefs") return "not-json";
            if (key === "aae_theme") return "light";
            return null;
        }
    }), "light");

    assert.equal(loadStoredTheme({
        getItem(key) {
            if (key === "aae_prefs") return JSON.stringify({ theme: "bogus" });
            if (key === "aae_theme") return "blue";
            return null;
        }
    }), "blue");

    assert.equal(loadStoredTheme({ getItem() { return null; } }), "dark");
    assert.equal(loadStoredTheme({
        getItem() { throw new Error("storage blocked"); }
    }), "dark");
    assert.equal(loadStoredTheme(null), "dark");
});

test("parseAccountPath extracts decoded usernames from /u/:username routes", () => {
    assert.equal(parseAccountPath("/u/demo"), "demo");
    assert.equal(parseAccountPath("/u/demo/"), "demo");
    assert.equal(parseAccountPath("/u/Demo_User-1"), "Demo_User-1");
    assert.equal(parseAccountPath("/u/demo%20user"), "demo user");
    assert.equal(parseAccountPath("/"), null);
    assert.equal(parseAccountPath("/u/"), null);
    assert.equal(parseAccountPath("/u/demo/extra"), null);
    assert.equal(parseAccountPath(""), null);
    assert.equal(parseAccountPath(null), null);
});

test("isOwnProfile compares signed-in and viewed usernames case-insensitively", () => {
    assert.equal(isOwnProfile({ username: "Demo" }, { username: "demo" }), true);
    assert.equal(isOwnProfile({ username: "demo" }, { username: "other" }), false);
    assert.equal(isOwnProfile(null, { username: "demo" }), false);
    assert.equal(isOwnProfile({ username: "demo" }, null), false);
    assert.equal(isOwnProfile({ username: "" }, { username: "" }), false);
});

test("toRemotePrefsPayload whitelists keys, maps autoRigByDefault, and drops local-only settings", () => {
    const payload = toRemotePrefsPayload({
        theme: "light",
        accent: "violet",
        format: "fbx",
        subdivision: "2",
        rigVersion: "standard",
        bendAllByDefault: "true",
        autoRigByDefault: "false",
        exportName: "{username}_{userId}",
        customApiUrl: "https://evil.example",
        aae_api_base_url: "https://evil.example",
        unknownKey: "drop-me"
    });
    assert.deepEqual(payload, {
        theme: "light",
        accent: "violet",
        format: "fbx",
        subdivision: "2",
        rigVersion: "standard",
        bendAllByDefault: true,
        autoRigDefault: false,
        exportName: "{username}_{userId}"
    });
    assert.deepEqual(Object.keys(payload).sort(), [...REMOTE_PREF_KEYS].sort());
    assert.equal("customApiUrl" in payload, false);
    assert.equal("aae_api_base_url" in payload, false);
});

test("mergeRemotePrefs hydrates whitelisted values and ignores unknown/local-only keys", () => {
    const local = {
        theme: "dark",
        accent: "blue",
        format: "glb",
        subdivision: "0",
        rigVersion: "classic",
        bendAllByDefault: "false",
        autoRigByDefault: "false",
        exportName: "{username}",
        customLocalOnly: "keep"
    };
    const merged = mergeRemotePrefs(local, {
        theme: "blue",
        accent: "amber",
        format: "gltf",
        subdivision: 3,
        rigVersion: "standard",
        bendAllByDefault: true,
        autoRigDefault: true,
        exportName: "synced",
        customApiUrl: "https://evil.example"
    });
    assert.equal(merged.touched, true);
    assert.equal(merged.prefs.theme, "blue");
    assert.equal(merged.prefs.accent, "amber");
    assert.equal(merged.prefs.format, "gltf");
    assert.equal(merged.prefs.subdivision, "3");
    assert.equal(merged.prefs.rigVersion, "standard");
    assert.equal(merged.prefs.bendAllByDefault, "true");
    assert.equal(merged.prefs.autoRigByDefault, "true");
    assert.equal(merged.prefs.exportName, "synced");
    assert.equal(merged.prefs.customLocalOnly, "keep");
    assert.equal("customApiUrl" in merged.prefs, false);

    const untouched = mergeRemotePrefs(local, { customApiUrl: "x", theme: "bogus" });
    assert.equal(untouched.touched, true, "invalid theme normalizes to default via normalizeTheme");
    assert.equal(untouched.prefs.theme, "dark");

    const empty = mergeRemotePrefs(local, { customApiUrl: "x" });
    assert.equal(empty.touched, false);
    assert.deepEqual(empty.prefs, local);
});
