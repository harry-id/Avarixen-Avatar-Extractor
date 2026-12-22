"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const {
    fetchWithTimeout,
    isTimeoutError,
    readJsonLimited,
    ResponseBodyTooLargeError
} = require("../fetch-utils");

function listen(server) {
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve(`http://127.0.0.1:${server.address().port}`);
        });
    });
}

test("fetchWithTimeout returns a normal response body", async () => {
    const server = http.createServer((req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true }));
    });

    const base = await listen(server);

    try {
        // Generous timeout: this only checks a normal body is returned, and a
        // local request can exceed a tight limit when the suite runs test files
        // in parallel under CPU contention.
        const response = await fetchWithTimeout(`${base}/fast`, {}, 5000);
        assert.deepEqual(await response.json(), { ok: true });
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
});

test("fetchWithTimeout aborts while the response body is still streaming", async () => {
    const server = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        // Send headers and a partial body but never finish. The old helper
        // cleared its timer after headers, so this could hang forever.
        res.write('{"partial":');
    });

    const base = await listen(server);

    try {
        const response = await fetchWithTimeout(`${base}/stall`, {}, 500);
        const started = Date.now();

        await assert.rejects(
            () => response.text(),
            (error) => error.name === "AbortError" && isTimeoutError(error)
        );

        assert.ok(Date.now() - started < 2000, "body read was aborted promptly");
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
});

test("readJsonLimited parses normal JSON and rejects oversized streaming bodies", async () => {
    const server = http.createServer((req, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/large") {
            res.end(JSON.stringify({ data: "x".repeat(2048) }));
        } else {
            res.end(JSON.stringify({ ok: true }));
        }
    });

    const base = await listen(server);

    try {
        const okResponse = await fetchWithTimeout(`${base}/small`, {}, 5000);
        assert.deepEqual(await readJsonLimited(okResponse, 1024), { ok: true });

        const largeResponse = await fetchWithTimeout(`${base}/large`, {}, 5000);
        await assert.rejects(
            () => readJsonLimited(largeResponse, 64),
            (error) => error instanceof ResponseBodyTooLargeError || error.code === "ETOOLARGE"
        );
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
});
