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
    formatAccountAge,
    formatJoinedDate,
    formatProfileCount,
    filterGroups,
    isPartialFailure,
    isValidAssetId,
    catalogItemUrl,
    formatAssetType,
    filterEquipped,
    formatBytesCompact,
    formatUptimeCompact,
    apiKeyDisplayStatus,
    formatAuditMetadata,
    base64urlToBytes,
    bytesToBase64url,
    fromBase64url,
    toBase64url,
    normalizeWebAuthnCreationOptions,
    normalizeWebAuthnRequestOptions,
    serializeRegistrationCredential,
    serializeAuthenticationCredential,
    isAllowedAssetThumbnailUrl,
    isAllowedMediaPath,
    resolveMediaUrl,
    resolveAssetImageUrl,
    validateAvatarUploadFile,
    validateModelUploadFile,
    validateConverterUploadFile,
    parseConverterKeywords,
    converterErrorKey,
    assetStatusKey,
    assetFormatLabel,
    parseTagInput,
    presetFromPrefs,
    buildCommunityQuery,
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

test("account age formatting produces compact years/months/days", () => {
    assert.equal(
        formatAccountAge("2020-01-15T00:00:00.000Z", "2022-05-15T00:00:00.000Z"),
        "2y 4m"
    );
    assert.equal(
        formatAccountAge("2020-01-15T00:00:00.000Z", "2021-01-15T00:00:00.000Z"),
        "1y"
    );
    assert.equal(
        formatAccountAge("2024-01-15T00:00:00.000Z", "2024-04-15T00:00:00.000Z"),
        "3m"
    );
    assert.equal(
        formatAccountAge("2024-01-15T00:00:00.000Z", "2024-01-20T00:00:00.000Z"),
        "5d"
    );
    assert.equal(formatAccountAge("not-a-date"), "");
    assert.equal(formatAccountAge(null), "");
    assert.equal(
        formatAccountAge("2025-01-01T00:00:00.000Z", "2024-01-01T00:00:00.000Z"),
        "0d"
    );
});

test("joined date and counts format safely", () => {
    assert.match(formatJoinedDate("2020-01-15T00:00:00.000Z", "en"), /2020/);
    assert.match(formatJoinedDate("2020-01-15T00:00:00.000Z", "id"), /2020/);
    assert.equal(formatJoinedDate(null), "—");
    assert.equal(formatJoinedDate("bad"), "—");
    assert.equal(formatProfileCount(null), "—");
    assert.equal(formatProfileCount(undefined), "—");
    assert.equal(formatProfileCount("not-a-number"), "—");
    assert.equal(formatProfileCount(0), "0");
    assert.equal(formatProfileCount(1234, "en"), "1,234");
});

test("group filtering matches group and role names case-insensitively", () => {
    const groups = [
        { id: 1, name: "Alpha Builders", role: { name: "Owner", rank: 255 } },
        { id: 2, name: "Beta Testers", role: { name: "Moderator", rank: 100 } },
        { id: 3, name: "Gamma", role: { name: "Member", rank: 1 } }
    ];
    assert.equal(filterGroups(groups, "").length, 3);
    assert.deepEqual(filterGroups(groups, "builders").map((g) => g.id), [1]);
    assert.deepEqual(filterGroups(groups, "MODERATOR").map((g) => g.id), [2]);
    assert.equal(filterGroups(groups, "nope").length, 0);
    assert.deepEqual(filterGroups(null, "x"), []);
});

test("base64url helpers round-trip bytes and avoid URL-unsafe characters", () => {
    assert.equal(bytesToBase64url(base64urlToBytes("aGVsbG8")), "aGVsbG8");
    assert.deepEqual([...base64urlToBytes("aGVsbG8")], [...new TextEncoder().encode("hello")]);
    assert.equal(bytesToBase64url(new Uint8Array([251, 255])), "-_8");
    assert.equal(bytesToBase64url(new Uint8Array([251, 255])).includes("+"), false);
    assert.equal(bytesToBase64url(new Uint8Array([251, 255])).includes("/"), false);
    assert.equal(bytesToBase64url(new Uint8Array([251, 255])).includes("="), false);
    const sample = Uint8Array.from([0, 1, 2, 127, 128, 254, 255]);
    assert.deepEqual([...base64urlToBytes(bytesToBase64url(sample))], [...sample]);
    assert.equal(fromBase64url, base64urlToBytes);
    assert.equal(toBase64url, bytesToBase64url);
    assert.equal(bytesToBase64url(""), "");
    assert.deepEqual([...base64urlToBytes("")], []);
});

