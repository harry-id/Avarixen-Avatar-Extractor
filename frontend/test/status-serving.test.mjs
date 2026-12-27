import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FRONTEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOST = "127.0.0.1";
const PORT = 4598;
const BASE = `http://127.0.0.1:${PORT}`;

const FRONTEND_MODULES = [
    {
        url: "/status.mjs",
        expects: ["export function isStatusBusyKey", "export function isStatusErrorKey"]
    },
    {
        url: "/format-support.mjs",
        expects: ["export const FORMAT_OPTION_SUPPORT", "export function isFormatOptionSupported"]
    },
    {
        url: "/naming.mjs",
        expects: [
            "export const DEFAULT_OBJ_ASSET_FILES",
            "export function resolveAssetFiles",
            "export function sanitizeExportName",
            "export function objMtlFileNames",
            "export function zipEntryName"
        ]
    },
    {
        url: "/convert-params.mjs",
        expects: ["export function buildConversionParams"]
    }
];

function startFrontendServer() {
    const child = spawn(process.execPath, ["server.js"], {
        cwd: FRONTEND_DIR,
        env: { ...process.env, PORT: String(PORT) },
        stdio: ["ignore", "ignore", "ignore"]
    });

    return child;
}

async function waitForServer(url, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    let lastError;

    while (Date.now() < deadline) {
        try {
            const res = await fetch(url);
            if (res.status) {
                return res;
            }
        } catch (error) {
            lastError = error;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }

    throw new Error(`frontend server did not become ready: ${lastError}`);
}

test("frontend serving exposes the extracted frontend modules and keeps the UI routes intact", async () => {
    const child = startFrontendServer();
    const rootRes = await waitForServer(`${BASE}/`);

    try {
        for (const mod of FRONTEND_MODULES) {
            const moduleRes = await waitForServer(`${BASE}${mod.url}`);

            assert.equal(moduleRes.status, 200, `expected module ${mod.url} to be served`);
            assert.match(moduleRes.headers.get("content-type") || "", /javascript/);

            const body = await moduleRes.text();

            for (const expected of mod.expects) {
                assert.match(body, new RegExp(expected), `expected module ${mod.url} to contain ${expected}`);
            }
        }

        assert.equal(rootRes.status, 200);

        const csp = rootRes.headers.get("content-security-policy") || "";
        assert.match(csp, /default-src 'self'/);
        assert.match(csp, /script-src 'self' 'unsafe-inline' https:\/\/cdn\.jsdelivr\.net/);
        assert.match(csp, /img-src 'self' data: blob: https: http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\*/);
        assert.match(csp, /connect-src 'self' https: http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\*/);

        const cssRes = await fetch(`${BASE}/styles.css`);
        assert.equal(cssRes.status, 200);
        assert.match(cssRes.headers.get("cache-control") || "", /public, max-age=\d+/);
        assert.match(cssRes.headers.get("content-security-policy") || "", /default-src 'self'/);

        const jsRes = await fetch(`${BASE}/app.js`);
        assert.equal(jsRes.status, 200);
        assert.match(jsRes.headers.get("cache-control") || "", /public, max-age=\d+/);

        const moduleRes = await fetch(`${BASE}/status.mjs`);
        assert.equal(moduleRes.status, 200);
        assert.match(moduleRes.headers.get("cache-control") || "", /public, max-age=\d+/);

        const robotsRes = await fetch(`${BASE}/robots.txt`);
        assert.equal(robotsRes.status, 200);
        assert.match(robotsRes.headers.get("content-type") || "", /text\/plain/);
        assert.match(await robotsRes.text(), /User-agent:/);

        const sitemapRes = await fetch(`${BASE}/sitemap.xml`);
        assert.equal(sitemapRes.status, 200);
        assert.match(sitemapRes.headers.get("content-type") || "", /xml/);
        assert.match(await sitemapRes.text(), /<urlset/);

        // Nested account route falls back to index.html and references
        // root-relative assets so /u/:username loads without 404s.
        const accountRoute = await fetch(`${BASE}/u/demo`);
        assert.equal(accountRoute.status, 200);
        assert.match(accountRoute.headers.get("content-type") || "", /text\/html/);
        const accountHtml = await accountRoute.text();
        assert.match(accountHtml, /href="\/styles\.css"/);
        assert.match(accountHtml, /src="\/app\.js"/);
        assert.doesNotMatch(accountHtml, /href="\.\/styles\.css"/);
        assert.doesNotMatch(accountHtml, /src="\.\/app\.js"/);

        const forbidden = await fetch(`${BASE}/server.js`);
        assert.equal(forbidden.status, 404);

        const forbiddenPackage = await fetch(`${BASE}/package.json`);
        assert.equal(forbiddenPackage.status, 404);

        const assets = await fetch(`${BASE}/assets/12345/avatar.obj`);
        assert.equal(assets.status, 404);
    } finally {
        await new Promise((resolve, reject) => {
            child.once("exit", (code) => resolve(code));
            child.kill("SIGTERM");
        });
    }
});
