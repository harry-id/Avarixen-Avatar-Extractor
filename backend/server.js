// Load backend/.env by explicit path (next to this file, independent of the
// launch cwd) BEFORE requiring anything that reads process.env at require()
// time. Real process environment wins over the file; the file wins over
// built-in defaults. See env.js.
const { loadEnvFile } = require("./env");
const envLoad = loadEnvFile();
if (envLoad.loaded) {
    console.log(
        `[config] loaded ${envLoad.appliedKeys.length} variable(s) from ${envLoad.filePath}`
    );
} else {
    console.log(
        `[config] no env file at ${envLoad.filePath}; using process environment and defaults`
    );
}

// Apply the development preset (NODE_ENV=development only) before any env var
// is read, so its defaults take effect for unset variables. Explicit variables
// always win.
const { applyDevPreset, isLoopbackHost } = require("./dev-preset");
const devPreset = applyDevPreset(process.env);

// Start file logging before anything else logs. Tees console output to a log
// file (ANSI stripped); disable with AAE_LOG_FILE=false.
const { initLogger, flushLogger, closeLogger } = require("./logger");
const logTarget = initLogger();
if (logTarget.enabled) {
    console.log(`[log] file logging enabled: ${logTarget.filePath}`);
}

const express = require("express");
const cors = require("cors");
const { getLang, t } = require("./i18n");
const { fetchAvatar3D } = require("./avatar-metadata");
const { version: APP_VERSION } = require("./package.json");
const { startDownloadsCleanup, isOldBackupOfMissingOutput, ttlToMaxAgeMs } = require("./downloads-cleanup");
const { recoverDownloads } = require("./avatar-downloader");
const { fetchWithTimeout } = require("./fetch-utils");
const { isUserLocked } = require("./user-lock");
const {
    parseNonNegativeNumber,
    parsePositiveNumber,
    resolveTrustProxy,
    resolveHost,
    resolveCorsOrigins,
    resolveDbConfig,
    resolveAuthConfig,
    resolveStorageConfig,
    resolveDownloadsDir
} = require("./config");
const { getClientIp } = require("./client-identity");
const { createFixedWindowLimiter, isStrictAuthRequest } = require("./rate-limit");
const {
    createAuthRouter,
    createAccountRouter,
    createPublicUserHandler,
    createProvidersHandler,
    parseCookies,
    hashSessionToken
} = require("./auth");
const {
    createCommunityAssetsRouter,
    createUserAssetsHandler
} = require("./assets");

const app = express();
const PORT = process.env.PORT || process.env.SERVER_PORT || 1194;
const HOST = resolveHost(process.env.HOST);
const isProduction = process.env.NODE_ENV === "production";

// Development preset banner: one clear block listing what was set and skipped.
if (devPreset.active) {
    const setList = Object.entries(devPreset.set)
        .map(([key, value]) => `${key}=${value}`)
        .join(", ");
    console.log("[dev-preset] DEVELOPMENT PRESET ACTIVE (NODE_ENV=development)");
    if (setList) {
        console.log(`[dev-preset]   set: ${setList}`);
    }
    if (devPreset.skipped.length) {
        console.log(`[dev-preset]   skipped (explicitly set): ${devPreset.skipped.join(", ")}`);
    }
    const host = String(process.env.HOST || "").trim().toLowerCase();
    if (!isLoopbackHost(host)) {
        console.warn(
            `[dev-preset]   WARNING: HOST=${process.env.HOST} is not loopback. ` +
            "The development preset is active and this server may be reachable from the network."
        );
    }
}

// Safe defaults: the cache is finite even when the environment forgets to set
// a quota, and downloads stop before the filesystem becomes critically full.
const DEFAULT_DOWNLOADS_MAX_BYTES = 5 * 1024 * 1024 * 1024;
const DEFAULT_MIN_FREE_DISK_BYTES = 512 * 1024 * 1024;

// Keep Express's default error handler from exposing stack traces when the
// deployment does not set NODE_ENV explicitly.
if (!process.env.NODE_ENV) {
    app.set("env", "production");
}

app.disable("x-powered-by");

const corsOrigins = resolveCorsOrigins(process.env.CORS_ORIGINS, {
    production: isProduction
});

if (!corsOrigins.length) {
    console.warn(
        "[cors] CORS_ORIGINS is not set; allowing any origin in development. " +
        "Set explicit origins in production to limit API consumption."
    );
}