test("WebAuthn option normalization and credential serialization use base64url", () => {
    const creation = normalizeWebAuthnCreationOptions({
        challenge: "AQID",
        user: { id: "BAUG", name: "demo", displayName: "Demo" },
        excludeCredentials: [{ id: "BwgJ", transports: ["internal"] }],
        pubKeyCredParams: [{ alg: -7, type: "public-key" }]
    });
    assert.deepEqual([...creation.challenge], [1, 2, 3]);
    assert.deepEqual([...creation.user.id], [4, 5, 6]);
    assert.deepEqual([...creation.excludeCredentials[0].id], [7, 8, 9]);
    assert.deepEqual(creation.excludeCredentials[0].transports, ["internal"]);

    const request = normalizeWebAuthnRequestOptions({
        challenge: "AQID",
        allowCredentials: [{ id: "BwgJ" }]
    });
    assert.deepEqual([...request.challenge], [1, 2, 3]);
    assert.deepEqual([...request.allowCredentials[0].id], [7, 8, 9]);

    const registration = serializeRegistrationCredential({
        id: "cred-1",
        rawId: Uint8Array.from([1, 2, 3]).buffer,
        type: "public-key",
        authenticatorAttachment: "platform",
        getClientExtensionResults: () => ({ credProps: { rk: true } }),
        response: {
            clientDataJSON: Uint8Array.from([4, 5]),
            attestationObject: Uint8Array.from([6, 7]),
            getTransports: () => ["internal"]
        }
    });
    assert.equal(registration.id, "cred-1");
    assert.equal(registration.rawId, "AQID");
    assert.equal(registration.authenticatorAttachment, "platform");
    assert.equal(registration.response.clientDataJSON, "BAU");
    assert.equal(registration.response.attestationObject, "Bgc");
    assert.deepEqual(registration.response.transports, ["internal"]);
    assert.deepEqual(registration.clientExtensionResults, { credProps: { rk: true } });

    const assertion = serializeAuthenticationCredential({
        id: "cred-1",
        rawId: Uint8Array.from([1, 2, 3]),
        type: "public-key",
        getClientExtensionResults: () => ({}),
        response: {
            clientDataJSON: Uint8Array.from([8]),
            authenticatorData: Uint8Array.from([9, 10]),
            signature: Uint8Array.from([11, 12]),
            userHandle: Uint8Array.from([13])
        }
    });
    assert.equal(assertion.response.clientDataJSON, "CA");
    assert.equal(assertion.response.authenticatorData, "CQo");
    assert.equal(assertion.response.signature, "Cww");
    assert.equal(assertion.response.userHandle, "DQ");
});

