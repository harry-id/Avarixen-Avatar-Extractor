"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const express = require("express");

const registerDownloadRoutes = require("../avatar-downloader");
const {
    readResponseLimited,
    fetchAssetResponse,
    decompressStream,
    DownloadTooLargeError
} = require("../avatar-downloader");
const { createAdmissionLimiter } = require("../admission-limiter");
const { ConversionPool } = require("../worker/conversion-pool");
const { after } = require("node:test");

const USER_ID = String(9_920_000_000 + Math.floor(Math.random() * 100000));
const POOL = new ConversionPool({ size: 1, recycleAfter: 1000, log: () => {} });

after(() => POOL.close());

function jsonResponse(value) {
    return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => value,
        arrayBuffer: async () => Buffer.from(JSON.stringify(value))
    };
}

function bufferResponse(buffer, headers = {}) {
    return {
        ok: true,
        status: 200,
        headers: { get: (name) => headers[String(name).toLowerCase()] || null },
        arrayBuffer: async () => Buffer.from(buffer)
    };
}

function streamingResponse(chunks, { errorAfter = null, onCancel = null } = {}) {
    let index = 0;
    let cancelled = false;

    return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
            getReader() {
                return {
                    async read() {
                        if (cancelled) {
                            return { done: true, value: undefined };
                        }
                        if (index < chunks.length) {
                            return { done: false, value: chunks[index++] };
                        }
                        if (errorAfter) {
                            throw errorAfter;
                        }
                        return { done: true, value: undefined };
                    },
                    async cancel() {
                        cancelled = true;
                        if (onCancel) {
                            await onCancel();
                        }
                    }
                };
            }
        }
    };
}

async function waitFor(predicate, timeoutMs = 2000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("condition was not met before timeout");
}

function metadata() {
    return JSON.stringify({
        obj: "objhash",
        mtl: "mtlhash",
        textures: ["texhash"]
    });
}

function makeFetch({ obj = Buffer.from("v 0 0 0\n"), delaySignal = false } = {}) {
    return async (url, options = {}) => {
        if (url.includes("thumbnails.roblox.com/v1/users/avatar-3d")) {
            if (delaySignal) {
                return new Promise((resolve, reject) => {
                    if (options.signal) {
                        options.signal.addEventListener("abort", () => {
                            const error = new Error("aborted");
                            error.name = "AbortError";
                            reject(error);
                        });
                    }
                });
            }
            return jsonResponse({ data: [{ imageUrl: "https://tr.rbxcdn.com/metadata" }] });
        }

        if (url.includes("avatar.roblox.com")) {
            return { ok: false, status: 404, headers: { get: () => null } };
        }

        if (url.endsWith("/metadata")) {
            return bufferResponse(Buffer.from(metadata()));
        }

        if (url.endsWith("/objhash")) return bufferResponse(obj);
        if (url.endsWith("/mtlhash")) return bufferResponse(Buffer.from("newmtl m\nKd 1 1 1\n"));
        if (url.endsWith("/texhash")) return bufferResponse(Buffer.from("texture"));

        throw new Error(`Unexpected URL: ${url}`);
    };
}

async function withServer(options, run) {
    const app = express();
    registerDownloadRoutes(app, {
        fetchWithTimeout: makeFetch(),
        getApiKey: () => "test-key",
        minFreeDiskBytes: 0,
        getFreeDiskBytes: async () => Number.MAX_SAFE_INTEGER,
        pool: POOL,
        ...options
    });

    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));

    try {
        await run(`http://127.0.0.1:${server.address().port}`);
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
}

test("readResponseLimited rejects oversized Content-Length before reading", async () => {
    const response = new Response(Buffer.alloc(100), {
        headers: { "content-length": "100" }
    });

    await assert.rejects(
        () => readResponseLimited(response, { maxBytes: 10 }),
        (error) => error instanceof DownloadTooLargeError
    );
});

test("readResponseLimited enforces streamed byte limits without Content-Length", async () => {
    const response = new Response(Buffer.alloc(100));

    await assert.rejects(
        () => readResponseLimited(response, { maxBytes: 10 }),
        (error) => error instanceof DownloadTooLargeError
    );
});

