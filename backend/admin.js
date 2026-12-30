"use strict";

// Admin API (/api/admin/*).
//
// Strictly gated server-side:
//   - active authenticated session (401 otherwise),
//   - user.role === "admin" (403 otherwise),
//   - Origin CSRF guard + JSON content-type validation on mutations.
// Never exposes password_hash, raw session tokens, or API key hashes.

const express = require("express");
const { getLang, t } = require("./i18n");
const { createSessionMiddleware, isAllowedOrigin } = require("./auth");
const { toPublicApiKey, apiKeyStatus } = require("./api-keys");
const { version: APP_VERSION } = require("./package.json");
const {
    toPublicAsset,
    validateModerationReason,
    MODERATION_STATUSES,
    deriveAvatarUrl
} = require("./assets");

const ROLES = ["user", "admin"];
const STATUSES = ["active", "suspended"];

function parsePageLimit(query) {
    const rawPage = Number.parseInt(String(query.page ?? ""), 10);
    const rawLimit = Number.parseInt(String(query.limit ?? ""), 10);
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1
        ? Math.min(100, rawLimit)
        : 20;
    return { page, limit, offset: (page - 1) * limit };
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toAdminUser(user) {
    if (!user) {
        return null;
    }
    return {
        publicId: user.publicId,
        username: user.username,
        displayName: user.displayName,
        email: user.email ?? null,
        role: user.role || "user",
        status: user.status || "active",
        robloxUserId: user.robloxUserId ?? null,
        avatarUrl: deriveAvatarUrl(user.avatarKey),
        createdAt: user.createdAt ?? null,
        lastLoginAt: user.lastLoginAt ?? null,
        activeKeyCount: Number(user.activeKeyCount) || 0,
        activeSessionCount: Number(user.activeSessionCount) || 0
    };
}

function toAdminApiKey(key) {
    if (!key) {
        return null;
    }
    return {
        ...toPublicApiKey(key),
        status: apiKeyStatus(key),
        ownerUsername: key.ownerUsername ?? null,
        ownerPublicId: key.ownerPublicId ?? null
    };
}

async function safeAudit(repository, entry, log) {
    try {
        await repository.createAuditLog(entry);
    } catch (error) {
        if (typeof log === "function") {
            log("[admin] audit log write failed:", error && error.message);
        }
    }
}

function createAdminRouter(options = {}) {
    const {
        repository,
        config = {},
        corsOrigins = [],
        production = false,
        now = () => new Date(),
        log = () => {},
        runtime = {}
    } = options;

    const router = express.Router();

    const getMediaService = () => {
        if (options.mediaService) {
            return options.mediaService;
        }
        if (!options._mediaService) {
            const { createMediaService } = require("./media");
            options._mediaService = createMediaService({
                repository,
                config,
                now,
                log,
                storage: options.storage,
                storageConfig: options.storageConfig,
                pool: options.pool
            });
        }
        return options._mediaService;
    };

    function uploadErrorResponse(res, lang, error) {
        if (error && error.name === "UploadError") {
            const key = error.messageKey || "upload.failed";
            const message = t(lang, key);
            return res.status(error.status || 400).json({
                success: false,
                code: error.code || "upload_failed",
                message: message === key ? t(lang, "upload.failed") : message
            });
        }
        throw error;
    }

    // Availability gate: 503 when AUTH_ENABLED=false or DB is unconfigured.
    router.use((req, res, next) => {
        if (!config.available) {
            return res.status(503).json({
                success: false,
                code: "auth_unavailable",
                message: t(getLang(req), "auth.unavailable")
            });
        }
        return next();
    });

    // Require a valid, active session cookie.
    router.use(createSessionMiddleware({
        repository,
        config,
        now,
        log,
        label: "admin"
    }));

    // Admin role gate.
    router.use((req, res, next) => {
        if (!req.auth || !req.auth.user || req.auth.user.role !== "admin") {
            return res.status(403).json({
                success: false,
                code: "admin_forbidden",
                message: t(getLang(req), "admin.forbidden")
            });
        }
        return next();
    });

    // CSRF guard for state-changing admin routes (when Origin is present).
    router.use((req, res, next) => {
        if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
            return next();
        }
        const origin = req.get("origin");
        if (origin && !isAllowedOrigin(origin, corsOrigins, { production })) {
            return res.status(403).json({
                success: false,
                code: "csrf_failed",
                message: t(getLang(req), "auth.csrf_failed")
            });
        }
        return next();
    });

    // JSON body/content-type validation on mutations. DELETE may omit a body.
    router.use((req, res, next) => {
        if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
            return next();
        }
        const lang = getLang(req);
        const hasBodyHeader = Boolean(
            req.headers["content-type"] ||
            req.headers["content-length"] ||
            req.headers["transfer-encoding"]
        );
        if (req.method === "DELETE" && !hasBodyHeader) {
            return next();
        }
        if (!req.is("application/json")) {
            return res.status(415).json({
                success: false,
                code: "unsupported_media_type",
                message: t(lang, "account.invalid_content_type")
            });
        }
        if (req.body !== undefined && !isPlainObject(req.body)) {
            return res.status(400).json({
                success: false,
                message: t(lang, "auth.invalid_request")
            });
        }
        return next();
    });

    router.get("/users", async (req, res) => {
        const lang = getLang(req);
        try {
            const { page, limit, offset } = parsePageLimit(req.query);
            const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
            const role = typeof req.query.role === "string" ? req.query.role.trim() : "";
            const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
            if (role && !ROLES.includes(role)) {
                return res.status(400).json({
                    success: false,
                    message: t(lang, "admin.invalid_role")
                });
            }
            if (status && !STATUSES.includes(status)) {
                return res.status(400).json({
                    success: false,
                    message: t(lang, "admin.invalid_status")
                });
            }
            const result = await repository.listAdminUsers({
                q,
                role,
                status,
                limit,
                offset,
                now: now()
            });
            return res.json({
                success: true,
                users: (result.users || []).map(toAdminUser),
                total: result.total || 0,
                page,
                limit
            });
        } catch (error) {
            log("[admin] user list failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.patch("/users/:publicId", async (req, res) => {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        const body = isPlainObject(req.body) ? req.body : {};
        const hasRole = Object.prototype.hasOwnProperty.call(body, "role");
        const hasStatus = Object.prototype.hasOwnProperty.call(body, "status");

        if (!hasRole && !hasStatus) {
            return res.status(400).json({
                success: false,
                message: t(lang, "admin.no_changes")
            });
        }
        if (hasRole && !ROLES.includes(body.role)) {
            return res.status(400).json({
                success: false,
                message: t(lang, "admin.invalid_role")
            });
        }
        if (hasStatus && !STATUSES.includes(body.status)) {
            return res.status(400).json({
                success: false,
                message: t(lang, "admin.invalid_status")
            });
        }

        try {
            const target = await repository.findUserByPublicId(publicId);
            if (!target) {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "admin.user_not_found")
                });
            }

            const nextRole = hasRole ? body.role : target.role;
            const nextStatus = hasStatus ? body.status : target.status;
            const isSelf = target.id === req.auth.user.id;
            if (isSelf && ((hasRole && nextRole !== "admin") || (hasStatus && nextStatus !== "active"))) {
                return res.status(409).json({
                    success: false,
                    code: "self_action_forbidden",
                    message: t(lang, "admin.self_action_forbidden")
                });
            }

            const nowDate = now();
            const updated = await repository.updateUserAdmin(
                target.id,
                { role: nextRole, status: nextStatus },
                nowDate
            );

            let revokedSessions = 0;
            if (nextStatus === "suspended" && target.status !== "suspended") {
                revokedSessions = await repository.deleteAllSessionsForUser(target.id);
            }

            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "user",
                targetId: publicId,
                action: "admin_user_updated",
                metadata: {
                    username: target.username,
                    role: nextRole,
                    status: nextStatus,
                    revokedSessions
                },
                createdAt: nowDate
            }, log);

            return res.json({
                success: true,
                message: t(lang, "admin.user_updated"),
                user: toAdminUser(updated || { ...target, role: nextRole, status: nextStatus })
            });
        } catch (error) {
            log("[admin] user update failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.post("/users/:publicId/revoke-sessions", async (req, res) => {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        try {
            const target = await repository.findUserByPublicId(publicId);
            if (!target) {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "admin.user_not_found")
                });
            }
            const nowDate = now();
            const revokedSessions = await repository.deleteAllSessionsForUser(target.id);
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "user",
                targetId: publicId,
                action: "admin_sessions_revoked",
                metadata: {
                    username: target.username,
                    revokedSessions
                },
                createdAt: nowDate
            }, log);
            return res.json({
                success: true,
                message: t(lang, "admin.sessions_revoked"),
                revokedSessions
            });
        } catch (error) {
            log("[admin] revoke sessions failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.get("/api-keys", async (req, res) => {
        const lang = getLang(req);
        try {
            const { page, limit, offset } = parsePageLimit(req.query);
            const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
            const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
            if (status && !["active", "revoked", "expired"].includes(status)) {
                return res.status(400).json({
                    success: false,
                    message: t(lang, "admin.invalid_status")
                });
            }
            const result = await repository.listAdminApiKeys({
                q,
                status,
                limit,
                offset,
                now: now()
            });
            return res.json({
                success: true,
                keys: (result.keys || []).map(toAdminApiKey),
                total: result.total || 0,
                page,
                limit
            });
        } catch (error) {
            log("[admin] api key list failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.delete("/api-keys/:publicId", async (req, res) => {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        try {
            const key = await repository.findApiKeyByPublicId(publicId);
            if (!key) {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "admin.api_key_not_found")
                });
            }
            const nowDate = now();
            if (!key.revokedAt) {
                await repository.revokeApiKeyByPublicId(publicId, nowDate);
            }
            let ownerUsername = null;
            try {
                const owner = await repository.findUserById(key.userId);
                ownerUsername = owner ? owner.username : null;
            } catch {
                // Best-effort metadata enrichment.
            }
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "api_key",
                targetId: publicId,
                action: "admin_api_key_revoked",
                metadata: {
                    name: key.name,
                    keyPrefix: key.keyPrefix,
                    ownerUsername
                },
                createdAt: nowDate
            }, log);
            return res.json({
                success: true,
                message: t(lang, "admin.api_key_revoked")
            });
        } catch (error) {
            log("[admin] api key revoke failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.get("/assets", async (req, res) => {
        const lang = getLang(req);
        try {
            const { page, limit, offset } = parsePageLimit(req.query);
            const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
            const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
            if (status && !MODERATION_STATUSES.includes(status)) {
                return res.status(400).json({
                    success: false,
                    message: t(lang, "admin.invalid_status")
                });
            }
            const result = await repository.listAdminAssets({
                q,
                status,
                limit,
                offset
            });
            return res.json({
                success: true,
                assets: (result.assets || []).map((asset) => toPublicAsset(asset, {
                    includeModeration: true
                })),
                total: result.total || 0,
                page,
                limit
            });
        } catch (error) {
            log("[admin] asset list failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.patch("/assets/:publicId", async (req, res) => {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        const body = isPlainObject(req.body) ? req.body : {};
        const statusRaw = Object.prototype.hasOwnProperty.call(body, "moderationStatus")
            ? body.moderationStatus
            : body.moderation_status;
        if (typeof statusRaw !== "string" || !MODERATION_STATUSES.includes(statusRaw)) {
            return res.status(400).json({
                success: false,
                message: t(lang, "admin.invalid_status")
            });
        }
        const hasReason = Object.prototype.hasOwnProperty.call(body, "moderationReason")
            || Object.prototype.hasOwnProperty.call(body, "moderation_reason");
        const reasonRaw = Object.prototype.hasOwnProperty.call(body, "moderationReason")
            ? body.moderationReason
            : body.moderation_reason;
        const reason = validateModerationReason(reasonRaw);
        if (!reason.ok) {
            return res.status(400).json({
                success: false,
                message: t(lang, "admin.invalid_moderation_reason")
            });
        }
        try {
            const target = await repository.findPublishedAssetByPublicId(publicId, null);
            if (!target) {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "admin.asset_not_found")
                });
            }
            const nextReason = statusRaw === "active"
                ? (hasReason ? reason.value : null)
                : (hasReason ? reason.value : (target.moderationReason ?? null));
            const nowDate = now();
            const updated = await repository.moderatePublishedAsset(
                publicId,
                {
                    moderationStatus: statusRaw,
                    moderationReason: nextReason
                },
                nowDate
            );
            if (!updated) {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "admin.asset_not_found")
                });
            }
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "asset",
                targetId: publicId,
                action: "admin_asset_moderated",
                metadata: {
                    title: target.title,
                    moderationStatus: statusRaw,
                    moderationReason: nextReason,
                    ownerUsername: target.author ? target.author.username : null
                },
                createdAt: nowDate
            }, log);
            return res.json({
                success: true,
                message: t(lang, "admin.asset_moderated"),
                asset: toPublicAsset(updated, { includeModeration: true })
            });
        } catch (error) {
            log("[admin] asset moderation failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.get("/review-queue", async (req, res) => {
        const lang = getLang(req);
        try {
            const { page, limit, offset } = parsePageLimit(req.query);
            const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
            const status = typeof req.query.status === "string" && req.query.status.trim()
                ? req.query.status.trim().toLowerCase()
                : "pending_review";
            const { REVIEW_STATUSES } = require("./media");
            if (!REVIEW_STATUSES.includes(status)) {
                return res.status(400).json({
                    success: false,
                    code: "review_invalid_status",
                    message: t(lang, "review.invalid_status")
                });
            }
            const result = await getMediaService().listReviewQueue({
                status,
                q,
                limit,
                offset
            });
            return res.json({
                success: true,
                assets: result.assets,
                total: result.total,
                pendingCount: result.pendingCount,
                page,
                limit
            });
        } catch (error) {
            if (error && error.name === "UploadError") {
                return uploadErrorResponse(res, lang, error);
            }
            log("[admin] review queue list failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.post("/review-queue/:publicId/approve", async (req, res) => {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        const body = isPlainObject(req.body) ? req.body : {};
        const noteRaw = Object.prototype.hasOwnProperty.call(body, "reviewNote")
            ? body.reviewNote
            : body.review_note;
        try {
            const updated = await getMediaService().approveAsset(
                publicId,
                req.auth.user,
                noteRaw
            );
            return res.json({
                success: true,
                message: t(lang, "admin.asset_approved"),
                asset: getMediaService().toAdminReviewAsset(updated)
            });
        } catch (error) {
            if (error && error.name === "UploadError") {
                return uploadErrorResponse(res, lang, error);
            }
            log("[admin] asset approve failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.post("/review-queue/:publicId/reject", async (req, res) => {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        const body = isPlainObject(req.body) ? req.body : {};
        const reasonRaw = Object.prototype.hasOwnProperty.call(body, "reason")
            ? body.reason
            : (Object.prototype.hasOwnProperty.call(body, "reviewNote")
                ? body.reviewNote
                : body.review_note);
        try {
            const updated = await getMediaService().rejectAsset(
                publicId,
                req.auth.user,
                reasonRaw
            );
            return res.json({
                success: true,
                message: t(lang, "admin.asset_rejected"),
                asset: getMediaService().toAdminReviewAsset(updated)
            });
        } catch (error) {
            if (error && error.name === "UploadError") {
                return uploadErrorResponse(res, lang, error);
            }
            log("[admin] asset reject failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.get("/audit-logs", async (req, res) => {
        const lang = getLang(req);
        try {
            const { page, limit, offset } = parsePageLimit(req.query);
            const action = typeof req.query.action === "string"
                ? req.query.action.trim().slice(0, 64)
                : "";
            const result = await repository.listAuditLogs({ action, limit, offset });
            return res.json({
                success: true,
                logs: result.logs || [],
                total: result.total || 0,
                page,
                limit
            });
        } catch (error) {
            log("[admin] audit log list failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.get("/health", async (req, res) => {
        const lang = getLang(req);
        try {
            let db = { status: "unavailable", latencyMs: null };
            if (repository && typeof repository.ping === "function") {
                const started = Date.now();
                try {
                    const pingResult = await repository.ping();
                    db = {
                        status: pingResult && pingResult.ok ? "ok" : "error",
                        latencyMs: pingResult && Number.isFinite(pingResult.latencyMs)
                            ? pingResult.latencyMs
                            : Date.now() - started
                    };
                } catch {
                    db = { status: "error", latencyMs: null };
                }
            }

            const memory = process.memoryUsage();
            const workerPool = runtime.conversionPool && typeof runtime.conversionPool.stats === "function"
                ? runtime.conversionPool.stats()
                : null;

            let queues = {};
            if (typeof runtime.queues === "function") {
                const resolved = runtime.queues() || {};
                queues = resolved;
            } else if (runtime.queues && typeof runtime.queues === "object") {
                queues = runtime.queues;
            }

            let profileCache = null;
            const profileService = runtime.profileService;
            if (profileService) {
                if (typeof profileService.stats === "function") {
                    profileCache = profileService.stats();
                } else if (typeof profileService.cacheSize === "function") {
                    profileCache = {
                        entries: profileService.cacheSize(),
                        ttlMs: profileService.cacheTtlMs ?? null,
                        maxEntries: profileService.maxCacheEntries ?? null
                    };
                }
            }

            return res.json({
                success: true,
                health: {
                    status: "online",
                    version: APP_VERSION,
                    uptimeSeconds: Math.floor(process.uptime()),
                    authEnabled: Boolean(config.enabled),
                    db,
                    memory: {
                        rssBytes: memory.rss,
                        heapUsedBytes: memory.heapUsed,
                        heapTotalBytes: memory.heapTotal
                    },
                    workerPool,
                    queues,
                    profileCache
                }
            });
        } catch (error) {
            log("[admin] health snapshot failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    return router;
}

module.exports = {
    createAdminRouter,
    toAdminUser,
    toAdminApiKey,
    parsePageLimit
};