test("published asset helpers validate thumbnails, parse tags, and build queries", () => {
    assert.equal(isAllowedAssetThumbnailUrl("https://tr.rbxcdn.com/180x180/a.png"), true);
    assert.equal(isAllowedAssetThumbnailUrl("https://rbxcdn.com/a.png"), true);
    assert.equal(isAllowedAssetThumbnailUrl("http://tr.rbxcdn.com/a.png"), false);
    assert.equal(isAllowedAssetThumbnailUrl("javascript:alert(1)"), false);
    assert.equal(isAllowedAssetThumbnailUrl("https://evilrbxcdn.com/a.png"), false);
    assert.equal(isAllowedAssetThumbnailUrl("https://rbxcdn.com.evil.test/a.png"), false);
    assert.equal(isAllowedAssetThumbnailUrl("https://user:pass@tr.rbxcdn.com/a.png"), false);
    assert.equal(isAllowedAssetThumbnailUrl(""), false);
    assert.equal(isAllowedAssetThumbnailUrl(null), false);

    assert.deepEqual(parseTagInput(" R15, Blue , r15, , classic "), ["r15", "blue", "classic"]);
    assert.deepEqual(parseTagInput(""), []);
    assert.deepEqual(parseTagInput(null), []);

    assert.deepEqual(presetFromPrefs({
        format: "fbx",
        subdivision: 2,
        rigVersion: "standard",
        bendAllByDefault: "true",
        autoRigByDefault: false
    }), {
        format: "fbx",
        subdivision: "2",
        rigVersion: "standard",
        bendAll: true,
        autoRig: false
    });
    assert.deepEqual(presetFromPrefs({ format: "bad", subdivision: "9", rigVersion: "bad" }), {
        format: "glb",
        subdivision: "0",
        rigVersion: "classic",
        bendAll: false,
        autoRig: false
    });

    const query = new URLSearchParams(buildCommunityQuery({
        q: " blue ",
        tag: "R15",
        rig: "Standard",
        sort: "popular",
        page: 2,
        limit: 999
    }));
    assert.equal(query.get("q"), "blue");
    assert.equal(query.get("tag"), "r15");
    assert.equal(query.get("rig"), "standard");
    assert.equal(query.get("sort"), "popular");
    assert.equal(query.get("page"), "2");
    assert.equal(query.get("limit"), "50");
    const defaults = new URLSearchParams(buildCommunityQuery({}));
    assert.equal(defaults.get("sort"), "newest");
    assert.equal(defaults.get("page"), "1");
    assert.equal(defaults.has("q"), false);
});

test("beta.6 media URL, upload pre-check, status, and format helpers behave safely", () => {
    assert.equal(isAllowedMediaPath("/api/media/avatars/pubdemo000000000/0123456789abcdef.webp"), true);
    assert.equal(isAllowedMediaPath("/api/media/models/approved/assetpub00000001/model.obj"), true);
    assert.equal(isAllowedMediaPath("/api/media/models/pending/assetpub00000001/textures/tex.png"), true);
    assert.equal(isAllowedMediaPath("/api/media/../secret"), false);
    assert.equal(isAllowedMediaPath("/api/media/models/approved/x/../../etc/passwd"), false);
    assert.equal(isAllowedMediaPath("https://evil.example/api/media/avatars/x/y.webp"), false);
    assert.equal(isAllowedMediaPath("javascript:alert(1)"), false);
    assert.equal(isAllowedMediaPath(""), false);
    assert.equal(resolveMediaUrl("/api/media/avatars/a/0123456789abcdef.webp", "https://api.example/"), "https://api.example/api/media/avatars/a/0123456789abcdef.webp");
    assert.equal(resolveMediaUrl("/api/media/../x", "https://api.example"), null);
    assert.equal(
        resolveAssetImageUrl({ thumbnailUrl: "https://tr.rbxcdn.com/a.png" }, "https://api.example"),
        "https://tr.rbxcdn.com/a.png"
    );
    assert.equal(
        resolveAssetImageUrl({ thumbnailUrl: null, thumbnailMediaUrl: "/api/media/models/approved/assetpub1/thumb.webp" }, "http://127.0.0.1:3000"),
        "http://127.0.0.1:3000/api/media/models/approved/assetpub1/thumb.webp"
    );
    assert.equal(resolveAssetImageUrl({ thumbnailUrl: "https://evil.example/a.png" }, "http://127.0.0.1:3000"), null);

    assert.equal(validateAvatarUploadFile({ name: "a.png", type: "image/png", size: 100 }), null);
    assert.equal(validateAvatarUploadFile({ name: "a.jpg", type: "image/jpeg", size: 100 }), null);
    assert.equal(validateAvatarUploadFile({ name: "a.webp", type: "image/webp", size: 100 }), null);
    assert.equal(validateAvatarUploadFile({ name: "a.svg", type: "image/svg+xml", size: 100 }), "avatarFileType");
    assert.equal(validateAvatarUploadFile({ name: "a.png", type: "image/png", size: 3 * 1024 * 1024 }), "avatarFileTooLarge");
    assert.equal(validateAvatarUploadFile(null), "avatarFileRequired");

    assert.equal(validateModelUploadFile({ name: "model.zip", size: 100 }), null);
    assert.equal(validateModelUploadFile({ name: "model.GLB", size: 100 }), null);
    assert.equal(validateModelUploadFile({ name: "model.exe", size: 100 }), "modelFileType");
    assert.equal(validateModelUploadFile({ name: "model.zip", size: 16 * 1024 * 1024 }), "modelFileTooLarge");
    assert.equal(validateModelUploadFile(null), "modelFileRequired");

    assert.equal(assetStatusKey({ reviewStatus: "pending_review", moderationStatus: "active" }), "accountAssetStatusPending");
    assert.equal(assetStatusKey({ reviewStatus: "rejected" }), "accountAssetStatusRejected");
    assert.equal(assetStatusKey({ moderationStatus: "hidden" }), "accountAssetStatusHidden");
    assert.equal(assetStatusKey({ reviewStatus: "approved", visibility: "unlisted" }), "accountAssetStatusUnlisted");
    assert.equal(assetStatusKey({ reviewStatus: "approved", visibility: "public" }), "accountAssetStatusApproved");

    assert.equal(assetFormatLabel({ sourceType: "roblox_preset" }), "Preset");
    assert.equal(assetFormatLabel({ sourceType: "uploaded_model", sourceFormat: "obj" }), "OBJ");
    assert.equal(assetFormatLabel({ sourceType: "uploaded_model", sourceFormat: "glb" }), "GLB");
});