test("readResponseLimited maintains a shared avatar budget", async () => {
    const budget = { used: 0, max: 10 };
    const first = new Response(Buffer.alloc(6));
    const second = new Response(Buffer.alloc(6));

    await readResponseLimited(first, { maxBytes: 100, budget });
    await assert.rejects(
        () => readResponseLimited(second, { maxBytes: 100, budget }),
        (error) => error instanceof DownloadTooLargeError
    );
});

test("asset redirects to non-Roblox hosts are rejected before fetching", async () => {
    const calls = [];
    const fetchWithTimeout = async (url) => {
        calls.push(url);
        return bufferResponse(Buffer.from("x"), {
            location: "http://127.0.0.1/internal"
        });
    };

    // Give the first response a redirect status.
    fetchWithTimeout.firstStatus = 302;
    const fetchStub = async (url, options) => {
        calls.push(url);
        return {
            ok: false,
            status: 302,
            headers: { get: (name) => name.toLowerCase() === "location" ? "http://127.0.0.1/internal" : null }
        };
    };

    await assert.rejects(
        () => fetchAssetResponse("https://t0.rbxcdn.com/hash", fetchStub, {}, undefined),
        /not an approved/
    );
    assert.equal(calls.length, 1, "internal destination must not be fetched");
});

test("asset redirects to approved CDN hosts are followed", async () => {
    const calls = [];
    const fetchStub = async (url) => {
        calls.push(url);
        if (calls.length === 1) {
            return {
                ok: false,
                status: 302,
                headers: { get: (name) => name.toLowerCase() === "location" ? "https://tr.rbxcdn.com/final" : null }
            };
        }
        return bufferResponse(Buffer.from("ok"));
    };

    const response = await fetchAssetResponse(
        "https://t0.rbxcdn.com/hash",
        fetchStub,
        {},
        undefined
    );

    assert.equal(response.ok, true);
    assert.deepEqual(calls, [
        "https://t0.rbxcdn.com/hash",
        "https://tr.rbxcdn.com/final"
    ]);
});

