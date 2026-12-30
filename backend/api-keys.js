"use strict";

// User API keys for /api/roblox/*.
//
// Raw keys use the format `aae_live_<base64url(32 random bytes)>` and are
// returned exactly once at creation. Only the short display prefix and the
// SHA-256 hex hash are stored in user_api_keys.

const crypto = require("crypto");
const { getLang, t } = require("./i18n");
const { getRoleLimits } = require("./roles");

const API_KEY_PREFIX = "aae_live_";
const API_KEY_PREFIX_LENGTH = 13; // e.g. aae_live_9f2a
const MAX_ACTIVE_KEYS = 10;
const DEFAULT_API_KEY_RATE_LIMIT = 60;
const API_KEY_RATE_WINDOW_MS = 60_000;
const DEFAULT_API_KEY_SCOPES = Object.freeze(["roblox:read"]);

function hashApiKey(rawKey) {
    return crypto.createHash("sha256").update(String(rawKey)).digest("hex");
}

function generateApiKeyMaterial() {
    const raw = `${API_KEY_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
    return {
        raw,
        keyPrefix: raw.slice(0, API_KEY_PREFIX_LENGTH),
        keyHash: hashApiKey(raw),
        publicId: crypto.randomBytes(12).toString("base64url")
    };
}

function extractApiKey(req) {
    const headers = req && req.headers ? req.headers : {};
    if (headers.authorization !== undefined) {
        const match = /^Bearer\s+(.+)$/i.exec(String(headers.authorization).trim());
        const raw = match ? match[1].trim() : "";
        return { present: true, raw: raw || null };
    }
    if (headers["x-api-key"] !== undefined) {
        const header = headers["x-api-key"];
        const value = Array.isArray(header) ? header[0] : header;
        const raw = String(value || "").trim();
        return { present: true, raw: raw || null };
    }
    return { present: false, raw: null };
}

function validateNewApiKeyInput(body) {
    const input = body && typeof body === "object" && !Array.isArray(body) ? body : {};
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (name.length < 1 || name.length > 64) {
        return { ok: false, error: "invalid_name" };
    }

    let expiresInDays = null;
    if (input.expiresInDays !== undefined && input.expiresInDays !== null && input.expiresInDays !== "") {
        let numeric = input.expiresInDays;
        if (typeof numeric === "string" && /^\d+$/.test(numeric.trim())) {
            numeric = Number(numeric.trim());
        }
        if (
            typeof numeric !== "number" ||
            !Number.isInteger(numeric) ||
            numeric < 1 ||
            numeric > 365
        ) {
            return { ok: false, error: "invalid_expiry" };
        }
        expiresInDays = numeric;
    }

    return { ok: true, name, expiresInDays };
}

function toPublicApiKey(key) {
    if (!key) {
        return null;
    }
    return {
        publicId: key.publicId,
        name: key.name,
        keyPrefix: key.keyPrefix,
        scopes: Array.isArray(key.scopes) && key.scopes.length
            ? [...key.scopes]
            : [...DEFAULT_API_KEY_SCOPES],
        rateLimitMax: Number(key.rateLimitMax) || DEFAULT_API_KEY_RATE_LIMIT,
        requestCount: Number(key.requestCount) || 0,
        lastUsedAt: key.lastUsedAt ?? null,
        expiresAt: key.expiresAt ?? null,
        revokedAt: key.revokedAt ?? null,
        createdAt: key.createdAt ?? null
    };
}

function apiKeyStatus(key, now = Date.now()) {
    if (key && key.revokedAt) {
        return "revoked";
    }
    if (key && key.expiresAt && new Date(key.expiresAt).getTime() <= now) {
        return "expired";
    }
    return "active";
}

function createApiKeyAuth(options = {}) {
    const {
        repository,
        config = {},
        siteSettings = null,
        now = () => Date.now(),
        log = () => {}
    } = options;

    const buckets = new Map();
    const pruneTimer = setInterval(() => {
        const current = now();
        for (const [keyId, bucket] of buckets) {
            if (current > bucket.resetAt) {
                buckets.delete(keyId);
            }
        }
    }, API_KEY_RATE_WINDOW_MS);
    if (typeof pruneTimer.unref === "function") {
        pruneTimer.unref();
    }

    function invalidKey(req) {
        return {
            status: 401,
            code: "invalid_api_key",
            message: t(getLang(req), "api_key.invalid")
        };
    }

    async function resolve(req, res, next) {
        if (!config.enabled) {
            // API keys are only accepted when AUTH_ENABLED=true.
            return next();
        }

        const extracted = extractApiKey(req);
        if (!extracted.present) {
            return next();
        }

        if (!config.available) {
            req.apiKeyError = {
                status: 503,
                code: "auth_unavailable",
                message: t(getLang(req), "auth.unavailable")
            };
            return next();
        }

        if (!extracted.raw || !extracted.raw.startsWith(API_KEY_PREFIX)) {
            req.apiKeyError = invalidKey(req);
            return next();
        }

        try {
            // Freeze only affects real aae_live_ keys; malformed tokens keep
            // returning the usual 401 invalid_api_key response.
            if (siteSettings && typeof siteSettings.getSnapshot === "function") {
                const snapshot = await siteSettings.getSnapshot();
                if (snapshot && snapshot.apiKeysFrozen) {
                    req.apiKeyError = {
                        status: 503,
                        code: "api_keys_frozen",
                        message: t(getLang(req), "site.api_keys_frozen")
                    };
                    return next();
                }
            }

            const key = await repository.findApiKeyByHash(hashApiKey(extracted.raw));
            const nowMs = now();
            if (
                !key ||
                key.revokedAt ||
                (key.expiresAt && new Date(key.expiresAt).getTime() <= nowMs) ||
                !Array.isArray(key.scopes) ||
                !key.scopes.includes("roblox:read")
            ) {
                req.apiKeyError = invalidKey(req);
                return next();
            }

            const owner = await repository.findUserById(key.userId);
            if (!owner || owner.status !== "active") {
                req.apiKeyError = invalidKey(req);
                return next();
            }

            const storedLimit = Number(key.rateLimitMax) || DEFAULT_API_KEY_RATE_LIMIT;
            const baselineLimit = getRoleLimits("user").apiKeyRateLimitMax;
            const roleLimit = getRoleLimits(owner.role).apiKeyRateLimitMax;
            // Baseline-limit keys follow the owner's current role; explicit
            // lower/higher per-key overrides are preserved but capped to role.
            const limit = Math.max(
                1,
                storedLimit === baselineLimit ? roleLimit : Math.min(storedLimit, roleLimit)
            );
            let bucket = buckets.get(key.id);
            if (!bucket || nowMs > bucket.resetAt) {
                bucket = { count: 0, resetAt: nowMs + API_KEY_RATE_WINDOW_MS };
                buckets.set(key.id, bucket);
            }
            bucket.count += 1;

            req.apiKey = { ...key, owner };

            if (bucket.count > limit) {
                req.apiKeyError = {
                    status: 429,
                    code: "api_key_rate_limited",
                    retryAfter: Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000)),
                    message: t(getLang(req), "api_key.rate_limited")
                };
                return next();
            }

            // Best-effort usage accounting: never stall or fail the request.
            const usageDate = new Date(nowMs);
            Promise.resolve()
                .then(() => repository.recordApiKeyUsage(key.id, usageDate))
                .catch((error) => log("[api-keys] usage update failed:", error && error.message));

            return next();
        } catch (error) {
            log("[api-keys] lookup failed:", error && error.message);
            req.apiKeyError = {
                status: 503,
                code: "auth_unavailable",
                message: t(getLang(req), "auth.unavailable")
            };
            return next();
        }
    }

    function reject(req, res, next) {
        const failure = req.apiKeyError;
        if (!failure) {
            return next();
        }
        if (failure.retryAfter) {
            res.set("Retry-After", String(failure.retryAfter));
        }
        return res.status(failure.status).json({
            success: false,
            code: failure.code,
            message: failure.message
        });
    }

    function close() {
        clearInterval(pruneTimer);
        buckets.clear();
    }

    return { resolve, reject, close };
}

module.exports = {
    API_KEY_PREFIX,
    API_KEY_PREFIX_LENGTH,
    API_KEY_RATE_WINDOW_MS,
    MAX_ACTIVE_KEYS,
    DEFAULT_API_KEY_RATE_LIMIT,
    DEFAULT_API_KEY_SCOPES,
    hashApiKey,
    generateApiKeyMaterial,
    extractApiKey,
    validateNewApiKeyInput,
    toPublicApiKey,
    apiKeyStatus,
    createApiKeyAuth
};