test("API key status and admin display helpers format safely", () => {
    const now = Date.UTC(2026, 0, 10);
    assert.equal(apiKeyDisplayStatus({ revokedAt: "2026-01-01T00:00:00Z" }, now), "revoked");
    assert.equal(apiKeyDisplayStatus({ expiresAt: "2026-01-09T00:00:00Z" }, now), "expired");
    assert.equal(apiKeyDisplayStatus({ expiresAt: "2026-02-01T00:00:00Z" }, now), "active");
    assert.equal(apiKeyDisplayStatus(null, now), "active");

    assert.equal(formatBytesCompact(512), "512 B");
    assert.equal(formatBytesCompact(157286400), "150 MB");
    assert.equal(formatBytesCompact(104857600), "100 MB");
    assert.equal(formatBytesCompact(62914560), "60.0 MB");
    assert.equal(formatBytesCompact(-1), "—");
    assert.equal(formatBytesCompact("bad"), "—");

    assert.equal(formatUptimeCompact(3725), "1h 2m 5s");
    assert.equal(formatUptimeCompact(90061), "1d 1h 1m 1s");
    assert.equal(formatUptimeCompact(42), "42s");

    assert.equal(formatAuditMetadata(null), "—");
    assert.equal(formatAuditMetadata({ username: "demo", role: "admin" }), "username=demo, role=admin");
    assert.equal(formatAuditMetadata({ nested: { a: 1 } }), 'nested={"a":1}');
    assert.equal(formatAuditMetadata("plain"), "plain");
});

test("partial failure detection and hostile profile text escaping", () => {
    const profile = { partialFailures: ["followers", "groups"] };
    assert.equal(isPartialFailure(profile, "followers"), true);
    assert.equal(isPartialFailure(profile, "friends"), false);
    assert.equal(isPartialFailure(null, "friends"), false);

    const hostileBio = '<img src=x onerror="alert(1)">\n<script>alert(2)</script>';
    const hostileGroup = '<script>alert(3)</script>Group & "Friends"';
    assert.equal(escapeHTML(hostileBio).includes("<img"), false);
    assert.equal(escapeHTML(hostileBio).includes("<script>"), false);
    assert.equal(escapeHTML(hostileGroup), "&lt;script&gt;alert(3)&lt;/script&gt;Group &amp; &quot;Friends&quot;");
});


test("asset type formatting splits PascalCase and separators into friendly labels", () => {
    assert.equal(formatAssetType("HairAccessory"), "Hair Accessory");
    assert.equal(formatAssetType("Shirt"), "Shirt");
    assert.equal(formatAssetType("NeckAccessory"), "Neck Accessory");
    assert.equal(formatAssetType("DynamicHead"), "Dynamic Head");
    assert.equal(formatAssetType("TShirt"), "T Shirt");
    assert.equal(formatAssetType("neck_accessory"), "neck accessory");
    assert.equal(formatAssetType({ id: 8, name: "HairAccessory" }), "Hair Accessory");
    assert.equal(formatAssetType({ id: 11, name: "Shirt" }), "Shirt");
    assert.equal(formatAssetType(""), "");
    assert.equal(formatAssetType(null), "");
    assert.equal(formatAssetType({ id: 8 }), "");
});