test("oversized asset returns 413 and leaves no cache entry", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-limit-"));

    try {
        await withServer({
            downloadsRoot: root,
            maxAssetBytes: 16,
            maxAvatarBytes: 1024
        }, async (base) => {
            const response = await fetch(`${base}/api/roblox/download/${USER_ID}`);
            assert.equal(response.status, 413);
            const body = await response.json();
            assert.equal(body.success, false);
        });

        await assert.rejects(
            () => fs.access(path.join(root, USER_ID)),
            /ENOENT/
        );
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("download queue saturation returns 503", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-queue-"));
    const limiter = createAdmissionLimiter({
        maxConcurrent: 1,
        maxQueue: 0,
        code: "EDOWNLOADBUSY"
    });

    try {
        await withServer({
            downloadsRoot: root,
            downloadLimiter: limiter,
            fetchWithTimeout: makeFetch({ delaySignal: true })
        }, async (base) => {
            const first = fetch(`${base}/api/roblox/download/${USER_ID}`);
            // Let the first request acquire the limiter and start waiting upstream.
            await new Promise((resolve) => setTimeout(resolve, 50));

            // A DIFFERENT user cannot coalesce with the first, so it hits the
            // saturated admission limiter and gets a retryable 503.
            const otherId = String(Number(USER_ID) + 1);
            const second = await fetch(`${base}/api/roblox/download/${otherId}`);
            assert.equal(second.status, 503);
            assert.equal(second.headers.get("retry-after"), "5");

            // Abort the first request; the server should clean up.
            first.catch(() => {});
        });
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("download deadline aborts a slow upstream request", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-timeout-"));

    try {
        await withServer({
            downloadsRoot: root,
            downloadTimeoutMs: 30,
            fetchWithTimeout: makeFetch({ delaySignal: true })
        }, async (base) => {
            const response = await fetch(`${base}/api/roblox/download/${USER_ID}`);
            assert.equal(response.status, 504);
        });
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("free-space guard rejects downloads before upstream work", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-space-"));
    let fetched = false;

    try {
        await withServer({
            downloadsRoot: root,
            minFreeDiskBytes: 1024,
            getFreeDiskBytes: async () => 0,
            fetchWithTimeout: async () => {
                fetched = true;
                throw new Error("should not be called");
            }
        }, async (base) => {
            const response = await fetch(`${base}/api/roblox/download/${USER_ID}`);
            assert.equal(response.status, 507);
        });

        assert.equal(fetched, false);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("cache quota rejects a download before committing it", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-quota-"));

    try {
        await withServer({
            downloadsRoot: root,
            downloadsMaxBytes: 32,
            maxAssetBytes: 1024,
            maxAvatarBytes: 4096
        }, async (base) => {
            const response = await fetch(`${base}/api/roblox/download/${USER_ID}`);
            assert.equal(response.status, 507);
            const body = await response.json();
            assert.equal(body.success, false);
        });

        await assert.rejects(
            () => fs.access(path.join(root, USER_ID)),
            /ENOENT/
        );
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("misleading small Content-Length cannot bypass the streamed limit", async () => {
    const response = new Response(Buffer.alloc(100), {
        headers: { "content-length": "5" }
    });

    await assert.rejects(
        () => readResponseLimited(response, { maxBytes: 50 }),
        (error) => error instanceof DownloadTooLargeError
    );
});

test("quota pressure with only protected entries fails 507 and keeps the active avatar", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-protected-"));
    // A young (recently used) entry from another user, larger than the quota.
    const otherDir = path.join(root, "777");
    await fs.mkdir(otherDir, { recursive: true });
    await fs.writeFile(path.join(otherDir, "avatar.obj"), "z".repeat(200));

    try {
        await withServer({
            downloadsRoot: root,
            downloadsMaxBytes: 32,
            maxAssetBytes: 1024,
            maxAvatarBytes: 4096,
            downloadsMinAgeMs: 300000
        }, async (base) => {
            const response = await fetch(`${base}/api/roblox/download/${USER_ID}`);
            assert.equal(response.status, 507);
            const body = await response.json();
            assert.equal(body.success, false);
        });

        // The protected (young) entry survived; the new user was not committed.
        await fs.access(otherDir);
        await assert.rejects(
            () => fs.access(path.join(root, USER_ID)),
            /ENOENT/
        );
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("client disconnect aborts upstream work", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-abort-"));
    let aborted = false;

    try {
        const fetchWithTimeout = (url, options = {}) => new Promise((resolve, reject) => {
            if (options.signal) {
                options.signal.addEventListener("abort", () => {
                    aborted = true;
                    const error = new Error("client aborted");
                    error.name = "AbortError";
                    reject(error);
                });
            }
        });

        await withServer({
            downloadsRoot: root,
            fetchWithTimeout
        }, async (base) => {
            const controller = new AbortController();
            const request = fetch(`${base}/api/roblox/download/${USER_ID}`, {
                signal: controller.signal
            }).catch(() => null);

            await new Promise((resolve) => setTimeout(resolve, 50));
            controller.abort();
            await request;
            await new Promise((resolve) => setTimeout(resolve, 100));
        });

        assert.equal(aborted, true);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("oversized aggregate avatar returns 413", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-total-"));

    try {
        await withServer({
            downloadsRoot: root,
            maxAssetBytes: 1024,
            maxAvatarBytes: 16
        }, async (base) => {
            const response = await fetch(`${base}/api/roblox/download/${USER_ID}`);
            assert.equal(response.status, 413);
        });

        await assert.rejects(
            () => fs.access(path.join(root, USER_ID)),
            /ENOENT/
        );
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("failed response streams release reserved shared budget", async () => {
    const budget = { used: 0, reserved: 0, max: 10 };
    const failing = streamingResponse(
        [Buffer.alloc(6, 1)],
        { errorAfter: new Error("simulated stream failure") }
    );

    await assert.rejects(
        () => readResponseLimited(failing, { maxBytes: 100, budget }),
        /simulated stream failure/
    );
    assert.equal(budget.used, 0);
    assert.equal(budget.reserved, 0);

    const success = streamingResponse([Buffer.alloc(8, 2)]);
    const buffer = await readResponseLimited(success, { maxBytes: 100, budget });
    assert.equal(buffer.length, 8);
    assert.equal(budget.used, 8);
    assert.equal(budget.reserved, 0);
});

test("concurrent reads wait for a failing reservation and then succeed", async () => {
    const budget = { used: 0, reserved: 0, max: 10 };
    let releaseFirst;
    const firstGate = new Promise((resolve) => {
        releaseFirst = resolve;
    });
    let step = 0;

    const first = {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
            getReader() {
                return {
                    async read() {
                        if (step === 0) {
                            step = 1;
                            return { done: false, value: Buffer.alloc(6, 1) };
                        }
                        if (step === 1) {
                            step = 2;
                            await firstGate;
                            throw new Error("first stream failed");
                        }
                        return { done: true, value: undefined };
                    },
                    async cancel() {}
                };
            }
        }
    };

    const firstPromise = readResponseLimited(first, { maxBytes: 100, budget });
    await waitFor(() => budget.reserved === 6);

    let secondSettled = false;
    const secondPromise = readResponseLimited(
        streamingResponse([Buffer.alloc(6, 2)]),
        { maxBytes: 100, budget }
    );
    secondPromise.then(
        () => { secondSettled = true; },
        () => { secondSettled = true; }
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(secondSettled, false, "second read waits while first holds budget");
    assert.equal(budget.reserved, 6);
    assert.equal(budget.used, 0);

    releaseFirst();
    await assert.rejects(() => firstPromise, /first stream failed/);
    const secondBuffer = await secondPromise;
    assert.equal(secondBuffer.length, 6);
    assert.equal(budget.used, 6);
    assert.equal(budget.reserved, 0);
});

test("concurrent reads cannot commit past the shared budget", async () => {
    const budget = { used: 0, reserved: 0, max: 10 };
    let releaseFirst;
    const firstGate = new Promise((resolve) => {
        releaseFirst = resolve;
    });
    let step = 0;

    const first = {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
            getReader() {
                return {
                    async read() {
                        if (step === 0) {
                            step = 1;
                            return { done: false, value: Buffer.alloc(6, 1) };
                        }
                        if (step === 1) {
                            step = 2;
                            await firstGate;
                            return { done: true, value: undefined };
                        }
                        return { done: true, value: undefined };
                    },
                    async cancel() {}
                };
            }
        }
    };

    const firstPromise = readResponseLimited(first, { maxBytes: 100, budget });
    await waitFor(() => budget.reserved === 6);

    let secondSettled = false;
    const secondPromise = readResponseLimited(
        streamingResponse([Buffer.alloc(6, 2)]),
        { maxBytes: 100, budget }
    );
    secondPromise.then(
        () => { secondSettled = true; },
        () => { secondSettled = true; }
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(secondSettled, false);

    releaseFirst();
    const firstBuffer = await firstPromise;
    assert.equal(firstBuffer.length, 6);
    await assert.rejects(
        () => secondPromise,
        (error) => error instanceof DownloadTooLargeError
    );
    assert.equal(budget.used, 6);
    assert.equal(budget.reserved, 0);
});

test("oversized Content-Length responses have their bodies cancelled", async () => {
    let cancelled = 0;
    const response = {
        ok: true,
        status: 200,
        headers: { get: () => "100" },
        body: {
            cancel: async () => {
                cancelled += 1;
            }
        }
    };

    await assert.rejects(
        () => readResponseLimited(response, { maxBytes: 10 }),
        (error) => error instanceof DownloadTooLargeError
    );
    assert.equal(cancelled, 1);
});

test("response body cancellation errors do not mask size validation errors", async () => {
    let cancelled = 0;
    const response = {
        ok: true,
        status: 200,
        headers: { get: () => "100" },
        body: {
            cancel: async () => {
                cancelled += 1;
                throw new Error("cancel failed");
            }
        }
    };

    await assert.rejects(
        () => readResponseLimited(response, { maxBytes: 10 }),
        (error) => error instanceof DownloadTooLargeError
    );
    assert.equal(cancelled, 1);
});

test("Content-Length rejection over the shared budget also cancels the body", async () => {
    let cancelled = 0;
    const budget = { used: 8, reserved: 0, max: 10 };
    const response = {
        ok: true,
        status: 200,
        headers: { get: () => "5" },
        body: {
            cancel: async () => {
                cancelled += 1;
            }
        }
    };

    await assert.rejects(
        () => readResponseLimited(response, { maxBytes: 100, budget }),
        (error) => error instanceof DownloadTooLargeError
    );
    assert.equal(cancelled, 1);
    assert.equal(budget.used, 8);
});

test("retried texture download succeeds after an earlier failed attempt", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-retry-"));
    const obj = Buffer.from("v 0 0 0\n");
    const mtl = Buffer.from("newmtl m\nKd 1 1 1\n");
    const texture = Buffer.from("0123456789");
    const meta = JSON.stringify({
        obj: "objhash",
        mtl: "mtlhash",
        textures: ["texhash"]
    });
    let textureAttempts = 0;

    const fetchWithTimeout = async (url) => {
        if (url.includes("thumbnails.roblox.com/v1/users/avatar-3d")) {
            return jsonResponse({ data: [{ imageUrl: "https://tr.rbxcdn.com/metadata" }] });
        }
        if (url.includes("avatar.roblox.com")) {
            return { ok: false, status: 404, headers: { get: () => null } };
        }
        if (url.endsWith("/metadata")) {
            return bufferResponse(Buffer.from(meta));
        }
        if (url.endsWith("/objhash")) return bufferResponse(obj);
        if (url.endsWith("/mtlhash")) return bufferResponse(mtl);
        if (url.endsWith("/texhash")) {
            textureAttempts += 1;
            if (textureAttempts === 1) {
                // A failed attempt larger than the remaining avatar margin:
                // if its bytes leaked into the budget the retry would 413.
                return streamingResponse(
                    [Buffer.alloc(40, 7)],
                    { errorAfter: new Error("simulated mid-stream failure") }
                );
            }
            return bufferResponse(texture);
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    try {
        await withServer({
            downloadsRoot: root,
            fetchWithTimeout,
            maxAssetBytes: 1024,
            // The failed attempt + obj + mtl fit (~66 bytes), but the leaked
            // bytes plus the retried texture would exceed 70.
            maxAvatarBytes: 70
        }, async (base) => {
            const response = await fetch(`${base}/api/roblox/download/${USER_ID}`);
            assert.equal(response.status, 200);
            const body = await response.json();
            assert.equal(body.success, true);
            assert.equal(body.textureCount, 1);
        });

        assert.equal(textureAttempts, 2, "texture should retry on the next CDN host");
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("required asset failure aborts outstanding sibling downloads", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-siblings-"));
    const meta = JSON.stringify({
        obj: "objhash",
        mtl: "mtlhash",
        textures: ["texhash"]
    });
    const started = { mtl: false, texture: false };
    const aborted = { mtl: false, texture: false };

    const fetchWithTimeout = (url, options = {}) => {
        if (url.includes("thumbnails.roblox.com/v1/users/avatar-3d")) {
            return Promise.resolve(jsonResponse({
                data: [{ imageUrl: "https://tr.rbxcdn.com/metadata" }]
            }));
        }
        if (url.includes("avatar.roblox.com")) {
            return Promise.resolve({ ok: false, status: 404, headers: { get: () => null } });
        }
        if (url.endsWith("/metadata")) {
            return Promise.resolve(bufferResponse(Buffer.from(meta)));
        }
        if (url.endsWith("/objhash")) {
            return Promise.resolve({ ok: false, status: 500, headers: { get: () => null } });
        }
        if (url.endsWith("/mtlhash") || url.endsWith("/texhash")) {
            const key = url.endsWith("/mtlhash") ? "mtl" : "texture";
            started[key] = true;
            return new Promise((resolve, reject) => {
                const rejectAbort = () => {
                    aborted[key] = true;
                    const error = new Error("aborted");
                    error.name = "AbortError";
                    reject(error);
                };
                if (options.signal) {
                    if (options.signal.aborted) {
                        rejectAbort();
                    } else {
                        options.signal.addEventListener("abort", rejectAbort, { once: true });
                    }
                }
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    };

    try {
        await withServer({
            downloadsRoot: root,
            fetchWithTimeout
        }, async (base) => {
            const response = await fetch(`${base}/api/roblox/download/${USER_ID}`);
            assert.equal(response.status, 500);
        });

        assert.equal(started.mtl, true);
        assert.equal(started.texture, true);
        assert.equal(aborted.mtl, true, "mtl sibling should be aborted");
        assert.equal(aborted.texture, true, "texture sibling should be aborted");
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("optional asset failures do not abort otherwise successful downloads", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-optional-"));
    const obj = Buffer.from("v 0 0 0\n");
    const mtl = Buffer.from(
        "newmtl m\nKd 1 1 1\nmap_Kd texbad\nmap_Kd texgood\n"
    );
    const texture = Buffer.from("0123456789");
    const meta = JSON.stringify({
        obj: "objhash",
        mtl: "mtlhash",
        textures: ["texbad", "texgood"]
    });
    let aborted = false;
    const watchedSignals = new WeakSet();

    const fetchWithTimeout = async (url, options = {}) => {
        if (options.signal && !watchedSignals.has(options.signal)) {
            watchedSignals.add(options.signal);
            options.signal.addEventListener("abort", () => {
                aborted = true;
            }, { once: true });
        }
        if (url.includes("thumbnails.roblox.com/v1/users/avatar-3d")) {
            return jsonResponse({ data: [{ imageUrl: "https://tr.rbxcdn.com/metadata" }] });
        }
        if (url.includes("avatar.roblox.com")) {
            return { ok: false, status: 404, headers: { get: () => null } };
        }
        if (url.endsWith("/metadata")) {
            return bufferResponse(Buffer.from(meta));
        }
        if (url.endsWith("/objhash")) return bufferResponse(obj);
        if (url.endsWith("/mtlhash")) return bufferResponse(mtl);
        if (url.endsWith("/texbad")) {
            return { ok: false, status: 404, headers: { get: () => null } };
        }
        if (url.endsWith("/texgood")) return bufferResponse(texture);
        throw new Error(`Unexpected URL: ${url}`);
    };

    try {
        await withServer({
            downloadsRoot: root,
            fetchWithTimeout
        }, async (base) => {
            const response = await fetch(`${base}/api/roblox/download/${USER_ID}`);
            assert.equal(response.status, 200);
            const body = await response.json();
            assert.equal(body.success, true);
            assert.equal(body.textureCount, 1);
        });

        assert.equal(aborted, false, "optional failure must not abort siblings");
        const mtlText = await fs.readFile(path.join(root, USER_ID, "avatar.mtl"), "utf8");
        assert.match(mtlText, /texture1\.png/);
        assert.doesNotMatch(mtlText, /texbad|texgood/);
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("concurrent downloads keep independent byte budgets", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-budgets-"));
    const userA = String(9_950_000_000 + Math.floor(Math.random() * 100000));
    const userB = String(9_960_000_000 + Math.floor(Math.random() * 100000));

    try {
        await withServer({
            downloadsRoot: root,
            maxAssetBytes: 1024,
            // One avatar fits (~33 bytes), two combined do not.
            maxAvatarBytes: 40
        }, async (base) => {
            const [a, b] = await Promise.all([
                fetch(`${base}/api/roblox/download/${userA}`),
                fetch(`${base}/api/roblox/download/${userB}`)
            ]);
            assert.equal(a.status, 200);
            assert.equal(b.status, 200);
        });
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("streaming gzip decompression enforces one shared cumulative cap across obj and mtl", async () => {
    const budget = { used: 0 };
    const first = zlib.gzipSync(Buffer.alloc(60, 1));
    const second = zlib.gzipSync(Buffer.alloc(60, 2));

    const decoded = await decompressStream(first, { maxBytes: 100, budget });
    assert.equal(decoded.length, 60);
    assert.equal(budget.used, 60);

    await assert.rejects(
        () => decompressStream(second, { maxBytes: 100, budget }),
        (error) => error instanceof DownloadTooLargeError
    );
    assert.equal(budget.used, 60, "failed second stream must not commit bytes");
});

test("streaming gzip decompression aborts an oversized stream before buffering it", async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(1024 * 1024, 0));
    const budget = { used: 0 };

    await assert.rejects(
        () => decompressStream(bomb, { maxBytes: 10_000, budget }),
        (error) => error instanceof DownloadTooLargeError
    );
    assert.equal(budget.used, 0);
});

test("cumulative gzip decompression across obj and mtl returns 413", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-gzip-cap-"));
    const meta = JSON.stringify({
        obj: "objhash",
        mtl: "mtlhash",
        textures: ["texhash"]
    });
    const obj = Buffer.from("v 0 0 0\n".repeat(20)); // 160 bytes
    const mtl = Buffer.from("newmtl m\nKd 1 1 1\n".repeat(8)); // 160 bytes
    const fetchWithTimeout = async (url) => {
        if (url.includes("thumbnails.roblox.com/v1/users/avatar-3d")) {
            return jsonResponse({ data: [{ imageUrl: "https://tr.rbxcdn.com/metadata" }] });
        }
        if (url.includes("avatar.roblox.com")) {
            return { ok: false, status: 404, headers: { get: () => null } };
        }
        if (url.endsWith("/metadata")) {
            return bufferResponse(Buffer.from(meta));
        }
        if (url.endsWith("/objhash")) return bufferResponse(zlib.gzipSync(obj));
        if (url.endsWith("/mtlhash")) return bufferResponse(zlib.gzipSync(mtl));
        if (url.endsWith("/texhash")) return bufferResponse(Buffer.from("texture"));
        throw new Error(`Unexpected URL: ${url}`);
    };

    try {
        await withServer({
            downloadsRoot: root,
            fetchWithTimeout,
            maxAssetBytes: 4096,
            // Each decompressed file (160 bytes) fits, but their sum (320) does not.
            maxAvatarBytes: 200
        }, async (base) => {
            const response = await fetch(`${base}/api/roblox/download/${USER_ID}`);
            assert.equal(response.status, 413);
        });

        await assert.rejects(
            () => fs.access(path.join(root, USER_ID)),
            /ENOENT/
        );
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("queued download is cancelled only when all coalesced waiters disconnect", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "aae-download-queue-abort-"));
    const limiter = createAdmissionLimiter({
        maxConcurrent: 1,
        maxQueue: 4,
        code: "EDOWNLOADBUSY"
    });
    const firstId = USER_ID;
    const secondId = String(Number(USER_ID) + 1);
    const fetched = [];
    let markFirstStarted;
    const firstStarted = new Promise((resolve) => {
        markFirstStarted = resolve;
    });

    const fetchWithTimeout = (url, options = {}) => {
        fetched.push(url);
        if (url.includes(`userId=${firstId}`)) {
            markFirstStarted();
            return new Promise((resolve, reject) => {
                const rejectAbort = () => {
                    const error = new Error("aborted");
                    error.name = "AbortError";
                    reject(error);
                };
                if (options.signal) {
                    if (options.signal.aborted) {
                        rejectAbort();
                    } else {
                        options.signal.addEventListener("abort", rejectAbort, { once: true });
                    }
                }
            });
        }
        return Promise.reject(new Error("second download should not start"));
    };

    try {
        await withServer({
            downloadsRoot: root,
            downloadLimiter: limiter,
            fetchWithTimeout
        }, async (base) => {
            const acFirst = new AbortController();
            const first = fetch(`${base}/api/roblox/download/${firstId}`, {
                signal: acFirst.signal
            }).catch(() => null);
            await firstStarted;

            const acSecondA = new AbortController();
            const secondA = fetch(`${base}/api/roblox/download/${secondId}`, {
                signal: acSecondA.signal
            }).catch(() => null);
            await waitFor(() => limiter.queued === 1);

            const acSecondB = new AbortController();
            const secondB = fetch(`${base}/api/roblox/download/${secondId}`, {
                signal: acSecondB.signal
            }).catch(() => null);
            await waitFor(() => limiter.queued === 1);

            // One coalesced waiter disconnects: the shared queued download stays.
            acSecondA.abort();
            await secondA;
            await new Promise((resolve) => setTimeout(resolve, 50));
            assert.equal(limiter.queued, 1);

            // The last waiter disconnects: the queued request is removed.
            acSecondB.abort();
            await secondB;
            await waitFor(() => limiter.queued === 0);
            assert.equal(
                fetched.some((url) => url.includes(`userId=${secondId}`)),
                false,
                "queued download must not start after all waiters disconnect"
            );

            acFirst.abort();
            await first;
        });
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});