// Credentialed CORS: echo only exact allowlisted origins (never "*") and set
// Access-Control-Allow-Credentials for session-cookie auth. In development
// without CORS_ORIGINS, any requesting origin is echoed (still never "*").
app.use(
    cors({
        origin(origin, callback) {
            if (!origin) {
                return callback(null, true);
            }
            if (corsOrigins.length) {
                return callback(null, corsOrigins.includes(origin) ? origin : false);
            }
            if (isProduction) {
                return callback(null, false);
            }
            return callback(null, origin);
        },
        credentials: true,
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        maxAge: 86400
    })
);

const dbConfig = resolveDbConfig(process.env);
const authConfig = resolveAuthConfig(process.env, {
    production: isProduction,
    dbConfig
});
const storageConfig = resolveStorageConfig(process.env);

console.log(
    `[config] auth: enabled=${authConfig.enabled} available=${authConfig.available} ` +
    `dbConfigured=${dbConfig.configured} dbPoolSize=${dbConfig.poolSize} ` +
    `authRate=${authConfig.rateLimitMax}/${authConfig.rateLimitWindowMs}ms ` +
    `accountRate=${authConfig.accountRateLimitMax}/${authConfig.accountRateLimitWindowMs}ms ` +
    `passkeys=${authConfig.webauthnEnabled} discord=${authConfig.discordEnabled}`
);

// ---------------------------------------------------------------------------
// Accounts / auth (MySQL-backed when configured, 503 otherwise).
//
// All database access lives in backend/db/* and backend/auth.js. The pool is
// created lazily at startup (mysql2 does not connect until the first query) and
// only when auth + DB are both configured, so stateless deployments and tests
// never touch MySQL. Initialized before the /api middleware chain so API key
// resolution on /api/roblox/* can share the same repository.
// ---------------------------------------------------------------------------
let authPool = null;
let authRepository = null;
if (authConfig.available || (dbConfig.configured && dbConfig.autoMigrate)) {
    const { createPool } = require("./db/pool");
    authPool = createPool(dbConfig);
    if (authConfig.available) {
        const { createMysqlRepository } = require("./db/repository");
        authRepository = createMysqlRepository(authPool);
    }
}

const { createStorage } = require("./storage");
const { createSiteSettingsService, createMaintenanceMiddleware } = require("./site-settings");
const siteSettings = createSiteSettingsService({
    repository: authRepository,
    log: (...args) => console.error(...args)
});
const { createMediaService, createMediaRouter } = require("./media");
const mediaStorage = createStorage(storageConfig);
const mediaService = createMediaService({
    repository: authRepository,
    config: authConfig,
    storageConfig,
    storage: mediaStorage,
    log: (...args) => console.error(...args)
});
if (authRepository) {
    mediaService.startMaintenance();
}

if (authRepository && typeof authRepository.deleteExpiredChallenges === "function") {
    const pruneChallenges = () => {
        authRepository.deleteExpiredChallenges(new Date()).catch(() => {});
    };
    pruneChallenges();
    const challengePruneTimer = setInterval(pruneChallenges, 10 * 60 * 1000);
    if (typeof challengePruneTimer.unref === "function") {
        challengePruneTimer.unref();
    }
}

app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    next();
});

app.use(express.json({ limit: "16kb" }));

// Public site controls status (lightweight, no internal counts or secrets).
app.get("/api/site/status", async (req, res) => {
    try {
        const snapshot = await siteSettings.getSnapshot();
        return res.json(snapshot);
    } catch {
        return res.json({
            registrationsPaused: false,
            apiKeysFrozen: false,
            uploadsPaused: false,
            queuesPaused: false,
            maintenanceMode: false,
            announcement: { enabled: false, level: "info", message: "" }
        });
    }
});

// Resolve an optional session user for site-control middleware (maintenance
// mode needs to let admins continue working without forcing auth on reads).
app.use("/api", async (req, res, next) => {
    if (!authRepository || !authConfig.available) {
        return next();
    }
    try {
        const cookies = parseCookies(req.headers.cookie);
        const rawToken = cookies[authConfig.sessionCookieName || "aae_session"];
        if (!rawToken) {
            return next();
        }
        const sessionId = hashSessionToken(rawToken);
        const found = await authRepository.findSessionWithUser(sessionId);
        if (!found || !found.session || !found.user) {
            return next();
        }
        const expiresAt = new Date(found.session.expiresAt).getTime();
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
            return next();
        }
        if (found.user.status !== "active") {
            return next();
        }
        req.siteUser = found.user;
    } catch {
        // Best-effort only; routers perform their own session validation.
    }
    return next();
});