test("safe catalog URL validation accepts only positive numeric asset IDs", () => {
    assert.equal(isValidAssetId(301811432), true);
    assert.equal(isValidAssetId("301811432"), true);
    assert.equal(isValidAssetId("12345678901234567890"), true);
    assert.equal(isValidAssetId(0), false);
    assert.equal(isValidAssetId(-1), false);
    assert.equal(isValidAssetId(1.5), false);
    assert.equal(isValidAssetId("0"), false);
    assert.equal(isValidAssetId("01"), false);
    assert.equal(isValidAssetId("abc"), false);
    assert.equal(isValidAssetId("123abc"), false);
    assert.equal(isValidAssetId(""), false);
    assert.equal(isValidAssetId(null), false);
    assert.equal(catalogItemUrl(301811432), "https://www.roblox.com/catalog/301811432");
    assert.equal(catalogItemUrl("607702162"), "https://www.roblox.com/catalog/607702162");
    assert.equal(catalogItemUrl("abc"), null);
    assert.equal(catalogItemUrl(0), null);
    assert.equal(catalogItemUrl("<script>"), null);
});

test("equipped item filtering matches name and asset type categories", () => {
    const items = [
        { id: 1, name: "Blue Shirt", assetType: { id: 11, name: "Shirt" } },
        { id: 2, name: "Fox Tail", assetType: { id: 47, name: "WaistAccessory" } },
        { id: 3, name: "Cap", assetType: "Hat" }
    ];
    assert.equal(filterEquipped(items, "").length, 3);
    assert.deepEqual(filterEquipped(items, "shirt").map((item) => item.id), [1]);
    assert.deepEqual(filterEquipped(items, "waist accessory").map((item) => item.id), [2]);
    assert.deepEqual(filterEquipped(items, "WaistAccessory").map((item) => item.id), [2]);
    assert.deepEqual(filterEquipped(items, "hat").map((item) => item.id), [3]);
    assert.deepEqual(filterEquipped(items, "nothing"), []);
    assert.deepEqual(filterEquipped(null, "hat"), []);
});


test("v1.5.0 converter upload, keyword, and error helpers behave safely", () => {
    assert.equal(validateConverterUploadFile({ name: "place.rbxl", size: 100 }), null);
    assert.equal(validateConverterUploadFile({ name: "PLACE.RBXLX", size: 100 }), null);
    assert.equal(validateConverterUploadFile({ name: "model.rbxm", size: 100 }), null);
    assert.equal(validateConverterUploadFile({ name: "model.RBXMX", size: 100 }), null);
    assert.equal(validateConverterUploadFile({ name: "model.glb", size: 100 }), "converterFileType");
    assert.equal(validateConverterUploadFile({ name: "place.rbxl", size: 20 * 1024 * 1024 + 1 }), "converterFileTooLarge");
    assert.equal(validateConverterUploadFile(null), "converterFileRequired");

    assert.deepEqual(parseConverterKeywords("Baseplate, SpawnLocation,  Hitbox ,, Barrier"), [
        "baseplate", "spawnlocation", "hitbox", "barrier"
    ]);
    assert.deepEqual(parseConverterKeywords(""), []);
    assert.deepEqual(parseConverterKeywords(["Wheel", " Block "]), ["wheel", "block"]);
    assert.equal(parseConverterKeywords(null).length, 0);

    assert.equal(converterErrorKey("converter_invalid_magic"), "converterErrorInvalidMagic");
    assert.equal(converterErrorKey("converter_xxe_rejected"), "converterErrorXxe");
    assert.equal(converterErrorKey("converter_encrypted_chunk"), "converterErrorEncryptedChunk");
    assert.equal(converterErrorKey("converter_too_many_triangles"), "converterErrorTooManyTriangles");
    assert.equal(converterErrorKey("converter_job_expired"), "converterErrorExpired");
    assert.equal(converterErrorKey("converter_rate_limited"), "converterErrorRateLimited");
    assert.equal(converterErrorKey("converter_failed"), "converterErrorGeneric");
    assert.equal(converterErrorKey("something_else"), null);
});
