"use strict";

const path = require("path");

// Small, dependency-free configuration parsers. Keeping these pure makes the
// edge cases (notably TRUST_PROXY=false) testable without starting a server.

/**
 * Parse the TRUST_PROXY environment value for Express.
 *
 * Returns:
 *   undefined  -> leave Express's default (no proxy trust)
 *   false      -> explicitly do not trust a proxy
 *   number     -> hop count (e.g. "1")
 *   string     -> CIDR / subnet list (e.g. "loopback, 10.0.0.0/8")
 *
 * Previously the literal string "false" reached Express, which treats any
 * string as an IP/CIDR and throws "invalid IP address: false" at startup.
 */
function parseTrustProxy(value) {
    if (value === undefined || value === null) {
        return undefined;
    }

    const raw = String(value).trim();

    if (!raw) {
        return undefined;
    }

    const lower = raw.toLowerCase();

    if (["false", "0", "off", "no", "none"].includes(lower)) {
        return false;
    }

    if (lower === "true") {
        return true;
    }

    if (/^\d+$/.test(raw)) {
        return Number(raw);
    }

    return raw;
}

/**
 * Resolve TRUST_PROXY into a safe runtime mode.
 *
 * `true` trusts every forwarding header from every peer, so it is never safe
 * for a public deployment. In production it fails startup; outside production
 * it is treated as Cloudflare mode (loopback-only CF-Connecting-IP) with a
 * warning.
 *
 * `cloudflare` is the safe Cloudflare Tunnel mode: CF-Connecting-IP is only
 * accepted when the direct TCP peer is loopback (the local cloudflared
 * process), otherwise the socket address is used.
 */
function resolveTrustProxy(value, { production = false } = {}) {
    const parsed = parseTrustProxy(value);

    if (parsed === true) {
        if (production) {
            throw new Error(
                "TRUST_PROXY=true trusts arbitrary X-Forwarded-For headers and is not allowed in production. " +
                "Use TRUST_PROXY=cloudflare for Cloudflare Tunnel, a trusted hop count, or a proxy CIDR list."
            );
        }

        return {
            mode: "cloudflare",
            value: false,
            apply: true,
            warning:
                "TRUST_PROXY=true is unsafe as a general setting; treating it as Cloudflare mode. " +
                "Use TRUST_PROXY=cloudflare explicitly and set NODE_ENV=production."
        };
    }

    if (typeof parsed === "string" && ["cloudflare", "cf", "cf-tunnel"].includes(parsed.toLowerCase())) {
        return { mode: "cloudflare", value: false, apply: true, warning: null };
    }

    if (parsed === undefined) {
        return { mode: "none", value: undefined, apply: false, warning: null };
    }

    return { mode: "express", value: parsed, apply: true, warning: null };
}

/**
 * Bind address. Defaults to loopback so a bare `node server.js` does not
 * accidentally expose the API on every interface. Set HOST=0.0.0.0 explicitly
 * when direct public binding is intended.
 */
function resolveHost(value, fallback = "127.0.0.1") {
    if (value === undefined || value === null || String(value).trim() === "") {
        return fallback;
    }

    const host = String(value).trim();

    if (/[\s/]/.test(host)) {
        throw new Error("HOST must be an address or hostname without spaces or slashes");
    }

    return host;
}

function resolveCorsOrigins(value, { production = false } = {}) {
    const origins = String(value || "")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean);

    if (!origins.length && production) {
        throw new Error(
            "CORS_ORIGINS must be set in production. Wildcard CORS is not allowed for a public deployment."
        );
    }

    if (production && origins.includes("*")) {
        throw new Error("CORS_ORIGINS must not contain '*' in production.");
    }

    return origins;
}


/**
 * Parse a strictly positive number, falling back when the value is missing,
 * non-numeric, or <= 0. Used for TTL-style settings where a negative value
 * would otherwise make the cleanup sweep delete every cached avatar at once.
 */
function parsePositiveNumber(value, fallback) {
    if (value === undefined || value === null || String(value).trim() === "") {
        return fallback;
    }

    const number = Number(value);

    return Number.isFinite(number) && number > 0 ? number : fallback;
}

/**
 * Parse a non-negative number (0 is meaningful, e.g. "no byte quota").
 */
