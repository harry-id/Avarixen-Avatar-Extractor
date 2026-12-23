"use strict";

// Worker / IP guard middleware tests.
//
// Part A: Spawns `backend/server.js` on a free port with the guard-related
// env vars set, then exercises /api/health and /api/roblox routes over HTTP to
// verify that BLOCK_CF_WORKERS, BLOCKED_IPS, trusted proxy identity, and
// TRACE_BLOCKED_REQUESTS return the correct HTTP status codes and response
// shape.
//
// Part B: Inline Express app test that mounts the same guard middleware logic
// to verify the [worker-guard] console output.

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const net = require("net");
const path = require("path");

const BACKEND = path.join(__dirname, "..");
const GUARD_MESSAGE_EN = "Automated or Worker requests are not permitted.";
const GUARD_MESSAGE_ID = "Permintaan otomatis atau Worker tidak diizinkan.";

// ---------------------------------------------------------------------------
// Part A: child-process tests against a real server.js instance
// ---------------------------------------------------------------------------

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

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(port, { child, exited, timeoutMs = 20000 } = {}) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        if (!child || child.exitCode !== null || child.signalCode !== null) {
            return false;
        }
        try {
            const r = await fetch(`http://127.0.0.1:${port}/api/health`);
            if (r.status === 200) return true;
        } catch {
            // not up yet
        }
        const outcome = await Promise.race([
            sleep(100).then(() => "tick"),
            exited ? exited.then(() => "exit") : new Promise(() => {})
        ]);
        if (outcome === "exit") return false;
    }
    return false;
}

async function withGuardServer(run, envOverrides = {}) {
    const port = await getFreePort();
    const child = spawn(process.execPath, ["server.js"], {
        cwd: BACKEND,
        env: {
            NODE_ENV: "production",
            HOST: "127.0.0.1",
            PORT: String(port),
            LOG_REQUESTS: "false",
            AAE_LOG_FILE: "false",
            TRUST_PROXY: "false",
            CORS_ORIGINS: "http://localhost:3001",
            ...envOverrides
        },
        stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let exitInfo = null;
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    const exited = new Promise((resolve) => {
        child.once("exit", (code, signal) => {
            exitInfo = { code, signal, error: null };
            resolve();
        });
        child.once("error", (error) => {
            exitInfo = { code: null, signal: null, error };
            resolve();
        });
    });

    try {
        const healthy = await waitForHealth(port, { child, exited });
        if (!healthy) {
            const exitSummary = exitInfo
                ? `exit code ${exitInfo.code ?? "null"}` +
                    (exitInfo.signal ? `, signal ${exitInfo.signal}` : "") +
                    (exitInfo.error ? `, spawn error ${exitInfo.error.message}` : "")
                : "exit code: none (process still running)";
            const stderrSnippet = stderr.trim().slice(-800) || "(empty)";
            const stdoutSnippet = stdout.trim().slice(-400) || "(empty)";
            assert.fail(
                `server did not become healthy (${exitSummary}); stderr: ${stderrSnippet}; stdout: ${stdoutSnippet}`
            );
        }
        await run(`http://127.0.0.1:${port}`);
    } finally {
        if (child.exitCode === null && child.signalCode === null) {
            try {
                child.kill("SIGTERM");
            } catch {
                // already exited
            }
        }
        child.unref();
    }
}

function postUser(base, headers = {}, body = { username: "" }) {
    return fetch(`${base}/api/roblox/user`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            ...headers
        },
        body: JSON.stringify(body)
    });
}

function assertGuardResponse(body, expectedMessage = GUARD_MESSAGE_EN) {
    assert.equal(body.success, false);
    assert.equal(body.message, expectedMessage);
    assert.equal(body.error, undefined);
}

test("/api/health is never blocked (no guard vars set)", async () => {
    await withGuardServer(async (base) => {
        const r = await fetch(`${base}/api/health`);
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.equal(body.status, "online");
    });
});

test("OPTIONS /api/roblox/user is never blocked", async () => {
    await withGuardServer(async (base) => {
        const r = await fetch(`${base}/api/roblox/user`, {
            method: "OPTIONS",
            headers: { "cf-worker": "1" }
        });
        assert.notEqual(r.status, 403);
    });
});

test("normal request without cf-worker or blocked IP passes through", async () => {
    await withGuardServer(async (base) => {
        const r = await postUser(base);
        assert.equal(r.status, 400);
    });
});

test("guard blocks download, convert, and parts routes", async () => {
    await withGuardServer(async (base) => {
        const paths = [
            "/api/roblox/download/1",
            "/api/roblox/convert/1/glb",
            "/api/roblox/parts/1"
        ];

        for (const route of paths) {
            const r = await fetch(`${base}${route}`, {
                headers: { "cf-worker": "1" }
            });
            assert.equal(r.status, 403, `${route} should be guarded`);
            assertGuardResponse(await r.json());
        }
    },
    {
        BLOCK_CF_WORKERS: "1",
        TRACE_BLOCKED_REQUESTS: "false"
    }
    );
});