// Maintenance mode blocks non-admin mutations while keeping health, site
// status, login/logout, reads, and admin actions available.
app.use("/api", createMaintenanceMiddleware(siteSettings));

// Set TRUST_PROXY (e.g. "1", a proxy CIDR list, or "cloudflare") when the API
// runs behind a reverse proxy. TRUST_PROXY=true is rejected in production and
// downgraded to socket addresses elsewhere; it trusts arbitrary forwarding
// headers and therefore cannot be used for rate limiting.
const clientIdentity = resolveTrustProxy(process.env.TRUST_PROXY, {
    production: isProduction
});

if (clientIdentity.warning) {
    console.warn(`[proxy] ${clientIdentity.warning}`);
}

if (clientIdentity.apply) {
    try {
        app.set("trust proxy", clientIdentity.value);
    } catch (error) {
        throw new Error(`Invalid TRUST_PROXY configuration: ${error.message}`);
    }
}

// Request logging: colored, fixed-width lines. Set LOG_REQUESTS=false to
// disable, or LOG_REQUESTS=verbose to also log request bodies and user agents.
const logRequests = process.env.LOG_REQUESTS !== "false";
const logVerbose = process.env.LOG_REQUESTS === "verbose" && !isProduction;

const LOG_RESET = "\x1b[0m";
const LOG_DIM = "\x1b[2m";
const LOG_GREEN = "\x1b[32m";

