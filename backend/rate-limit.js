"use strict";

// Small dependency-free fixed-window rate limiter middleware.
// Buckets are pruned periodically and the timer is unref'd so it never keeps
// the process alive on its own.

const { parsePositiveNumber } = require("./config");

// Credential/abuse-sensitive endpoints covered by the strict per-IP limiter.
const STRICT_AUTH_PATHS = Object.freeze([
    "/api/auth/login",
    "/api/auth/register",
    "/api/auth/passkey/options",
    "/api/auth/passkey/verify",
    "/api/account/password"
]);

function isStrictAuthRequest(req) {
    return Boolean(
        req &&
        req.method === "POST" &&
        STRICT_AUTH_PATHS.includes(req.path)
    );
}

function createFixedWindowLimiter(options = {}) {
    const max = parsePositiveNumber(options.max, options.defaultMax || 60);
    const windowMs = parsePositiveNumber(
        options.windowMs,
        options.defaultWindowMs || 60_000
    );
    const buckets = new Map();
    const keyFn = typeof options.keyFn === "function"
        ? options.keyFn
        : (req) => req.ip || "unknown";
    const skip = typeof options.skip === "function" ? options.skip : () => false;
    const resolveMax = typeof options.resolveMax === "function"
        ? options.resolveMax
        : () => max;
    const onLimit = typeof options.onLimit === "function"
        ? options.onLimit
        : (req, retryAfter) => ({
            status: 429,
            headers: { "Retry-After": String(retryAfter) },
            body: { success: false, message: "Too many requests" }
        });

    const pruneTimer = setInterval(() => {
        const now = Date.now();
        for (const [key, bucket] of buckets) {
            if (now > bucket.resetAt) {
                buckets.delete(key);
            }
        }
    }, windowMs);
    if (typeof pruneTimer.unref === "function") {
        pruneTimer.unref();
    }

    function middleware(req, res, next) {
        if (req.method === "OPTIONS" || skip(req)) {
            return next();
        }

        const now = Date.now();
        const key = String(keyFn(req));
        const bucket = buckets.get(key);
        const limit = Math.max(1, Number(resolveMax(req)) || max);

        if (!bucket || now > bucket.resetAt) {
            buckets.set(key, { count: 1, resetAt: now + windowMs });
            return next();
        }

        bucket.count += 1;
        if (bucket.count > limit) {
            const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
            const failure = onLimit(req, retryAfter);
            res.set("Retry-After", String(retryAfter));
            if (failure && failure.headers) {
                for (const [name, value] of Object.entries(failure.headers)) {
                    res.set(name, value);
                }
            }
            return res.status((failure && failure.status) || 429).json(
                (failure && failure.body) || { success: false, message: "Too many requests" }
            );
        }

        return next();
    }

    middleware.max = max;
    middleware.windowMs = windowMs;
    middleware.reset = () => buckets.clear();
    middleware.close = () => clearInterval(pruneTimer);
    middleware.size = () => buckets.size;
    return middleware;
}

module.exports = {
    STRICT_AUTH_PATHS,
    isStrictAuthRequest,
    createFixedWindowLimiter
};
