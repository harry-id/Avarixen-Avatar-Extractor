"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
    sweepDownloads,
    isOldBackupOfMissingOutput,
    startDownloadsCleanup
} = require("../downloads-cleanup");

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "aae-cleanup-"));
}

test("sweepDownloads removes old entries and keeps fresh ones", async () => {
    const dir = makeTempDir();
    const oldFile = path.join(dir, "old.txt");
    const freshFile = path.join(dir, "fresh.txt");

    fs.writeFileSync(oldFile, "old");
    fs.writeFileSync(freshFile, "fresh");

    // Backdate the old file by two days.
    const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(oldFile, twoDaysAgo, twoDaysAgo);

    const result = await sweepDownloads(dir, 24 * 60 * 60 * 1000);

    assert.strictEqual(result.removed, 1);
    assert.strictEqual(result.errors, 0);
    assert.strictEqual(fs.existsSync(oldFile), false);
    assert.strictEqual(fs.existsSync(freshFile), true);

    fs.rmSync(dir, { recursive: true, force: true });
});

test("sweepDownloads removes old directories recursively", async () => {
    const dir = makeTempDir();
    const userId = path.join(dir, "123456");
    fs.mkdirSync(userId);
    fs.writeFileSync(path.join(userId, "avatar.obj"), "x");

    const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(userId, twoDaysAgo, twoDaysAgo);

    const result = await sweepDownloads(dir, 24 * 60 * 60 * 1000);

    assert.strictEqual(result.removed, 1);
    assert.strictEqual(fs.existsSync(userId), false);

    fs.rmSync(dir, { recursive: true, force: true });
});

test("sweepDownloads tolerates a missing directory", async () => {
    const result = await sweepDownloads(path.join(os.tmpdir(), "does-not-exist-aae"));

    assert.strictEqual(result.removed, 0);
    assert.strictEqual(result.errors, 0);
});

test("isOldBackupOfMissingOutput detects backups whose output is gone", () => {
    const dir = makeTempDir();
    const userId = "123456";

    // No output dir -> backup of a missing output.
    assert.strictEqual(
        isOldBackupOfMissingOutput(dir, `.old-${userId}-1000`),
        true
    );

    // Output present -> not a missing-output backup.
    fs.mkdirSync(path.join(dir, userId));
    assert.strictEqual(
        isOldBackupOfMissingOutput(dir, `.old-${userId}-1000`),
        false
    );

    // Non-backup names are never flagged.
    assert.strictEqual(isOldBackupOfMissingOutput(dir, userId), false);
    assert.strictEqual(isOldBackupOfMissingOutput(dir, `.stage-${userId}-x`), false);

    fs.rmSync(dir, { recursive: true, force: true });
});

test("sweepDownloads never deletes a backup whose output is missing when shouldSkip guards it", async () => {
    const dir = makeTempDir();
    const userId = "123456";
    const backup = path.join(dir, `.old-${userId}-1000`);
    fs.mkdirSync(backup);
    fs.writeFileSync(path.join(backup, "avatar.obj"), "ONLY COPY");

    const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(backup, twoDaysAgo, twoDaysAgo);

    const result = await sweepDownloads(dir, 24 * 60 * 60 * 1000, Date.now(), {
        shouldSkip: (full, name) => isOldBackupOfMissingOutput(dir, name)
    });

    assert.strictEqual(result.removed, 0);
    assert.strictEqual(fs.existsSync(backup), true);

    fs.rmSync(dir, { recursive: true, force: true });
});

test("sweepDownloads uses asynchronous fs APIs and never calls sync walks/removal", async () => {
    const dir = makeTempDir();
    const oldDir = path.join(dir, "111");
    const freshDir = path.join(dir, "222");
    fs.mkdirSync(path.join(oldDir, "nested"), { recursive: true });
    fs.mkdirSync(freshDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, "nested", "avatar.obj"), "x".repeat(200));
    fs.writeFileSync(path.join(freshDir, "avatar.obj"), "y".repeat(200));
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldDir, twoDaysAgo, twoDaysAgo);

    const original = {
        lstatSync: fs.lstatSync,
        readdirSync: fs.readdirSync,
        rmSync: fs.rmSync
    };
    const fail = (name) => () => {
        throw new Error(`${name} must not be used by async cleanup`);
    };
    fs.lstatSync = fail("lstatSync");
    fs.readdirSync = fail("readdirSync");
    fs.rmSync = fail("rmSync");

    try {
        const result = await sweepDownloads(dir, 24 * 60 * 60 * 1000, Date.now(), {
            maxBytes: 250
        });
        assert.strictEqual(result.removed, 1);
        assert.strictEqual(result.errors, 0);
        assert.ok(result.removedBytes >= 200);
        assert.strictEqual(fs.existsSync(oldDir), false);
        assert.strictEqual(fs.existsSync(freshDir), true);
    } finally {
        fs.lstatSync = original.lstatSync;
        fs.readdirSync = original.readdirSync;
        fs.rmSync = original.rmSync;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("startDownloadsCleanup skips overlapping runs while a sweep is in flight", async () => {
    const dir = makeTempDir();
    let calls = 0;
    let releaseFirst;
    const firstSweep = new Promise((resolve) => {
        releaseFirst = resolve;
    });
    const sweep = () => {
        calls += 1;
        if (calls === 1) {
            return firstSweep;
        }
        return Promise.resolve({ removed: 0, errors: 0, removedBytes: 0 });
    };

    const cleanup = startDownloadsCleanup({
        dir,
        sweep,
        intervalMs: 60_000,
        log: () => {}
    });

    try {
        assert.strictEqual(calls, 1);
        assert.strictEqual(cleanup.running, true);
        assert.strictEqual(cleanup.run(), null, "overlapping run is skipped");
        assert.strictEqual(calls, 1, "no second sweep started");

        releaseFirst({ removed: 0, errors: 0, removedBytes: 0 });
        await new Promise((resolve) => setImmediate(resolve));
        assert.strictEqual(cleanup.running, false);

        await cleanup.run();
        assert.strictEqual(calls, 2, "next run starts after the first completes");
    } finally {
        cleanup.stop();
        releaseFirst({ removed: 0, errors: 0, removedBytes: 0 });
        fs.rmSync(dir, { recursive: true, force: true });
    }
});