function logTimestamp(date) {
    const pad = (value) => String(value).padStart(2, "0");
    return (
        `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} - ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    );
}

function logDuration(ms) {
    if (ms < 1) return `${(ms * 1000).toFixed(3)}µs`;
    if (ms < 1000) return `${ms.toFixed(2)}ms`;
    return `${(ms / 1000).toFixed(2)}s`;
}

function logMethodColor(method) {
    switch (method) {
        case "GET": return "\x1b[34m";
        case "POST": return "\x1b[36m";
        case "PUT": return "\x1b[33m";
        case "DELETE": return "\x1b[31m";
        case "PATCH": return "\x1b[32m";
        case "HEAD": return "\x1b[35m";
        case "OPTIONS": return "\x1b[37m";
        default: return LOG_RESET;
    }
}

if (logRequests) {
    app.use((req, res, next) => {
        const start = process.hrtime.bigint();
        const ip = getClientIp(req, clientIdentity.mode) || "-";

        if (logVerbose) {
            const ua = req.get("user-agent") || "-";
            const body = req.body && Object.keys(req.body).length
                ? ` body=${JSON.stringify(req.body)}`
                : "";
            console.log(
                `${LOG_GREEN}[AAE]${LOG_RESET} ${LOG_DIM}[req]${LOG_RESET} ` +
                `${logMethodColor(req.method)}${req.method}${LOG_RESET} ` +
                `${req.originalUrl} ua="${ua}"${body}`
            );
        }

        res.on("finish", () => {
            // Routine access logs stay quiet for successful health probes
            // (uptime monitors); failed health checks are still logged.
            const isSuccessfulHealth =
                req.method === "GET" &&
                req.originalUrl === "/api/health" &&
                res.statusCode >= 200 &&
                res.statusCode < 300;

            if (isSuccessfulHealth) {
                return;
            }

            const ms = Number(process.hrtime.bigint() - start) / 1e6;
            const statusColor =
                res.statusCode >= 500 ? "\x1b[31m" :
                res.statusCode >= 400 ? "\x1b[33m" :
                res.statusCode >= 300 ? "\x1b[36m" :
                "\x1b[32m";
            const latency = logDuration(ms).padStart(8);
            const ipPadded = ip.padStart(15);
            const method = req.method.padEnd(7);

            console.log(
                `${LOG_GREEN}[AAE]${LOG_RESET} ${LOG_DIM}${logTimestamp(new Date())}${LOG_RESET} | ` +
                `${statusColor}${res.statusCode}${LOG_RESET} | ` +
                `${LOG_DIM}${latency}${LOG_RESET} | ` +
                `${LOG_DIM}${ipPadded}${LOG_RESET} | ` +
                `${logMethodColor(req.method)}${method}${LOG_RESET}  "${req.originalUrl}"`
            );
        });

        next();
    });
    console.log(`[log] request logging enabled${logVerbose ? " (verbose)" : ""}`);
} else {
    console.log("[log] request logging disabled");
}

// Serve cached avatar files (OBJ/MTL/textures) for the 3D preview and the
// client-side OBJ download. In production this lets the GitHub Pages frontend
// load assets from the API origin (api.harrycore.web.id).
const downloadsDir = resolveDownloadsDir(process.env);

// Revalidate assets (no-cache) so re-downloaded avatars aren't served stale;
// short max-age keeps repeat loads fast.
app.use(
    "/assets",
    express.static(downloadsDir, {
        etag: true,
        lastModified: true,
        maxAge: "5m",
        setHeaders(res) {
            res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
        }
    })
);

// Delete cached avatars older than DOWNLOADS_TTL_HOURS (default 24h) so the
// cache does not grow without bound. Set 0 to disable the age sweep. The timer
// is unref'd, so it never keeps the process alive on its own.
const downloadsTtlHours = parseNonNegativeNumber(process.env.DOWNLOADS_TTL_HOURS, 24);
const downloadsMaxBytes = parseNonNegativeNumber(
    process.env.DOWNLOADS_MAX_BYTES,
    DEFAULT_DOWNLOADS_MAX_BYTES
);
const minFreeDiskBytes = parseNonNegativeNumber(
    process.env.MIN_FREE_DISK_BYTES,
    DEFAULT_MIN_FREE_DISK_BYTES
);
// Minimum age (ms) before the quota sweep may evict an entry. Recently-read
// avatars (touched by parts/convert) are protected below this age; if the quota
// cannot be met without evicting them, the new download fails with 507 instead.
const downloadsMinAgeMs = parseNonNegativeNumber(
    process.env.DOWNLOADS_MIN_AGE_MS,
    5 * 60 * 1000
);
// Recover any cache left in a half-committed state by a crash between the two
// commit renames (output -> .old-<userId>-<ts>, then staging -> output). Runs
// synchronously before the server listens and before the first cleanup sweep so
// a backup whose output is missing is restored rather than aged out.
recoverDownloads(downloadsDir, { log: (message) => console.log(message) });

const downloadsCleanup = startDownloadsCleanup({
    dir: downloadsDir,
    maxAgeMs: ttlToMaxAgeMs(downloadsTtlHours),
    maxBytes: downloadsMaxBytes,
    minAgeMs: downloadsMinAgeMs,
    // Never delete a user's cache (or its staging/backup directory) while a
    // download/conversion for that user is in progress, and never age-sweep a
    // backup whose live output is missing (crash recovery restores it first).
    shouldSkip: (fullPath, name) => {
        if (isUserLocked(name)) {
            return true;
        }

        const match = /^\.(?:stage|old)-(\d+)-/.exec(name);
        if (match && isUserLocked(match[1])) {
            return true;
        }

        return isOldBackupOfMissingOutput(downloadsDir, name);
    }
});

const rateWindowMs = parsePositiveNumber(
    process.env.RATE_LIMIT_WINDOW_MS,
    60_000
);
const rateMax = parsePositiveNumber(process.env.RATE_LIMIT_MAX, 60);
const rateBuckets = new Map();

// API responses are user/avatar-specific and some are downloads: never let an
// intermediary cache them.
app.use("/api", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
});

// Optional API key resolution for /api/roblox/*. Mounted before the anonymous
// IP rate limiter and the worker/IP guard so:
//   - invalid/revoked/expired keys fail closed with 401 (never guest fallback),
//   - valid keys use their own per-key bucket instead of the anonymous IP limit,
//   - the guard can allow a valid key to bypass BLOCK_CF_WORKERS.
const { createApiKeyAuth } = require("./api-keys");
const apiKeyAuth = createApiKeyAuth({
    repository: authRepository,
    config: authConfig,
    siteSettings,
    log: (...args) => console.error(...args)
});
app.use("/api/roblox", (req, res, next) => {
    if (req.method === "OPTIONS") {
        return next();
    }
    return apiKeyAuth.resolve(req, res, next);
});
app.use("/api/roblox", apiKeyAuth.reject);

// Drop expired buckets so the map cannot grow without bound.
const ratePruneTimer = setInterval(() => {
    const now = Date.now();
    for (const [ip, bucket] of rateBuckets) {
        if (now > bucket.resetAt) {
            rateBuckets.delete(ip);
        }
    }
}, rateWindowMs);

ratePruneTimer.unref();

app.use("/api", (req, res, next) => {
    if (req.method === "OPTIONS") {
        return next();
    }

    // Health probes must never be rate limited: uptime monitors and the
    // frontend status badge poll /api/health frequently from one IP.
    if (req.path === "/health") {
        return next();
    }

    // Valid API keys are governed by their own per-key rate limit instead of
    // the anonymous per-IP bucket.
    if (req.apiKey) {
        return next();
    }

    const lang = getLang(req);
    const now = Date.now();
    const ip = getClientIp(req, clientIdentity.mode) || "unknown";
    const bucket = rateBuckets.get(ip);

    if (!bucket || now > bucket.resetAt) {
        rateBuckets.set(ip, { count: 1, resetAt: now + rateWindowMs });
        return next();
    }

    bucket.count += 1;
    if (bucket.count > rateMax) {
        const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
        res.set("Retry-After", String(retryAfter));
        return res.status(429).json({
            success: false,
            // Machine-readable source: this is AAE's own limiter, never an
            // upstream Roblox 429 (those surface as 502 upstream failures).
            code: "rate_limited",
            message: t(lang, "rate_limited")
        });
    }

    next();
});

// Stricter per-IP limit for the expensive download route, applied on top of the
// global limiter above. Same client-IP key (getClientIp) so it behaves the same
// behind a proxy. Window and max are env-configurable with safe defaults.
const downloadRateWindowMs = parsePositiveNumber(
    process.env.DOWNLOAD_RATE_LIMIT_WINDOW_MS,
    60_000
);
const downloadRateMax = parsePositiveNumber(
    process.env.DOWNLOAD_RATE_LIMIT_MAX,
    10
);
// Log the effective tuning values (post .env-file, preset, and parse
// fallbacks) so a value that did not take effect is visible at startup
// instead of silently rate-limiting at defaults. Values only, no secrets.
console.log(
    `[config] rate limits: RATE_LIMIT_MAX=${rateMax}/${rateWindowMs}ms, ` +
    `DOWNLOAD_RATE_LIMIT_MAX=${downloadRateMax}/${downloadRateWindowMs}ms (per client IP)`
);
const downloadRateBuckets = new Map();

const downloadRatePruneTimer = setInterval(() => {
    const now = Date.now();
    for (const [ip, bucket] of downloadRateBuckets) {
        if (now > bucket.resetAt) {
            downloadRateBuckets.delete(ip);
        }
    }
}, downloadRateWindowMs);
downloadRatePruneTimer.unref();

app.use("/api/roblox/download", (req, res, next) => {
    if (req.method === "OPTIONS") {
        return next();
    }

    // Valid API keys use their per-key limit instead of the anonymous IP limit.
    if (req.apiKey) {
        return next();
    }

    const lang = getLang(req);
    const now = Date.now();
    const ip = getClientIp(req, clientIdentity.mode) || "unknown";
    const bucket = downloadRateBuckets.get(ip);

    if (!bucket || now > bucket.resetAt) {
        downloadRateBuckets.set(ip, {
            count: 1,
            resetAt: now + downloadRateWindowMs
        });
        return next();
    }

    bucket.count += 1;
    if (bucket.count > downloadRateMax) {
        const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
        res.set("Retry-After", String(retryAfter));
        return res.status(429).json({
            success: false,
            code: "download_rate_limited",
            message: t(lang, "download.rate_limited")
        });
    }

    next();
});

// ---------------------------------------------------------------------------
// Worker / IP guard middleware for /api/roblox.
//
// Blocks Cloudflare Worker requests (cf-worker header) and requests from IPs
// listed in BLOCKED_IPS, with optional trace-only logging. Defaults are off
// / empty so existing self-hosters and tests are unaffected. Registered
// before every /api/roblox route module so download/convert/parts are covered.
// ---------------------------------------------------------------------------
const { createWorkerGuard } = require("./worker-guard");
const blockCfWorkers = process.env.BLOCK_CF_WORKERS === "1" || /^(true|yes)$/i.test(
    String(process.env.BLOCK_CF_WORKERS || "")
);
const traceBlockedRequests =
    process.env.TRACE_BLOCKED_REQUESTS !== "false"; // default on

app.use(
    "/api/roblox",
    createWorkerGuard({
        blockCfWorkers,
        traceBlockedRequests,
        blockedIps: process.env.BLOCKED_IPS,
        getClientIp: (req) => getClientIp(req, clientIdentity.mode) || "",
        guardMessage: (req) => t(getLang(req), "guard.blocked")
    })
);

// Aggregated public profile lookup. Mounted after the rate limiter and the
// worker/IP guard above so both cover /api/roblox/profile/:userId automatically.
const profileService = require("./user-profile")(app, { fetchWithTimeout });

function getApiKey() {
    const apiKey = process.env.ROBLOX_API_KEY;
    if (!apiKey || apiKey === "your_roblox_api_key_here") {
        return null;
    }
    return apiKey;
}

// Shared worker pool for conversions and worker-backed OBJ/rig analysis.
// Created on boot and closed on shutdown.
const { getSharedPool } = require("./worker/shared-pool");
const conversionPool = getSharedPool();

require("./avatar-downloader")(app, {
    fetchWithTimeout,
    getApiKey,
    downloadsMaxBytes,
    downloadsMinAgeMs,
    minFreeDiskBytes,
    downloadsRoot: downloadsDir,
    pool: conversionPool
});

require("./convert")(app, { pool: conversionPool, downloadsDir });

app.get("/", (req, res) => {
    res.json({
        status: "online",
        name: "Avarixen Avatar Extractor",
        version: APP_VERSION
    });
});

// Lightweight health probe used by the frontend status badge.
app.get("/api/health", (req, res) => {
    res.json({ status: "online", version: APP_VERSION });
});

const authRateWindowMs = parsePositiveNumber(
    process.env.AUTH_RATE_LIMIT_WINDOW_MS,
    authConfig.rateLimitWindowMs
);
const authRateMax = parsePositiveNumber(
    process.env.AUTH_RATE_LIMIT_MAX,
    authConfig.rateLimitMax
);
const accountRateWindowMs = parsePositiveNumber(
    process.env.ACCOUNT_RATE_LIMIT_WINDOW_MS,
    authConfig.accountRateLimitWindowMs
);
const accountRateMax = parsePositiveNumber(
    process.env.ACCOUNT_RATE_LIMIT_MAX,
    authConfig.accountRateLimitMax
);

// Strict per-IP limiter ONLY on credential/abuse-sensitive endpoints. Normal
// authenticated account endpoints use the generous per-account limiter inside
// createAccountRouter instead.
const strictAuthRateLimiter = createFixedWindowLimiter({
    max: authRateMax,
    windowMs: authRateWindowMs,
    keyFn: (req) => getClientIp(req, clientIdentity.mode) || "unknown",
    skip: (req) => !authConfig.available || !isStrictAuthRequest(req),
    onLimit: (req) => ({
        status: 429,
        body: {
            success: false,
            code: "auth_rate_limited",
            message: t(getLang(req), "auth.rate_limited")
        }
    })
});
app.use(strictAuthRateLimiter);

// Provider discovery must work even when auth is disabled so the frontend can
// hide unavailable login options without throwing.
app.get("/api/auth/providers", createProvidersHandler({ config: authConfig }));

// Media serving (avatars + approved/pending models). Never uses express.static.
app.use(
    "/api/media",
    createMediaRouter({ service: mediaService })
);

app.use(
    "/api/auth",
    createAuthRouter({
        repository: authRepository,
        config: authConfig,
        corsOrigins,
        production: isProduction,
        siteSettings,
        getClientIp,
        clientIdentityMode: clientIdentity.mode,
        log: (...args) => console.error(...args)
    })
);

app.use(
    "/api/account",
    createAccountRouter({
        repository: authRepository,
        config: authConfig,
        corsOrigins,
        production: isProduction,
        getClientIp,
        clientIdentityMode: clientIdentity.mode,
        accountRateLimitMax: accountRateMax,
        accountRateLimitWindowMs: accountRateWindowMs,
        mediaService,
        storage: mediaStorage,
        storageConfig,
        siteSettings,
        log: (...args) => console.error(...args)
    })
);

// Public community assets (guest-accessible reads + authenticated like toggle).
app.use(
    "/api/community",
    createCommunityAssetsRouter({
        repository: authRepository,
        config: authConfig,
        corsOrigins,
        production: isProduction,
        getClientIp,
        clientIdentityMode: clientIdentity.mode,
        accountRateLimitMax: accountRateMax,
        accountRateLimitWindowMs: accountRateWindowMs,
        mediaService,
        storage: mediaStorage,
        storageConfig,
        log: (...args) => console.error(...args)
    })
);

app.get(
    "/api/users/:username/assets",
    createUserAssetsHandler({
        repository: authRepository,
        config: authConfig,
        log: (...args) => console.error(...args)
    })
);

app.get(
    "/api/users/:username",
    createPublicUserHandler({
        repository: authRepository,
        config: authConfig,
        log: (...args) => console.error(...args)
    })
);

// Admin API (session + role=admin gated inside the router).
const { createAdminRouter } = require("./admin");
function getRuntimeQueueStats() {
    const queues = (app.locals && app.locals.aaeQueues) || {};
    const resolved = {};
    for (const [name, getter] of Object.entries(queues)) {
        resolved[name] = typeof getter === "function" ? getter() : getter;
    }
    return resolved;
}

app.use(
    "/api/admin",
    createAdminRouter({
        repository: authRepository,
        config: authConfig,
        corsOrigins,
        production: isProduction,
        mediaService,
        storage: mediaStorage,
        storageConfig,
        siteSettings,
        downloadsDir,
        log: (...args) => console.error(...args),
        runtime: {
            profileService,
            conversionPool,
            queues: getRuntimeQueueStats
        }
    })
);

app.post("/api/roblox/user", async (req, res) => {
    const lang = getLang(req);

    try {
        const query = typeof req.body?.username === "string" ? req.body.username.trim() : "";

        if (!query) {
            return res.status(400).json({
                success: false,
                message: t(lang, "user.empty")
            });
        }

        // A numeric query is a Roblox user ID; look it up directly.
        if (/^\d+$/.test(query)) {
            const idResponse = await fetchWithTimeout(
                `https://users.roblox.com/v1/users/${encodeURIComponent(query)}`,
                { headers: { "Content-Type": "application/json" } }
            );

            if (!idResponse.ok) {
                return res.status(idResponse.status === 404 ? 404 : 502).json({
                    success: false,
                    message: t(
                        lang,
                        idResponse.status === 404 ? "user.not_found" : "user.upstream_failed"
                    )
                });
            }

            const account = await idResponse.json();

            if (!account || !account.id) {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "user.not_found")
                });
            }

            return res.json({
                success: true,
                user: {
                    id: account.id,
                    username: account.name,
                    displayName: account.displayName
                }
            });
        }

        if (query.length > 20) {
            return res.status(400).json({
                success: false,
                message: t(lang, "user.invalid")
            });
        }

        const response = await fetchWithTimeout(
            "https://users.roblox.com/v1/usernames/users",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    usernames: [query],
                    excludeBannedUsers: true
                })
            }
        );

        if (!response.ok) {
            return res.status(502).json({
                success: false,
                message: t(lang, "user.upstream_failed")
            });
        }

        const result = await response.json();

        if (!Array.isArray(result.data) || result.data.length === 0) {
            return res.status(404).json({
                success: false,
                message: t(lang, "user.not_found")
            });
        }

        const user = result.data[0];

        res.json({
            success: true,
            user: {
                id: user.id,
                username: user.name,
                displayName: user.displayName
            }
        });

    } catch (error) {
        console.error("Roblox user lookup failed:", error);
        const isTimeout = error && error.name === "AbortError";
        res.status(isTimeout ? 504 : 500).json({
            success: false,
            message: isTimeout
                ? t(lang, "user.timeout")
                : t(lang, "user.lookup_failed")
        });
    }
});

