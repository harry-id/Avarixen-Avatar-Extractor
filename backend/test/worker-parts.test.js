"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");

const registerConvertRoutes = require("../convert");
const { ConversionPool } = require("../worker/conversion-pool");
const {
    clearPartsCache,
    getPartsInfo,
    getFbxHeadGroups,
    renameBodyParts,
    getRigSummary
} = require("../worker/parts-client");
const { applyBodyPartNames, readCachedResult } = require("../avatar-downloader");

const DOWNLOADS_DIR = path.join(__dirname, "../../downloads");

const MINIMAL_OBJ = [
    "mtllib avatar.mtl",
    "g Head",
    "v 0 0 0",
    "v 1 0 0",
    "v 0 1 0",
    "f 1 2 3",
    ""
].join("\n");

function fakePool(handler) {
    const calls = [];
    return {
        calls,
        run: async (job, options) => {
            calls.push(job);
            return handler(job, options);
        },
        close() {}
    };
}

function makeDir(obj = MINIMAL_OBJ) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-worker-parts-"));
    fs.writeFileSync(path.join(dir, "avatar.obj"), obj);
    fs.writeFileSync(path.join(dir, "avatar.mtl"), "newmtl cloth\nKd 1 1 1\n");
    return dir;
}

test("worker pool rejects unknown task types", async () => {
    const pool = new ConversionPool({ size: 1, recycleAfter: 1000, log: () => {} });
    try {
        await assert.rejects(
            () => pool.run({ task: "not-a-task" }),
            (error) => error.code === "EUNKNOWNTASK" && error.name === "UnknownTaskError"
        );
    } finally {
        pool.close();
    }
});