function parseNonNegativeNumber(value, fallback) {
    if (value === undefined || value === null || String(value).trim() === "") {
        return fallback;
    }

    const number = Number(value);

    return Number.isFinite(number) && number >= 0 ? number : fallback;
}

/**
 * Parse a boolean-ish environment value, falling back when the value is
 * missing, empty, non-boolean-like, or unrecognized. Used for opt-in features
 * (e.g. AAE_PROFILE_STAGES) that default to disabled.
 */
function parseBoolean(value, fallback = false) {
    if (value === undefined || value === null) {
        return fallback;
    }

    const raw = String(value).trim();

    if (!raw) {
        return fallback;
    }

    const lower = raw.toLowerCase();

    if (["true", "1", "yes", "on"].includes(lower)) {
        return true;
    }

    if (["false", "0", "no", "off", "none"].includes(lower)) {
        return false;
    }

    return fallback;
}

/**
 * Parse a strictly positive integer (e.g. DB_PORT, DB_POOL_SIZE), falling back
 * when the value is missing, non-numeric, or < 1.
 */
function parsePositiveInteger(value, fallback) {
    const number = parsePositiveNumber(value, fallback);
    return Math.max(1, Math.floor(number));
}

/**
 * Resolve optional MySQL connection settings. The database is considered
 * configured only when host, database name, and user are all present; tests
 * and stateless deployments leave these unset so auth stays disabled.
 */
function resolveDbConfig(env = process.env) {
    const host = String(env.DB_HOST || "").trim();
    const database = String(env.DB_NAME || "").trim();
    const user = String(env.DB_USER || "").trim();
    const password = env.DB_PASSWORD === undefined || env.DB_PASSWORD === null
        ? ""
        : String(env.DB_PASSWORD);

    return {
        configured: Boolean(host && database && user),
        host,
        port: parsePositiveInteger(env.DB_PORT, 3306),
        database,
        user,
        password,
        ssl: parseBoolean(env.DB_SSL, false),
        poolSize: parsePositiveInteger(env.DB_POOL_SIZE, 5),
        autoMigrate: parseBoolean(env.DB_AUTO_MIGRATE, false)
    };
}

/**
 * Resolve authentication/session settings.
 *
 * AUTH_ENABLED defaults to true only when the database is configured, so
 * existing tests and stateless deployments keep working without a database.
 * COOKIE_SECURE defaults to true in production and false otherwise (local
 * HTTP development on localhost).
 */
function resolveAuthConfig(env = process.env, options = {}) {
    const production = Boolean(options.production);
    const dbConfig = options.dbConfig || resolveDbConfig(env);
    const enabled = parseBoolean(env.AUTH_ENABLED, dbConfig.configured);

    const rawCookieName = String(env.SESSION_COOKIE_NAME || "").trim();
    const sessionCookieName = /^[A-Za-z0-9_-]+$/.test(rawCookieName)
        ? rawCookieName
        : "aae_session";

    const webauthnRpId = String(env.WEBAUTHN_RP_ID || "").trim() || "rblx.harrycore.web.id";
    const webauthnOrigin = String(env.WEBAUTHN_ORIGIN || "").trim() || "https://rblx.harrycore.web.id";
    const webauthnRpName = String(env.WEBAUTHN_RP_NAME || "").trim() || "Avarixen Avatar Extractor";
    const webauthnEnabled = Boolean(enabled) && parseBoolean(
        env.WEBAUTHN_ENABLED,
        Boolean(webauthnRpId && webauthnOrigin)
    );

    const discordClientId = String(env.DISCORD_CLIENT_ID || "").trim();
    const discordClientSecret = String(env.DISCORD_CLIENT_SECRET || "").trim();
    const discordRedirectUri = String(env.DISCORD_REDIRECT_URI || "").trim();
    const discordEnabled = Boolean(
        enabled && discordClientId && discordClientSecret && discordRedirectUri
    );

    return {
        enabled,
        available: enabled && dbConfig.configured,
        sessionTtlDays: parsePositiveNumber(env.SESSION_TTL_DAYS, 30),
        sessionCookieName,
        cookieSecure: parseBoolean(env.COOKIE_SECURE, production),
        rateLimitMax: parsePositiveNumber(env.AUTH_RATE_LIMIT_MAX, 10),
        rateLimitWindowMs: parsePositiveNumber(env.AUTH_RATE_LIMIT_WINDOW_MS, 900000),
        accountRateLimitMax: parsePositiveNumber(env.ACCOUNT_RATE_LIMIT_MAX, 60),
        accountRateLimitWindowMs: parsePositiveNumber(env.ACCOUNT_RATE_LIMIT_WINDOW_MS, 60000),
        webauthnEnabled,
        webauthnRpName,
        webauthnRpId,
        webauthnOrigin,
        discordClientId,
        discordClientSecret,
        discordRedirectUri,
        discordEnabled
    };
}