app.get("/api/roblox/avatar/:userId", async (req, res) => {
    const lang = getLang(req);

    try {
        const { userId } = req.params;

        if (!/^\d+$/.test(userId)) {
            return res.status(400).json({
                success: false,
                message: t(lang, "avatar.invalid_user_id")
            });
        }

        const apiKey = getApiKey();

        if (!apiKey) {
            return res.status(500).json({
                success: false,
                message: t(lang, "avatar.not_configured")
            });
        }

        const metadata = await fetchAvatar3D(
            fetchWithTimeout,
            apiKey,
            userId
        );

        if (!metadata.ok) {
            console.error(
                "Roblox avatar API failed:",
                metadata.status,
                `after ${metadata.attempts} attempt(s)`
            );
            return res.status(502).json({
                success: false,
                message: t(lang, "avatar.upstream_failed")
            });
        }

        res.json({
            success: true,
            avatar: metadata.result
        });

    } catch (error) {
        console.error("Avatar metadata request failed:", error);
        const isTimeout = error && error.name === "AbortError";
        res.status(isTimeout ? 504 : 500).json({
            success: false,
            message: isTimeout
                ? t(lang, "avatar.timeout")
                : t(lang, "avatar.failed")
        });
    }
});

// JSON 404 for unknown API routes (the frontend expects the API error shape).
app.use("/api", (req, res) => {
    res.status(404).json({
        success: false,
        message: t(getLang(req), "error.not_found")
    });
});

