const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3001;
const HOST = process.env.HOST || "127.0.0.1";

// Allow the existing jsDelivr ESM imports (three, jszip), the inline
// importmap/WebGL pre-check, and user-configured Custom API Base URLs
// (https, localhost, or loopback on any port).
const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http://localhost:* http://127.0.0.1:*",
    "font-src 'self' data:",
    "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'"
].join("; ");

const STATIC_CACHE_CONTROL = "public, max-age=300, must-revalidate";

function setStaticCache(res, maxAgeSeconds = 300) {
    res.setHeader(
        "Cache-Control",
        maxAgeSeconds === 300
            ? STATIC_CACHE_CONTROL
            : `public, max-age=${maxAgeSeconds}, must-revalidate`
    );
}

app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    next();
});

app.use("/assets", express.static(
path.join(__dirname, "../downloads")
));

// Serve only the UI entry point; do not expose server.js, package files,
// node_modules, or stray files that happen to live in this directory.
app.get(["/", "/index.html"], (req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(__dirname, "index.html"));
});

// SPA fallback for account panel routes (/u/:username) and the admin route.
// index.html references its assets with root-relative URLs so nested routes
// load cleanly.
app.get(["/u/:username", "/admin"], (req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(__dirname, "index.html"));
});

// Search-engine metadata routes are exposed only when the files exist.
const ROBOTS_PATH = path.join(__dirname, "robots.txt");
if (fs.existsSync(ROBOTS_PATH)) {
    app.get("/robots.txt", (req, res) => {
        setStaticCache(res, 3600);
        res.type("text/plain; charset=utf-8").sendFile(ROBOTS_PATH);
    });
}

const SITEMAP_PATH = path.join(__dirname, "sitemap.xml");
if (fs.existsSync(SITEMAP_PATH)) {
    app.get("/sitemap.xml", (req, res) => {
        setStaticCache(res, 3600);
        res.type("application/xml; charset=utf-8").sendFile(SITEMAP_PATH);
    });
}

// Serve the extracted stylesheet and application module with correct MIME types.
app.get("/styles.css", (req, res) => {
    setStaticCache(res);
    res.type("text/css; charset=utf-8").sendFile(path.join(__dirname, "styles.css"));
});

app.get("/app.js", (req, res) => {
    setStaticCache(res);
    res.type("text/javascript; charset=utf-8").sendFile(path.join(__dirname, "app.js"));
});

// Serve the extracted frontend ES modules added during the testability
// extraction (status.mjs, format-support.mjs, naming.mjs, convert-params.mjs)
// so the browser can resolve their relative module imports. Only these exact
// module paths are exposed; no general static-file directory serving.
const FRONTEND_MODULES = [
    "status",
    "format-support",
    "naming",
    "convert-params",
    "i18n",
    "ui-helpers"
];

for (const moduleName of FRONTEND_MODULES) {
    app.get(`/${moduleName}.mjs`, (req, res) => {
        setStaticCache(res);
        res.type("text/javascript").sendFile(path.join(__dirname, `${moduleName}.mjs`));
    });
}

const server = app.listen(PORT, HOST);

server.on("listening", () => {
    console.log(`AAE Frontend running at http://${HOST}:${PORT}`);
});

server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
        console.error(
            `AAE Frontend failed: port ${PORT} is already in use. ` +
            `Stop the process using it (or set PORT to a free port) and try again.`
        );
    } else {
        console.error("AAE Frontend failed to start:", error.message);
    }

    process.exit(1);
});
