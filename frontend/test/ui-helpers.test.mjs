import { test } from "node:test";
import assert from "node:assert/strict";

import {
    APP_CHANGELOG_VERSION,
    shouldShowChangelog,
    resolveDevMode,
    serializeDevMode,
    resolveApiBaseUrl,
    cameraPositionForPreset,
    treeBranchPrefix
} from "../ui-helpers.mjs";

test("changelog notice shows when stored version differs", () => {
    assert.equal(shouldShowChangelog(null), true);
    assert.equal(shouldShowChangelog("older-version"), true);
    assert.equal(shouldShowChangelog(APP_CHANGELOG_VERSION), false);
    assert.equal(shouldShowChangelog("v1", "v1"), false);
    assert.equal(shouldShowChangelog("v1", "v2"), true);
});

test("developer mode: ?dev= param wins over stored preference", () => {
    assert.equal(resolveDevMode({ search: "?dev=1", stored: "0" }), true);
    assert.equal(resolveDevMode({ search: "?dev=0", stored: "1" }), false);
    assert.equal(resolveDevMode({ search: "?other=1", stored: "1" }), true);
    assert.equal(resolveDevMode({ search: "", stored: "1" }), true);
    assert.equal(resolveDevMode({ search: "", stored: "0" }), false);
    assert.equal(resolveDevMode({ search: "", stored: null }), false);
    assert.equal(resolveDevMode(), false);
    assert.equal(serializeDevMode(true), "1");
    assert.equal(serializeDevMode(false), "0");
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
