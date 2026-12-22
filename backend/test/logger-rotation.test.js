"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
    initLogger,
    flushLogger,
    closeLogger,
    parseLogLimit,
    rotateLogFile
} = require("../logger");

test("rotateLogFile shifts the current log and keeps N backups", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-log-"));
    const file = path.join(dir, "aae.log");

    try {
        fs.writeFileSync(file, "current");
        fs.writeFileSync(`${file}.1`, "older");
        fs.writeFileSync(`${file}.2`, "oldest");
        fs.writeFileSync(`${file}.3`, "stale");

        rotateLogFile(file, 2);

        assert.equal(fs.existsSync(file), false);
        assert.equal(fs.readFileSync(`${file}.1`, "utf8"), "current");
        assert.equal(fs.readFileSync(`${file}.2`, "utf8"), "older");
        assert.equal(fs.existsSync(`${file}.3`), false, "extra backup removed");

        fs.writeFileSync(file, "newer");
        rotateLogFile(file, 2);

        assert.equal(fs.readFileSync(`${file}.1`, "utf8"), "newer");
        assert.equal(fs.readFileSync(`${file}.2`, "utf8"), "current");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("rotateLogFile with zero keeps nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-log-"));
    const file = path.join(dir, "aae.log");

    try {
        fs.writeFileSync(file, "current");
        fs.writeFileSync(`${file}.1`, "older");

        rotateLogFile(file, 0);

        assert.equal(fs.existsSync(file), false);
        assert.equal(fs.existsSync(`${file}.1`), true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("parseLogLimit accepts zero and rejects invalid/negative values", () => {
    assert.equal(parseLogLimit("0", 10), 0);
    assert.equal(parseLogLimit("100", 10), 100);
    assert.equal(parseLogLimit("-1", 10), 10);
    assert.equal(parseLogLimit("junk", 10), 10);
    assert.equal(parseLogLimit(undefined, 10), 10);
});

test("sanitizeLogMessage strips ANSI and escapes CR/LF", () => {
    const { sanitizeLogMessage } = require("../logger");
    const value = "one\r\ntwo\nthree\u001b[31m";

    assert.equal(sanitizeLogMessage(value), "one\\r\\ntwo\\nthree");
});

function withLoggerEnv(overrides, fn) {
    const keys = Object.keys(overrides);
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(overrides)) {
        process.env[key] = String(value);
    }
    return Promise.resolve()
        .then(fn)
        .finally(() => {
            for (const key of keys) {
                if (previous[key] === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = previous[key];
                }
            }
        });
}

function readAllLogs(file, maxFiles = 20) {
    let content = "";
    for (let i = 0; i <= maxFiles; i++) {
        const target = i === 0 ? file : `${file}.${i}`;
        if (fs.existsSync(target)) {
            content += fs.readFileSync(target, "utf8");
        }
    }
    return content;
}

test("logger rotation flushes buffered writes and preserves every line", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-log-"));
    const file = path.join(dir, "aae.log");

    try {
        await withLoggerEnv({
            AAE_LOG_LEVEL: "info",
            AAE_LOG_MAX_BYTES: "180",
            AAE_LOG_MAX_FILES: "20"
        }, async () => {
            const target = initLogger({ file });
            assert.equal(target.enabled, true);
            await flushLogger(); // wait for the write stream to open

            const markers = [];
            for (let i = 0; i < 12; i++) {
                const marker = `ROTATE_${i}_` + "x".repeat(45);
                markers.push(marker);
                console.log(marker);
            }

            await flushLogger();
            await closeLogger();

            assert.equal(fs.existsSync(`${file}.1`), true, "rotation created a backup");
            const content = readAllLogs(file, 20);
            for (const marker of markers) {
                const occurrences = content.split(marker).length - 1;
                assert.equal(occurrences, 1, `${marker} must be written exactly once`);
            }

            // Every rotated file contains complete, non-interleaved log lines.
            for (let i = 0; i <= 20; i++) {
                const target = i === 0 ? file : `${file}.${i}`;
                if (!fs.existsSync(target)) {
                    continue;
                }
                const lines = fs.readFileSync(target, "utf8")
                    .split("\n")
                    .filter(Boolean);
                for (const line of lines) {
                    assert.match(
                        line,
                        /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\] \[INFO\] /
                    );
                }
            }
        });
    } finally {
        await closeLogger().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a retired stream error cannot clobber the active logger stream", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-log-"));
    const file = path.join(dir, "aae.log");
    const originalCreateWriteStream = fs.createWriteStream;
    const created = [];

    fs.createWriteStream = function patchedCreateWriteStream(...args) {
        const createdStream = originalCreateWriteStream.apply(this, args);
        created.push(createdStream);
        return createdStream;
    };

    try {
        await withLoggerEnv({
            AAE_LOG_LEVEL: "info",
            AAE_LOG_MAX_BYTES: "120",
            AAE_LOG_MAX_FILES: "10"
        }, async () => {
            const target = initLogger({ file });
            assert.equal(target.enabled, true);
            await flushLogger(); // wait for the write stream to open

            const first = "RETIRED_FIRST_" + "x".repeat(60);
            const second = "RETIRED_SECOND_" + "y".repeat(60);
            console.log(first);
            console.log(second); // exceeds max bytes and starts rotation
            await flushLogger();

            assert.ok(created.length >= 2, "rotation opened a new stream");
            const retired = created[0];

            // Simulate a late error from the retired stream. It must not clear
            // the active replacement stream.
            retired.emit("error", new Error("simulated retired stream error"));

            const after = "AFTER_RETIRED_ERROR";
            console.log(after);
            await flushLogger();
            await closeLogger();

            const content = readAllLogs(file, 10);
            assert.equal(content.includes(after), true, "active stream kept logging");
            assert.equal(content.includes(first), true);
            assert.equal(content.includes(second), true);
        });
    } finally {
        fs.createWriteStream = originalCreateWriteStream;
        await closeLogger().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("close flushes all pending lines to disk", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-log-"));
    const file = path.join(dir, "aae.log");

    try {
        await withLoggerEnv({
            AAE_LOG_LEVEL: "info",
            AAE_LOG_MAX_BYTES: "0",
            AAE_LOG_MAX_FILES: "1"
        }, async () => {
            const target = initLogger({ file });
            assert.equal(target.enabled, true);

            const markers = [];
            for (let i = 0; i < 50; i++) {
                const marker = `CLOSE_MARKER_${i}`;
                markers.push(marker);
                console.log(marker);
            }

            await closeLogger();

            const content = fs.readFileSync(file, "utf8");
            for (const marker of markers) {
                assert.equal(content.includes(marker), true, `missing ${marker}`);
            }
        });
    } finally {
        await closeLogger().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