/**
 * Resolve media storage & upload limits. All paths resolve relative to this
 * file so a flattened deploy/backend layout keeps working. Byte limits are
 * strictly positive integers; 0 is only meaningful for pruning/TTL-style
 * settings (not used here).
 */
function resolveStorageConfig(env = process.env) {
    const rawDir = String(env.STORAGE_DIR || "").trim();
    return {
        storageDir: rawDir ? path.resolve(rawDir) : path.resolve(__dirname, "storage"),
        storageMaxBytes: parsePositiveInteger(env.STORAGE_MAX_BYTES, 1073741824),
        userStorageQuotaBytes: parsePositiveInteger(env.USER_STORAGE_QUOTA_BYTES, 52428800),
        avatarUploadMaxBytes: parsePositiveInteger(env.AVATAR_UPLOAD_MAX_BYTES, 2097152),
        modelUploadMaxBytes: parsePositiveInteger(env.MODEL_UPLOAD_MAX_BYTES, 15728640),
        modelUncompressedMaxBytes: parsePositiveInteger(env.MODEL_UNCOMPRESSED_MAX_BYTES, 52428800),
        modelMaxTriangles: parsePositiveInteger(env.MODEL_MAX_TRIANGLES, 100000),
        maxPendingUploadsPerUser: parsePositiveInteger(env.MAX_PENDING_UPLOADS_PER_USER, 3),
        rejectedUploadTtlDays: parsePositiveNumber(env.REJECTED_UPLOAD_TTL_DAYS, 7),
        uploadRateLimitMax: parsePositiveNumber(env.UPLOAD_RATE_LIMIT_MAX, 10),
        uploadRateLimitWindowMs: parsePositiveNumber(env.UPLOAD_RATE_LIMIT_WINDOW_MS, 900000)
    };
}

/**
 * Resolve Roblox Converter limits. All limits are passed explicitly to the
 * isolated converter worker (workerData) instead of forwarding process env.
 */
function resolveConverterConfig(env = process.env) {
    return {
        uploadMaxBytes: parsePositiveInteger(env.CONVERTER_UPLOAD_MAX_BYTES, 20971520),
        maxDecompressedBytes: parsePositiveInteger(env.CONVERTER_MAX_DECOMPRESSED_BYTES, 67108864),
        maxInstances: parsePositiveInteger(env.CONVERTER_MAX_INSTANCES, 50000),
        maxOutputTriangles: parsePositiveInteger(env.CONVERTER_MAX_OUTPUT_TRIANGLES, 250000),
        workerTimeoutMs: parsePositiveInteger(env.CONVERTER_WORKER_TIMEOUT_MS, 30000),
        jobTtlMs: parsePositiveNumber(env.CONVERTER_JOB_TTL_MS, 900000),
        maxTreeNodes: parsePositiveInteger(env.CONVERTER_MAX_TREE_NODES, 400),
        maxTreeDepth: parsePositiveInteger(env.CONVERTER_MAX_TREE_DEPTH, 6),
        rateLimitMax: parsePositiveNumber(env.CONVERTER_RATE_LIMIT_MAX, 30),
        rateLimitWindowMs: parsePositiveNumber(env.CONVERTER_RATE_LIMIT_WINDOW_MS, 900000)
    };
}

module.exports = {
    parsePositiveNumber,
    parseNonNegativeNumber,
    parsePositiveInteger,
    parseBoolean,
    parseTrustProxy,
    resolveTrustProxy,
    resolveHost,
    resolveCorsOrigins,
    resolveDbConfig,
    resolveAuthConfig,
    resolveStorageConfig,
    resolveConverterConfig
};
