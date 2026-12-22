import { test } from "node:test";
import assert from "node:assert/strict";

import {
    APP_CHANGELOG_VERSION,
    shouldShowChangelog,
    resolveApiBaseUrl,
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