// Final error handler: never expose stack traces or internals to clients.
app.use((error, req, res, next) => {
    console.error("Unhandled request error:", error);

    if (res.headersSent) {
        return next(error);
    }

    const status =
        error && Number.isInteger(error.status) && error.status >= 400 && error.status < 600
            ? error.status
            : 500;
    const key = status >= 500 ? "error.internal" : "error.bad_request";

    res.status(status).json({
        success: false,
        message: t(getLang(req), key)
    });
});

let server = null;

function startListening() {
    const instance = app.listen(PORT, HOST);
    server = instance;

    // Bound slow/incomplete clients so a few stalled connections cannot hold
    // resources indefinitely. Outbound Roblox/CDN requests have their own limits.
    instance.requestTimeout = parsePositiveNumber(
        process.env.REQUEST_TIMEOUT_MS,
        120_000
    );
    instance.headersTimeout = parsePositiveNumber(
        process.env.HEADERS_TIMEOUT_MS,
        30_000
    );
    instance.keepAliveTimeout = parsePositiveNumber(
        process.env.KEEP_ALIVE_TIMEOUT_MS,
        65_000
    );

    instance.on("listening", () => {
        console.log(`AAE Server running at http://${HOST}:${PORT}`);
    });

    instance.on("error", (error) => {
        if (error.code === "EADDRINUSE") {
            console.error(
                `AAE Server failed: port ${PORT} is already in use. ` +
                `Stop the process using it (or set PORT to a free port) and try again.`
            );
        } else {
            console.error("AAE Server failed to start:", error.message);
        }

        process.exit(1);
    });
}