test("BLOCKED_IPS trusts CF-Connecting-IP in cloudflare mode from loopback", async () => {
    await withGuardServer(async (base) => {
        const r = await postUser(base, { "cf-connecting-ip": "203.0.113.5" });
        assert.equal(r.status, 403);
        assertGuardResponse(await r.json());
    },
    {
        TRUST_PROXY: "cloudflare",
        BLOCKED_IPS: "203.0.113.5",
        TRACE_BLOCKED_REQUESTS: "false"
    }
    );
});

test("BLOCKED_IPS normalizes IPv6 CF-Connecting-IP in cloudflare mode", async () => {
    await withGuardServer(async (base) => {
        const r = await postUser(base, {
            "cf-connecting-ip": "2A06:98C0:3600::103"
        });
        assert.equal(r.status, 403);
        assertGuardResponse(await r.json());
    },
    {
        TRUST_PROXY: "cloudflare",
        BLOCKED_IPS: "2a06:98c0:3600::103",
        TRACE_BLOCKED_REQUESTS: "false"
    }
    );
});

test("untrusted CF-Connecting-IP header cannot spoof a blocked IP", async () => {
    await withGuardServer(async (base) => {
        const r = await postUser(base, { "cf-connecting-ip": "203.0.113.5" });
        assert.notEqual(r.status, 403);
        assert.equal(r.status, 400);
    },
    {
        TRUST_PROXY: "false",
        BLOCKED_IPS: "203.0.113.5",
        TRACE_BLOCKED_REQUESTS: "false"
    }
    );
});

test("BLOCKED_IPS matches the direct socket address", async () => {
    await withGuardServer(async (base) => {
        const r = await postUser(base);
        assert.equal(r.status, 403);
        assertGuardResponse(await r.json());
    },
    {
        TRUST_PROXY: "false",
        BLOCKED_IPS: "127.0.0.1",
        TRACE_BLOCKED_REQUESTS: "false"
    }
    );
});

test("BLOCKED_IPS uses Express trusted-proxy X-Forwarded-For identity", async () => {
    await withGuardServer(async (base) => {
        const r = await postUser(base, {
            "x-forwarded-for": "203.0.113.5"
        });
        assert.equal(r.status, 403);
        assertGuardResponse(await r.json());
    },
    {
        TRUST_PROXY: "1",
        BLOCKED_IPS: "203.0.113.5",
        TRACE_BLOCKED_REQUESTS: "false"
    }
    );
});

test("cf-worker header returns 403 when BLOCK_CF_WORKERS=true", async () => {
    await withGuardServer(async (base) => {
        const r = await postUser(base, { "cf-worker": "1" });
        assert.equal(r.status, 403);
        assertGuardResponse(await r.json());
    },
    {
        BLOCK_CF_WORKERS: "1",
        TRACE_BLOCKED_REQUESTS: "true"
    }
    );
});

test("guard 403 response is localized in Indonesian", async () => {
    await withGuardServer(async (base) => {
        const r = await postUser(base, {
            "cf-worker": "1",
            "accept-language": "id-ID"
        });
        assert.equal(r.status, 403);
        assertGuardResponse(await r.json(), GUARD_MESSAGE_ID);
    },
    {
        BLOCK_CF_WORKERS: "1",
        TRACE_BLOCKED_REQUESTS: "false"
    }
    );
});

test("cf-worker header passes through when BLOCK_CF_WORKERS=false", async () => {
    await withGuardServer(async (base) => {
        const r = await postUser(base, { "cf-worker": "1" });
        assert.equal(r.status, 400);
    },
    {
        TRACE_BLOCKED_REQUESTS: "true"
    }
    );
});

test("BLOCK_CF_WORKERS accepts true (case-insensitive)", async () => {
    await withGuardServer(async (base) => {
        const r = await postUser(base, { "cf-worker": "yes" });
        assert.equal(r.status, 403);
    },
    {
        BLOCK_CF_WORKERS: "true",
        TRACE_BLOCKED_REQUESTS: "false"
    }
    );
});

// ---------------------------------------------------------------------------
// Part B: inline Express app test for [worker-guard] console output
// ---------------------------------------------------------------------------