test("getPartsInfo uses the worker pool and caches by path/mtime/size", async () => {
    clearPartsCache();
    const dir = makeDir();
    const info = {
        rigType: "R6",
        robloxType: null,
        compatibility: { status: "compatible" },
        groups: [],
        bones: [],
        segmentation: { groups: 0, minConfidence: null }
    };
    const pool = fakePool(async () => ({ ok: true, info }));

    try {
        const first = await getPartsInfo(pool, dir, {});
        assert.deepEqual(first, info);
        assert.equal(pool.calls.length, 1);
        assert.equal(pool.calls[0].task, "parts");

        const second = await getPartsInfo(pool, dir, {});
        assert.deepEqual(second, info);
        assert.equal(pool.calls.length, 1, "unchanged OBJ served from cache");

        // mtime change invalidates the cache.
        const future = new Date(Date.now() + 10_000);
        fs.utimesSync(path.join(dir, "avatar.obj"), future, future);
        await getPartsInfo(pool, dir, {});
        assert.equal(pool.calls.length, 2, "mtime change re-analyzes");

        // size change invalidates the cache.
        fs.appendFileSync(path.join(dir, "avatar.obj"), "# size changed\n");
        await getPartsInfo(pool, dir, {});
        assert.equal(pool.calls.length, 3, "size change re-analyzes");
    } finally {
        clearPartsCache();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("getFbxHeadGroups is worker-backed and cached", async () => {
    clearPartsCache();
    const dir = makeDir();
    const pool = fakePool(async () => ({ ok: true, groups: ["Head"] }));

    try {
        assert.deepEqual(await getFbxHeadGroups(pool, dir), ["Head"]);
        assert.equal(pool.calls.length, 1);
        assert.equal(pool.calls[0].task, "fbxHeadGroups");

        assert.deepEqual(await getFbxHeadGroups(pool, dir), ["Head"]);
        assert.equal(pool.calls.length, 1, "unchanged OBJ served from cache");
    } finally {
        clearPartsCache();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("renameBodyParts runs group renaming in the worker pool", async () => {
    const dir = makeDir();
    const expected = {
        objText: "g Head\nv 0 0 0\n",
        rigType: "R6",
        compatibility: { status: "compatible" }
    };
    const pool = fakePool(async () => ({ ok: true, result: expected }));

    try {
        const result = await renameBodyParts(pool, dir, MINIMAL_OBJ, "R6");
        assert.deepEqual(result, expected);
        assert.equal(pool.calls.length, 1);
        assert.equal(pool.calls[0].task, "renameGroups");
        assert.equal(pool.calls[0].hint, "R6");

        // The exported downloader helper delegates to the same worker task.
        const viaDownloader = await applyBodyPartNames(dir, MINIMAL_OBJ, "R6", pool);
        assert.deepEqual(viaDownloader, expected);
        assert.equal(pool.calls.length, 2);
        assert.equal(pool.calls[1].task, "renameGroups");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("renameBodyParts falls back to the original OBJ on worker failure", async () => {
    const dir = makeDir();
    const pool = fakePool(async () => {
        throw new Error("worker boom");
    });

    try {
        const result = await renameBodyParts(pool, dir, MINIMAL_OBJ, "R6");
        assert.equal(result.objText, MINIMAL_OBJ);
        assert.equal(result.rigType, null);
        assert.equal(result.compatibility, null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("readCachedResult recomputes rig metadata via worker and caches it", async () => {
    clearPartsCache();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aae-cached-rig-"));
    const userId = "424242";
    const dir = path.join(root, userId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "avatar.obj"), MINIMAL_OBJ);
    fs.writeFileSync(path.join(dir, "avatar.mtl"), "newmtl cloth\nKd 1 1 1\n");
    fs.writeFileSync(
        path.join(dir, "avatar.json"),
        JSON.stringify({ userId, playerAvatarType: "R6", assets: [] })
    );

    const summary = {
        rigType: "R6",
        compatibility: { status: "compatible", hasLayeredClothing: false }
    };
    const pool = fakePool(async () => ({ ok: true, ...summary }));

    try {
        const first = await readCachedResult(root, userId, pool);
        assert.equal(first.rigType, "R6");
        assert.deepEqual(first.compatibility, summary.compatibility);
        assert.equal(pool.calls.length, 1);
        assert.equal(pool.calls[0].task, "rigSummary");

        const second = await readCachedResult(root, userId, pool);
        assert.equal(second.rigType, "R6");
        assert.equal(pool.calls.length, 1, "unchanged OBJ served from cache");

        // Changing size invalidates the cache and recomputes metadata.
        fs.appendFileSync(path.join(dir, "avatar.obj"), "# changed\n");
        const third = await readCachedResult(root, userId, pool);
        assert.equal(third.rigType, "R6");
        assert.equal(pool.calls.length, 2, "size change recomputes rig metadata");

        // Changing mtime also invalidates the cache.
        const future = new Date(Date.now() + 10_000);
        fs.utimesSync(path.join(dir, "avatar.obj"), future, future);
        await readCachedResult(root, userId, pool);
        assert.equal(pool.calls.length, 3, "mtime change recomputes rig metadata");
    } finally {
        clearPartsCache();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("getRigSummary returns unknown metadata on worker failure", async () => {
    clearPartsCache();
    const dir = makeDir();
    const pool = fakePool(async () => {
        throw new Error("boom");
    });

    try {
        const summary = await getRigSummary(pool, dir, "R6");
        assert.deepEqual(summary, { rigType: null, compatibility: null });
    } finally {
        clearPartsCache();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("GET /api/roblox/parts is worker-backed and cached", async () => {
    clearPartsCache();
    const userId = String(9_880_000_000 + Math.floor(Math.random() * 100000));
    const userDir = path.join(DOWNLOADS_DIR, userId);
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(userDir, "avatar.obj"), MINIMAL_OBJ);

    const info = {
        rigType: "R6",
        robloxType: "R6",
        compatibility: { status: "compatible" },
        groups: [{ name: "Head", part: "Head" }],
        bones: [],
        segmentation: { groups: 0, minConfidence: null }
    };
    const pool = fakePool(async (job) => {
        assert.equal(job.task, "parts");
        return { ok: true, info };
    });

    const app = express();
    registerConvertRoutes(app, { pool });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
        const first = await fetch(`${base}/api/roblox/parts/${userId}`);
        assert.equal(first.status, 200);
        const firstBody = await first.json();
        assert.equal(firstBody.success, true);
        assert.equal(firstBody.rigType, "R6");
        assert.equal(pool.calls.length, 1);

        const second = await fetch(`${base}/api/roblox/parts/${userId}`);
        assert.equal(second.status, 200);
        assert.equal(pool.calls.length, 1, "second request uses cached metadata");

        fs.appendFileSync(path.join(userDir, "avatar.obj"), "# size changed\n");
        const third = await fetch(`${base}/api/roblox/parts/${userId}`);
        assert.equal(third.status, 200);
        assert.equal(pool.calls.length, 2, "changed OBJ re-runs the worker task");
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
        clearPartsCache();
        fs.rmSync(userDir, { recursive: true, force: true });
    }
});