async function start() {
    if (authPool && dbConfig.autoMigrate) {
        try {
            const { runMigrations } = require("./db/migrate");
            const result = await runMigrations(authPool, {
                log: (message) => console.log(message)
            });
            console.log(
                `[migrate] startup auto-migration complete (${result.newlyApplied.length} applied)`
            );
        } catch (error) {
            console.error(
                "Startup auto-migration failed:",
                error && error.message ? error.message : error
            );
            process.exit(1);
            return;
        }
    }

    startListening();
}

start();

let shuttingDown = false;
let finalizingShutdown = false;

async function finalizeShutdown() {
    if (finalizingShutdown) {
        return;
    }
    finalizingShutdown = true;

    if (authPool) {
        try {
            await authPool.end();
        } catch (error) {
            console.error("Error closing auth database pool:", error && error.message);
        }
    }

    try {
        await flushLogger();
        await closeLogger();
    } catch (error) {
        // Logging cleanup is best-effort; still exit promptly.
        try {
            process.stderr.write(`Logger shutdown failed: ${error && error.message}\n`);
        } catch {
            // ignore
        }
    }

    process.exit(0);
}

function shutdown(signal) {
    if (shuttingDown) {
        return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down...`);

    downloadsCleanup.stop();

    // Stop the conversion pool: reject in-flight/pending runs and terminate
    // workers. This is synchronous and bounded, so it stays well inside the
    // 10s force-exit window below.
    try {
        conversionPool.close();
    } catch (error) {
        console.error("Error closing conversion pool:", error);
    }

    if (server) {
        server.close(() => {
            finalizeShutdown();
        });
    } else {
        finalizeShutdown();
    }

    // Do not hang forever if keep-alive connections stay open.
    setTimeout(() => {
        finalizeShutdown();
    }, 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