test("[worker-guard] logs blocked requests", async () => {
    const express = require("express");
    const http = require("http");
    const { getClientIp } = require("../client-identity");

    // Capture process.stderr output.
    const origWrite = process.stderr.write.bind(process.stderr);
    let captured = "";
    process.stderr.write = (chunk) => {
        captured += chunk;
        return true;
    };

    try {
        const app = express();

        // Replicate the guard middleware logic from server.js.
        const blockCfWorkers = true;
        const traceBlockedRequests = true;
        const blockedIps = new Set(["203.0.113.5"]);

        app.use("/api/roblox", (req, res, next) => {
            if (req.method === "OPTIONS") {
                return next();
            }
            const ip = String(getClientIp(req, "cloudflare") || "")
                .trim()
                .toLowerCase()
                .replace(/^::ffff:/, "");
            const cfWorker = Boolean(req.headers["cf-worker"]);
            const action = cfWorker
                ? "worker"
                : blockedIps.has(ip)
                    ? "blocked-ip"
                    : null;
            if (!action) {
                return next();
            }
            if (action === "worker" && !blockCfWorkers) {
                process.stderr.write(
                    `[worker-guard] ${JSON.stringify({
                        action: "traced",
                        method: req.method,
                        path: req.originalUrl,
                        ip,
                        cfRay: req.get("cf-ray") || "-",
                        cfWorker: true,
                        origin: req.get("origin") || "-",
                        referer: req.get("referer") || "-",
                        ua: req.get("user-agent") || "-"
                    })}\n`
                );
                return next();
            }
            process.stderr.write(
                `[worker-guard] ${JSON.stringify({
                    action: "blocked",
                    method: req.method,
                    path: req.originalUrl,
                    ip,
                    cfRay: req.get("cf-ray") || "-",
                    cfWorker: cfWorker || false,
                    origin: req.get("origin") || "-",
                    referer: req.get("referer") || "-",
                    ua: req.get("user-agent") || "-"
                })}\n`
            );
            return res.status(403).json({
                success: false,
                message: "Automated or Worker requests are not permitted."
            });
        });

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = server.address().port;

        try {
            // Blocked IP request
            const res1 = await new Promise((resolve, reject) => {
                const req = http.request({
                    method: "POST",
                    hostname: "127.0.0.1",
                    port,
                    path: "/api/roblox/user",
                    headers: {
                        "content-type": "application/json",
                        "cf-connecting-ip": "203.0.113.5"
                    }
                }, (res) => {
                    let data = "";
                    res.on("data", (c) => { data += c; });
                    res.on("end", () => {
                        resolve({ status: res.statusCode, body: data });
                    });
                });
                req.on("error", reject);
                req.write(JSON.stringify({ username: "x" }));
                req.end();
            });
            assert.equal(res1.status, 403);
        } finally {
            server.close();
            process.stderr.write = origWrite;
        }

        assert.ok(
            /\[worker-guard\]\s*\{/.test(captured),
            `expected [worker-guard] log: ${captured}`
        );
        assert.ok(
            /"action":"blocked"/.test(captured),
            `expected blocked action: ${captured}`
        );
    } finally {
        process.stderr.write = origWrite;
    }
});

test("[worker-guard] logs traced worker when blocking disabled", async () => {
    const express = require("express");
    const http = require("http");

    const origWrite = process.stderr.write.bind(process.stderr);
    let captured = "";
    process.stderr.write = (chunk) => {
        captured += chunk;
        return true;
    };

    try {
        const app = express();

        const blockCfWorkers = false;
        const traceBlockedRequests = true;
        const blockedIps = new Set();

        app.use("/api/roblox", (req, res, next) => {
            if (req.method === "OPTIONS") {
                return next();
            }
            const ip = String(req.ip || "").trim().toLowerCase().replace(/^::ffff:/, "");
            const cfWorker = Boolean(req.headers["cf-worker"]);
            const action = cfWorker ? "worker" : null;
            if (!action) {
                return next();
            }
            if (action === "worker" && !blockCfWorkers) {
                process.stderr.write(
                    `[worker-guard] ${JSON.stringify({
                        action: "traced",
                        method: req.method,
                        path: req.originalUrl,
                        ip,
                        cfRay: req.get("cf-ray") || "-",
                        cfWorker: true,
                        origin: req.get("origin") || "-",
                        referer: req.get("referer") || "-",
                        ua: req.get("user-agent") || "-"
                    })}\n`
                );
                return next();
            }
            return next();
        });

        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = server.address().port;

        try {
            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    method: "POST",
                    hostname: "127.0.0.1",
                    port,
                    path: "/api/roblox/user",
                    headers: {
                        "content-type": "application/json",
                        "cf-worker": "1"
                    }
                }, (res) => {
                    let data = "";
                    res.on("data", (c) => { data += c; });
                    res.on("end", () => {
                        resolve({ status: res.statusCode, body: data });
                    });
                });
                req.on("error", reject);
                req.write(JSON.stringify({ username: "x" }));
                req.end();
            });
            assert.notEqual(res.status, 403);
        } finally {
            server.close();
            process.stderr.write = origWrite;
        }

        assert.ok(
            /\[worker-guard\]\s*\{/.test(captured),
            `expected [worker-guard] traced log: ${captured}`
        );
        assert.ok(
            /"action":"traced"/.test(captured),
            `expected traced action: ${captured}`
        );
    } finally {
        process.stderr.write = origWrite;
    }
});
