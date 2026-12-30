"use strict";

// Centralized role capability map. Every role-sensitive limit/flag lives here
// so user/trusted/admin behavior stays consistent across auth, API keys,
// uploads, assets, and rate limiting.

const { parsePositiveInteger } = require("./config");

const ROLE_NAMES = Object.freeze(["user", "trusted", "admin"]);

function normalizeRole(role) {
    return ROLE_NAMES.includes(role) ? role : "user";
}

function computeLimits(env = process.env) {
    const baseline = {
        bypassManualReview: false,
        multiDownloadMax: parsePositiveInteger(env.MULTI_DOWNLOAD_MAX, 8),
        apiKeyRateLimitMax: parsePositiveInteger(env.API_KEY_RATE_LIMIT_MAX, 60),
        maxPendingUploads: parsePositiveInteger(env.MAX_PENDING_UPLOADS_PER_USER, 3),
        storageQuotaBytes: parsePositiveInteger(env.USER_STORAGE_QUOTA_BYTES, 52428800),
        maxApiKeys: parsePositiveInteger(env.MAX_ACTIVE_API_KEYS, 10),
        maxPublishedAssets: parsePositiveInteger(env.MAX_PUBLISHED_ASSETS, 50),
        accountRateLimitMax: parsePositiveInteger(env.ACCOUNT_RATE_LIMIT_MAX, 60)
    };

    const trusted = {
        bypassManualReview: true,
        multiDownloadMax: parsePositiveInteger(env.TRUSTED_MULTI_DOWNLOAD_MAX, 24),
        apiKeyRateLimitMax: parsePositiveInteger(
            env.ROLE_TRUSTED_API_KEY_RATE_LIMIT_MAX,
            baseline.apiKeyRateLimitMax * 3
        ),
        maxPendingUploads: parsePositiveInteger(
            env.ROLE_TRUSTED_MAX_PENDING_UPLOADS,
            baseline.maxPendingUploads * 2
        ),
        storageQuotaBytes: parsePositiveInteger(
            env.ROLE_TRUSTED_STORAGE_QUOTA_BYTES,
            baseline.storageQuotaBytes * 3
        ),
        maxApiKeys: parsePositiveInteger(
            env.ROLE_TRUSTED_MAX_API_KEYS,
            baseline.maxApiKeys * 2
        ),
        maxPublishedAssets: parsePositiveInteger(
            env.ROLE_TRUSTED_MAX_PUBLISHED_ASSETS,
            baseline.maxPublishedAssets * 2
        ),
        accountRateLimitMax: parsePositiveInteger(
            env.ROLE_TRUSTED_ACCOUNT_RATE_LIMIT_MAX,
            baseline.accountRateLimitMax * 3
        )
    };

    const admin = {
        bypassManualReview: true,
        multiDownloadMax: parsePositiveInteger(env.ADMIN_MULTI_DOWNLOAD_MAX, 24),
        apiKeyRateLimitMax: parsePositiveInteger(
            env.ROLE_ADMIN_API_KEY_RATE_LIMIT_MAX,
            baseline.apiKeyRateLimitMax * 6
        ),
        maxPendingUploads: parsePositiveInteger(
            env.ROLE_ADMIN_MAX_PENDING_UPLOADS,
            baseline.maxPendingUploads * 3
        ),
        storageQuotaBytes: parsePositiveInteger(
            env.ROLE_ADMIN_STORAGE_QUOTA_BYTES,
            baseline.storageQuotaBytes * 5
        ),
        maxApiKeys: parsePositiveInteger(
            env.ROLE_ADMIN_MAX_API_KEYS,
            baseline.maxApiKeys * 5
        ),
        maxPublishedAssets: parsePositiveInteger(
            env.ROLE_ADMIN_MAX_PUBLISHED_ASSETS,
            baseline.maxPublishedAssets * 5
        ),
        accountRateLimitMax: parsePositiveInteger(
            env.ROLE_ADMIN_ACCOUNT_RATE_LIMIT_MAX,
            baseline.accountRateLimitMax * 6
        )
    };

    return Object.freeze({
        user: Object.freeze(baseline),
        trusted: Object.freeze(trusted),
        admin: Object.freeze(admin)
    });
}

const ROLE_LIMITS = computeLimits();

function getRoleLimits(role, env = process.env) {
    const map = env === process.env ? ROLE_LIMITS : computeLimits(env);
    return map[normalizeRole(role)];
}

function scaleAccountRateLimit(role, baselineMax, env = process.env) {
    const baseLimits = getRoleLimits("user", env);
    const roleLimits = getRoleLimits(role, env);
    const base = Number(baseLimits.accountRateLimitMax) || 60;
    const requested = Number(baselineMax) > 0 ? Number(baselineMax) : base;
    const ratio = roleLimits.accountRateLimitMax / base;
    return Math.max(1, Math.round(requested * ratio));
}

function getPublicLimits(role, env = process.env) {
    const limits = getRoleLimits(role, env);
    return {
        bypassManualReview: Boolean(limits.bypassManualReview),
        multiDownloadMax: limits.multiDownloadMax,
        apiKeyRateLimitMax: limits.apiKeyRateLimitMax,
        maxPendingUploads: limits.maxPendingUploads,
        maxApiKeys: limits.maxApiKeys,
        maxPublishedAssets: limits.maxPublishedAssets,
        storageQuotaBytes: limits.storageQuotaBytes
    };
}

module.exports = {
    ROLE_NAMES,
    ROLE_LIMITS,
    computeLimits,
    normalizeRole,
    getRoleLimits,
    getPublicLimits,
    scaleAccountRateLimit
};
