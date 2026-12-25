import { test } from "node:test";
import assert from "node:assert/strict";

import {
    DEFAULT_OBJ_ASSET_FILES,
    DEFAULT_FILENAME_TEMPLATE,
    FILENAME_TOKENS,
    normalizeFilenameTemplate,
    objMtlFileNames,
    resolveAssetFiles,
    sanitizeExportName,
    zipEntryName,
    expandFilenameTemplate,
    snapshotExportIdentity,
    resolveExportFileStem,
    resolveExportDownloadName
} from "../naming.mjs";

test("sanitizeExportName strips characters that are unsafe in file names", () => {
    assert.equal(sanitizeExportName("bad\\name", "Avarixen"), "bad_name");
    assert.equal(sanitizeExportName("bad:name", "Avarixen"), "bad_name");
});

test("sanitizeExportName trims trailing dots and spaces", () => {
    assert.equal(sanitizeExportName("Avatar. ", "Avarixen"), "Avatar");
});

test("sanitizeExportName falls back to the fallback when input is empty", () => {
    assert.equal(sanitizeExportName("", "Avarixen"), "Avarixen");
    assert.equal(sanitizeExportName(null, "Avarixen"), "Avarixen");
    assert.equal(sanitizeExportName("   ", "Avarixen"), "Avarixen");
});

test("resolveAssetFiles defaults to the OBJ/MTL pair without a file list", () => {
    assert.deepEqual(resolveAssetFiles(null), ["avatar.obj", "avatar.mtl"]);
    assert.deepEqual(resolveAssetFiles([]), ["avatar.obj", "avatar.mtl"]);
});

test("resolveAssetFiles maps backend-reported paths to bare file names", () => {
    assert.deepEqual(
        resolveAssetFiles([
            "avatars/123/torso/avatar.obj",
            "avatars/123/torso/avatar.mtl"
        ]),
        ["avatar.obj", "avatar.mtl"]
    );
});

test("objMtlFileNames lowercases the base name and appends the extension", () => {
    assert.deepEqual(objMtlFileNames("Avatar 2"), { obj: "avatar 2.obj", mtl: "avatar 2.mtl" });
    assert.deepEqual(objMtlFileNames("Avarixen"), { obj: "avarixen.obj", mtl: "avarixen.mtl" });
});

test("zipEntryName prefixes the sanitized display name into the archive", () => {
    assert.equal(zipEntryName("Avatar 2", "avatar.obj"), "Avatar 2/avatar.obj");
});

test("DEFAULT_OBJ_ASSET_FILES is the default OBJ/MTL pair", () => {
    assert.deepEqual(DEFAULT_OBJ_ASSET_FILES, ["avatar.obj", "avatar.mtl"]);
});

test("filename token list uses {userId} and default template is {username}_{userId}", () => {
    assert.equal(DEFAULT_FILENAME_TEMPLATE, "{username}_{userId}");
    assert.deepEqual(FILENAME_TOKENS, [
        "{display}", "{username}", "{userId}", "{date}", "{timestamp}", "{is-rigged}"
    ]);
    assert.equal(FILENAME_TOKENS.includes("{user-id}"), false);
    assert.equal(normalizeFilenameTemplate("{username}_{user-id}"), "{username}_{userId}");
    assert.equal(normalizeFilenameTemplate("{display}_{user-id}_{date}"), "{display}_{userId}_{date}");
});

test("expandFilenameTemplate resolves all six tokens", () => {
    const result = expandFilenameTemplate("{display}_{username}_{userId}_{date}_{timestamp}_{is-rigged}", {
        display: "Cool Avatar",
        username: "cooluser",
        userId: "12345",
        date: new Date("2026-01-15T10:30:00Z"),
        timestamp: 1768482600,
        isRigged: true
    });
    assert.equal(result, "Cool Avatar_cooluser_12345_2026-01-15_1768482600_rigged");
});

test("expandFilenameTemplate falls back to {username}_{userId} when empty", () => {
    const result = expandFilenameTemplate("", {
        username: "cooluser",
        userId: "12345"
    });
    assert.equal(result, "cooluser_12345");
});

test("expandFilenameTemplate migrates legacy {user-id} templates", () => {
    const result = expandFilenameTemplate("{username}_{user-id}", {
        username: "0xHarry",
        userId: "4437958744"
    });
    assert.equal(result, "0xHarry_4437958744");
    assert.equal(result.includes("{user-id}"), false);
});

test("expandFilenameTemplate strips unsafe filename characters", () => {
    const result = expandFilenameTemplate("{username}/bad:name", {
        username: "cool/user:name",
        userId: "12345"
    });
    assert.equal(result, "cool_user_name_bad_name");
});

test("expandFilenameTemplate strips trailing extension from user input", () => {
    const result = expandFilenameTemplate("myavatar.glb", {
        username: "cooluser",
        userId: "12345"
    });
    assert.equal(result, "myavatar");
});

test("expandFilenameTemplate treats missing tokens with defaults", () => {
    const result = expandFilenameTemplate("{username}_{userId}", {
        username: "cooluser",
        userId: "12345"
    });
    assert.equal(result, "cooluser_12345");
});

test("default template resolves to 0xHarry_4437958744 without duplicating userId", () => {
    const identity = {
        userId: "4437958744",
        username: "0xHarry",
        displayName: "0xHarry",
        rigType: "R15"
    };
    assert.equal(
        expandFilenameTemplate(DEFAULT_FILENAME_TEMPLATE, {
            username: identity.username,
            userId: identity.userId
        }),
        "0xHarry_4437958744"
    );
    for (const extension of ["glb", "gltf", "fbx", "zip"]) {
        const name = resolveExportDownloadName(identity, {
            customExportName: DEFAULT_FILENAME_TEMPLATE,
            extension
        });
        assert.equal(name, `0xHarry_4437958744.${extension}`);
        assert.equal(name.includes("4437958744_4437958744"), false);
    }
    assert.equal(resolveExportFileStem(identity, DEFAULT_FILENAME_TEMPLATE), "0xHarry_4437958744");
    assert.equal(
        resolveExportDownloadName(identity, {
            customExportName: "0xHarry_4437958744",
            extension: "glb"
        }),
        "0xHarry_4437958744.glb"
    );
});

test("export identity snapshot keeps filenames stable after search state clears", () => {
    const state = {
        userId: "12345",
        username: "alice",
        displayName: "Alice",
        rigType: "R6"
    };
    const identity = snapshotExportIdentity(state);

    // Simulate clearPreview() / a new search mutating the live app state.
    state.userId = null;
    state.username = null;
    state.displayName = null;
    state.rigType = null;

    assert.equal(resolveExportDownloadName(identity, { extension: "zip" }), "alice_12345.zip");
    assert.equal(resolveExportDownloadName(identity, { extension: "glb" }), "alice_12345.glb");
    assert.equal(
        resolveExportDownloadName(identity, { customExportName: "my avatar", extension: "fbx" }),
        "my avatar.fbx"
    );
    assert.equal(resolveExportFileStem(identity, ""), "alice_12345");
});
