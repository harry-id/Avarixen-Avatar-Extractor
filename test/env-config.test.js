"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const BACKEND = path.join(__dirname, "..");
const { loadEnvFile, resolveEnvFile } = require("../env");
const { applyDevPreset } = require("../dev-preset");

function makeTmpEnvFile(t, contents) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-env-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, ".env");
    fs.writeFileSync(file, contents);
    return { dir, file };
}

test("resolveEnvFile defaults to backend/.env regardless of cwd", () => {
    assert.equal(resolveEnvFile({}), path.join(BACKEND, ".env"));
    assert.equal(
        resolveEnvFile({ AAE_ENV_FILE: "/tmp/custom.env" }),
        "/tmp/custom.env"
    );
});

test("loadEnvFile applies file values but never overrides the real environment", (t) => {
    const { file } = makeTmpEnvFile(
        t,
        "RATE_LIMIT_MAX=7\nDOWNLOAD_RATE_LIMIT_MAX=3\n"
    );

    const fresh = {};
    const loaded = loadEnvFile({ env: fresh, envFile: file });
    assert.equal(loaded.loaded, true);
    assert.equal(fresh.RATE_LIMIT_MAX, "7");
    assert.equal(fresh.DOWNLOAD_RATE_LIMIT_MAX, "3");
    assert.deepEqual(
        [...loaded.appliedKeys].sort(),
        ["DOWNLOAD_RATE_LIMIT_MAX", "RATE_LIMIT_MAX"]
    );

    const preset = { RATE_LIMIT_MAX: "99" };
    const loaded2 = loadEnvFile({ env: preset, envFile: file });
    assert.equal(preset.RATE_LIMIT_MAX, "99", "real env must win over file");
    assert.equal(preset.DOWNLOAD_RATE_LIMIT_MAX, "3");
    assert.deepEqual(loaded2.appliedKeys, ["DOWNLOAD_RATE_LIMIT_MAX"]);
});

test("loadEnvFile tolerates a missing file without mutating env", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-env-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { KEEP: "1" };
    const loaded = loadEnvFile({ env, envFile: path.join(dir, "nope.env") });
    assert.equal(loaded.loaded, false);
    assert.deepEqual(env, { KEEP: "1" });
});

test("file-loaded rate limits win over the development preset", (t) => {
    const { file } = makeTmpEnvFile(t, "RATE_LIMIT_MAX=7\n");
    const env = { NODE_ENV: "development" };
    loadEnvFile({ env, envFile: file });
    const plan = applyDevPreset(env);
    assert.equal(env.RATE_LIMIT_MAX, "7", "explicit file value must be kept");
    assert.equal(
        env.DOWNLOAD_RATE_LIMIT_MAX,
        "100000",
        "preset still fills variables the file did not set"
    );
    assert.ok(plan.skipped.includes("RATE_LIMIT_MAX"));
});

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on("error", reject);
        srv.listen(0, "127.0.0.1", () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

async function waitForHealth(port, timeoutMs = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        try {
            const r = await fetch(`http://127.0.0.1:${port}/api/health`);
            if (r.status === 200) return true;
        } catch {
            // not up yet
        }
        await new Promise((r) => setTimeout(r, 100));
    }
    return false;
}

test("server honors rate-limit values from an env file when launched from another directory", async (t) => {
    const port = await getFreePort();
    const { dir, file } = makeTmpEnvFile(
        t,
        [
            `PORT=${port}`,
            "HOST=127.0.0.1",
            "NODE_ENV=production",
            "CORS_ORIGINS=http://localhost:3001",
            "TRUST_PROXY=false",
            "RATE_LIMIT_MAX=2",
            "RATE_LIMIT_WINDOW_MS=60000",
            "DOWNLOAD_RATE_LIMIT_MAX=1",
            "DOWNLOAD_RATE_LIMIT_WINDOW_MS=60000",
            "LOG_REQUESTS=false",
            "AAE_LOG_FILE=false",
            ""
        ].join("\n")
    );

    const env = { ...process.env };
    for (const key of [
        "PORT", "HOST", "NODE_ENV", "CORS_ORIGINS", "TRUST_PROXY",
        "RATE_LIMIT_MAX", "RATE_LIMIT_WINDOW_MS",
        "DOWNLOAD_RATE_LIMIT_MAX", "DOWNLOAD_RATE_LIMIT_WINDOW_MS",
        "ROBLOX_API_KEY", "AAE_ENV_FILE"
    ]) {
        delete env[key];
    }
    env.AAE_ENV_FILE = file;

    // Launch from an unrelated cwd: only the explicit env-file path (not
    // cwd-relative ./.env lookup) can find the configuration.
    const child = spawn(process.execPath, [path.join(BACKEND, "server.js")], {
        cwd: dir,
        env,
        stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });

    try {
        assert.ok(
            await waitForHealth(port),
            `server did not become healthy: ${stderr.slice(-800)}`
        );
        assert.match(stdout, /\[config\] loaded \d+ variable\(s\) from /);
        assert.match(stdout, /RATE_LIMIT_MAX=2\/60000ms/);
        assert.match(stdout, /DOWNLOAD_RATE_LIMIT_MAX=1\/60000ms/);

        // Download limiter from the file: limit 1. First request passes the
        // limiter (500: no API key configured), second is AAE's own 429.
        const first = await fetch(`http://127.0.0.1:${port}/api/roblox/download/123`);
        assert.equal(first.status, 500);
        await first.text();
        const second = await fetch(`http://127.0.0.1:${port}/api/roblox/download/123`);
        assert.equal(second.status, 429);
        assert.equal((await second.json()).code, "download_rate_limited");
        assert.ok(second.headers.get("retry-after"));

        // Global limiter from the file: limit 2, already consumed by the two
        // download requests above, so the next /api request is AAE's 429.
        const third = await fetch(`http://127.0.0.1:${port}/api/roblox/user`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username: "" })
        });
        assert.equal(third.status, 429);
        assert.equal((await third.json()).code, "rate_limited");
    } finally {
        child.kill("SIGKILL");
    }
});
