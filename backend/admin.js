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
const { resolveDownloadsDir, parsePositiveInteger } = require("./config");
const { directorySize } = require("./storage");
const { getRoleLimits } = require("./roles");
const { createSiteSettingsService } = require("./site-settings");
const { runStoragePrune } = require("./storage-prune");
const {
    toPublicAsset,
    validateTitle,
    validateDescription,
    validateTags,
    validateCategory,
    validateLicense,
    validateVisibility,
    validateRobloxUserId,
    validateModerationReason,
    MODERATION_STATUSES,
    deriveAvatarUrl
} = require("./assets");

const ROLES = ["user", "trusted", "admin"];
const STATUSES = ["active", "suspended"];
const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const STORAGE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const MAX_BULK_ASSETS = 25;
const MAX_BIO_LENGTH = 280;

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
    const role = user.role || "user";
    return {
        publicId: user.publicId,
        username: user.username,
        displayName: user.displayName,
        bio: user.bio || "",
        email: user.email ?? null,
        role,
        status: user.status || "active",
        robloxUserId: user.robloxUserId ?? null,
        avatarUrl: deriveAvatarUrl(user.avatarKey),
        createdAt: user.createdAt ?? null,
        lastLoginAt: user.lastLoginAt ?? null,
        activeKeyCount: Number(user.activeKeyCount) || 0,
        activeSessionCount: Number(user.activeSessionCount) || 0,
        limits: getRoleLimits(role)
    };
}

async function findUserByIdentifier(repository, rawIdentifier) {
    const value = typeof rawIdentifier === "string" ? rawIdentifier.trim() : "";
    if (!value) {
        return null;
    }
    if (typeof repository.findUserByUsername === "function") {
        const byUsername = await repository.findUserByUsername(value.toLowerCase());
        if (byUsername) return byUsername;
    }
    if (typeof repository.findUserByPublicId === "function") {
        const byPublicId = await repository.findUserByPublicId(value);
        if (byPublicId) return byPublicId;
    }
    if (/^\d+$/.test(value) && typeof repository.findUserById === "function") {
        const byId = await repository.findUserById(Number(value));
        if (byId) return byId;
    }
    return null;
}

function isValidUsernameFilter(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 64;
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

    const siteSettings = options.siteSettings || createSiteSettingsService({
        repository,
        now,
        log
    });
    const downloadsDir = options.downloadsDir || resolveDownloadsDir(process.env);

    function getStorage() {
        if (options.storage) return options.storage;
        if (options.mediaService && options.mediaService.storage) return options.mediaService.storage;
        try {
            const service = getMediaService();
            return service && service.storage ? service.storage : null;
        } catch {
            return null;
        }
    }

    async function resolveScopedUser(req, res, lang) {
        const raw = typeof req.query.user === "string" ? req.query.user.trim() : "";
        if (!raw) {
            return { ok: true, user: null };
        }
        if (!isValidUsernameFilter(raw)) {
            res.status(400).json({
                success: false,
                code: "admin_invalid_user_filter",
                message: t(lang, "admin.user_not_found")
            });
            return { ok: false, user: null };
        }
        const user = await findUserByIdentifier(repository, raw);
        if (!user) {
            res.status(404).json({
                success: false,
                code: "admin_user_not_found",
                message: t(lang, "admin.user_not_found")
            });
            return { ok: false, user: null };
        }
        return { ok: true, user };
    }

    async function computeDiskUsage() {
        const storage = getStorage();
        const dirs = storage && storage.dirs ? storage.dirs : {};
        const [avatars, modelsPending, modelsApproved, tmp, storageDownloads, downloads] = await Promise.all([
            directorySize(dirs.avatars),
            directorySize(dirs.modelsPending),
            directorySize(dirs.modelsApproved),
            directorySize(dirs.tmp),
            directorySize(dirs.downloads),
            directorySize(downloadsDir)
        ]);
        const totalBytes = avatars + modelsPending + modelsApproved + tmp + storageDownloads + downloads;
        const storageConfig = options.storageConfig
            || (options.mediaService && options.mediaService.storageConfig)
            || {};
        return {
            avatars,
            modelsPending,
            modelsApproved,
            tmp,
            downloads,
            storageDownloads,
            totalBytes,
            storageMaxBytes: Number(storageConfig.storageMaxBytes) || 1073741824
        };
    }

    async function deleteAssetRecord(asset) {
        let deleted = false;
        if (typeof repository.deletePublishedAssetByPublicId === "function") {
            deleted = await repository.deletePublishedAssetByPublicId(asset.publicId);
        } else if (typeof repository.deletePublishedAssetForUser === "function") {
            deleted = await repository.deletePublishedAssetForUser(asset.publicId, asset.userId);
        }
        if (!deleted) {
            return false;
        }
        const storage = getStorage();
        if (storage && asset.sourceType === "uploaded_model") {
            const key = asset.storageKey || asset.publicId;
            if (STORAGE_ID_RE.test(String(key))) {
                await storage.removeModelDir(key).catch((error) => {
                    log("[admin] asset file cleanup failed:", error && error.message);
                });
            }
            if (STORAGE_ID_RE.test(String(asset.publicId))) {
                await storage.removeDownloads(asset.publicId).catch(() => {});
            }
        }
        return true;
    }

    async function buildInspectorSummary(user, nowDate) {
        let summary = null;
        if (repository && typeof repository.getAdminUserInspector === "function") {
            summary = await repository.getAdminUserInspector(user.id, nowDate);
        }
        if (!summary) {
            let assets = [];
            if (typeof repository.listPublishedAssetsByUserId === "function") {
                assets = await repository.listPublishedAssetsByUserId(user.id) || [];
            }
            const uploaded = assets.filter((asset) => asset.sourceType === "uploaded_model");
            let keys = [];
            if (typeof repository.listApiKeysByUserId === "function") {
                keys = await repository.listApiKeysByUserId(user.id) || [];
            }
            let passkeys = [];
            if (typeof repository.listPasskeysByUserId === "function") {
                passkeys = await repository.listPasskeysByUserId(user.id) || [];
            } else if (typeof repository.countPasskeysByUserId === "function") {
                const count = await repository.countPasskeysByUserId(user.id);
                passkeys = Array.from({ length: Number(count) || 0 });
            }
            let oauth = [];
            if (typeof repository.listOauthAccountsByUserId === "function") {
                oauth = await repository.listOauthAccountsByUserId(user.id) || [];
            }
            const nowMs = nowDate.getTime();
            summary = {
                approvedUploads: uploaded.filter((asset) => asset.reviewStatus === "approved").length,
                rejectedUploads: uploaded.filter((asset) => asset.reviewStatus === "rejected").length,
                pendingUploads: uploaded.filter((asset) => asset.reviewStatus === "pending_review").length,
                hiddenAssets: assets.filter((asset) => asset.moderationStatus === "hidden").length,
                totalAssets: assets.length,
                activeApiKeys: keys.filter((key) => {
                    if (key.revokedAt) return false;
                    if (key.expiresAt && new Date(key.expiresAt).getTime() <= nowMs) return false;
                    return true;
                }).length,
                revokedApiKeys: keys.filter((key) => Boolean(key.revokedAt)).length,
                passkeyCount: passkeys.length,
                oauthProviders: [...new Set(oauth.map((entry) => entry.provider).filter(Boolean))]
            };
        }
        const createdAtMs = user.createdAt ? new Date(user.createdAt).getTime() : NaN;
        const accountAgeDays = Number.isFinite(createdAtMs)
            ? Math.max(0, Math.floor((nowDate.getTime() - createdAtMs) / 86400000))
            : null;
        return {
            approvedUploads: Number(summary.approvedUploads) || 0,
            rejectedUploads: Number(summary.rejectedUploads) || 0,
            pendingUploads: Number(summary.pendingUploads) || 0,
            hiddenAssets: Number(summary.hiddenAssets) || 0,
            totalAssets: Number(summary.totalAssets) || 0,
            activeApiKeys: Number(summary.activeApiKeys) || 0,
            revokedApiKeys: Number(summary.revokedApiKeys) || 0,
            passkeyCount: Number(summary.passkeyCount) || 0,
            oauthProviders: Array.isArray(summary.oauthProviders) ? [...summary.oauthProviders] : [],
            accountAgeDays,
            lastLoginAt: user.lastLoginAt ?? null
        };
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

    router.get("/users/:usernameOrId", async (req, res) => {
        const lang = getLang(req);
        try {
            const target = await findUserByIdentifier(repository, req.params.usernameOrId);
            if (!target) {
                return res.status(404).json({
                    success: false,
                    code: "admin_user_not_found",
                    message: t(lang, "admin.user_not_found")
                });
            }
            const summary = await buildInspectorSummary(target, now());
            return res.json({
                success: true,
                user: { ...toAdminUser(target), ...summary },
                summary
            });
        } catch (error) {
            log("[admin] user inspector failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.patch("/users/:usernameOrId", async (req, res) => {
        const lang = getLang(req);
        const body = isPlainObject(req.body) ? req.body : {};
        const hasOwn = (key) => Object.prototype.hasOwnProperty.call(body, key);
        const hasRole = hasOwn("role");
        const hasStatus = hasOwn("status");
        const hasDisplayName = hasOwn("displayName") || hasOwn("display_name");
        const hasBio = hasOwn("bio");
        const hasRoblox = hasOwn("robloxUserId") || hasOwn("roblox_user_id");

        if (!hasRole && !hasStatus && !hasDisplayName && !hasBio && !hasRoblox) {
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

        let nextDisplayName;
        if (hasDisplayName) {
            const raw = hasOwn("displayName") ? body.displayName : body.display_name;
            if (typeof raw !== "string") {
                return res.status(400).json({ success: false, message: t(lang, "account.invalid_display_name") });
            }
            nextDisplayName = raw.trim();
            if (nextDisplayName.length < 1 || nextDisplayName.length > 48) {
                return res.status(400).json({ success: false, message: t(lang, "account.invalid_display_name") });
            }
        }
        let nextBio;
        if (hasBio) {
            if (typeof body.bio !== "string" || body.bio.length > MAX_BIO_LENGTH) {
                return res.status(400).json({ success: false, message: t(lang, "account.invalid_bio") });
            }
            nextBio = body.bio;
        }
        let nextRobloxUserId = null;
        if (hasRoblox) {
            const raw = hasOwn("robloxUserId") ? body.robloxUserId : body.roblox_user_id;
            if (raw !== null && raw !== undefined && raw !== "") {
                const parsed = validateRobloxUserId(raw);
                if (!parsed.ok) {
                    return res.status(400).json({ success: false, message: t(lang, "account.invalid_roblox_user_id") });
                }
                nextRobloxUserId = parsed.value;
            }
        }

        try {
            const target = await findUserByIdentifier(repository, req.params.usernameOrId);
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
            const changedFields = [];
            let updated = target;
            if (hasDisplayName || hasBio || hasRoblox) {
                if (hasDisplayName) changedFields.push("displayName");
                if (hasBio) changedFields.push("bio");
                if (hasRoblox) changedFields.push("robloxUserId");
                const profileUpdated = await repository.updateUserProfile(
                    target.id,
                    {
                        displayName: hasDisplayName ? nextDisplayName : (target.displayName || target.username),
                        bio: hasBio ? nextBio : (target.bio || ""),
                        robloxUserId: hasRoblox ? nextRobloxUserId : (target.robloxUserId ?? null)
                    },
                    nowDate
                );
                if (profileUpdated) updated = profileUpdated;
            }
            if (hasRole || hasStatus) {
                if (hasRole) changedFields.push("role");
                if (hasStatus) changedFields.push("status");
                const adminUpdated = await repository.updateUserAdmin(
                    target.id,
                    { role: nextRole, status: nextStatus },
                    nowDate
                );
                if (adminUpdated) updated = adminUpdated;
            }

            let revokedSessions = 0;
            if (nextStatus === "suspended" && target.status !== "suspended") {
                revokedSessions = await repository.deleteAllSessionsForUser(target.id);
            }

            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "user",
                targetId: target.publicId,
                action: "admin_user_updated",
                metadata: {
                    username: target.username,
                    role: nextRole,
                    status: nextStatus,
                    revokedSessions,
                    fields: changedFields
                },
                createdAt: nowDate
            }, log);
            if (nextStatus === "suspended" && target.status !== "suspended") {
                await safeAudit(repository, {
                    actorUserId: req.auth.user.id,
                    targetType: "user",
                    targetId: target.publicId,
                    action: "admin_user_suspended",
                    metadata: {
                        username: target.username,
                        revokedSessions
                    },
                    createdAt: nowDate
                }, log);
            }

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

    router.post("/users/:usernameOrId/revoke-sessions", async (req, res) => {
        const lang = getLang(req);
        try {
            const target = await findUserByIdentifier(repository, req.params.usernameOrId);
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
                targetId: target.publicId,
                action: "admin_user_sessions_revoked",
                metadata: {
                    username: target.username,
                    revokedSessions
                },
                createdAt: nowDate
            }, log);
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "user",
                targetId: target.publicId,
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

    router.delete("/users/:usernameOrId", async (req, res) => {
        const lang = getLang(req);
        const body = isPlainObject(req.body) ? req.body : {};
        const confirmUsername = typeof body.confirmUsername === "string"
            ? body.confirmUsername
            : "";
        try {
            const target = await findUserByIdentifier(repository, req.params.usernameOrId);
            if (!target) {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "admin.user_not_found")
                });
            }
            if (target.id === req.auth.user.id) {
                return res.status(409).json({
                    success: false,
                    code: "self_action_forbidden",
                    message: t(lang, "admin.self_delete_forbidden")
                });
            }
            if (target.role === "admin") {
                const adminCount = typeof repository.countUsersByRole === "function"
                    ? await repository.countUsersByRole("admin")
                    : 2;
                if (Number(adminCount) <= 1) {
                    return res.status(409).json({
                        success: false,
                        code: "last_admin_forbidden",
                        message: t(lang, "admin.last_admin_forbidden")
                    });
                }
            }
            if (confirmUsername !== target.username) {
                return res.status(400).json({
                    success: false,
                    code: "confirm_username_mismatch",
                    message: t(lang, "admin.confirm_username_mismatch")
                });
            }
            const ownedAssets = typeof repository.listPublishedAssetsByUserId === "function"
                ? (await repository.listPublishedAssetsByUserId(target.id)) || []
                : [];
            let deleted = false;
            if (typeof repository.deleteUserById === "function") {
                deleted = await repository.deleteUserById(target.id);
            }
            if (!deleted) {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "admin.user_not_found")
                });
            }
            const storage = getStorage();
            if (storage) {
                try {
                    await storage.removePath(storage.avatarDir(target.publicId));
                } catch (error) {
                    log("[admin] avatar cleanup failed:", error && error.message);
                }
                for (const asset of ownedAssets) {
                    if (!asset || asset.sourceType !== "uploaded_model") continue;
                    const key = asset.storageKey || asset.publicId;
                    try {
                        if (STORAGE_ID_RE.test(String(key))) {
                            await storage.removeModelDir(key);
                        }
                        if (STORAGE_ID_RE.test(String(asset.publicId))) {
                            await storage.removeDownloads(asset.publicId);
                        }
                    } catch (error) {
                        log("[admin] model cleanup failed:", error && error.message);
                    }
                }
            }
            const nowDate = now();
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "user",
                targetId: target.publicId,
                action: "admin_user_deleted",
                metadata: {
                    username: target.username,
                    publicId: target.publicId,
                    role: target.role,
                    deletedAssets: ownedAssets.length
                },
                createdAt: nowDate
            }, log);
            return res.json({
                success: true,
                message: t(lang, "admin.user_deleted"),
                deleted: {
                    publicId: target.publicId,
                    username: target.username,
                    deletedAssets: ownedAssets.length
                }
            });
        } catch (error) {
            log("[admin] user delete failed:", error && error.message);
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
            const scoped = await resolveScopedUser(req, res, lang);
            if (!scoped.ok) return;
            const result = await repository.listAdminApiKeys({
                q,
                status,
                userId: scoped.user ? scoped.user.id : null,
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
            const scoped = await resolveScopedUser(req, res, lang);
            if (!scoped.ok) return;
            const result = await repository.listAdminAssets({
                q,
                status,
                userId: scoped.user ? scoped.user.id : null,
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
        const hasOwn = (key) => Object.prototype.hasOwnProperty.call(body, key);
        const hasModeration = hasOwn("moderationStatus") || hasOwn("moderation_status");
        const statusRaw = hasOwn("moderationStatus")
            ? body.moderationStatus
            : body.moderation_status;
        if (hasModeration && (typeof statusRaw !== "string" || !MODERATION_STATUSES.includes(statusRaw))) {
            return res.status(400).json({
                success: false,
                message: t(lang, "admin.invalid_status")
            });
        }
        const hasReason = hasOwn("moderationReason") || hasOwn("moderation_reason");
        const reasonRaw = hasOwn("moderationReason")
            ? body.moderationReason
            : body.moderation_reason;
        const reason = validateModerationReason(reasonRaw);
        if (!reason.ok) {
            return res.status(400).json({
                success: false,
                message: t(lang, "admin.invalid_moderation_reason")
            });
        }

        const metadataChanges = {};
        const fields = [];
        if (hasOwn("title")) {
            const parsed = validateTitle(body.title);
            if (!parsed.ok) return res.status(400).json({ success: false, message: t(lang, "asset.invalid_title") });
            metadataChanges.title = parsed.value;
            fields.push("title");
        }
        if (hasOwn("description")) {
            const parsed = validateDescription(body.description);
            if (!parsed.ok) return res.status(400).json({ success: false, message: t(lang, "asset.invalid_description") });
            metadataChanges.description = parsed.value;
            fields.push("description");
        }
        if (hasOwn("tags")) {
            const parsed = validateTags(body.tags);
            if (!parsed.ok) return res.status(400).json({ success: false, message: t(lang, "asset.invalid_tags") });
            metadataChanges.tags = parsed.value;
            fields.push("tags");
        }
        if (hasOwn("category")) {
            const parsed = validateCategory(body.category, { allowDefault: false });
            if (!parsed.ok) return res.status(400).json({ success: false, message: t(lang, "upload.invalid_category") });
            metadataChanges.category = parsed.value;
            fields.push("category");
        }
        if (hasOwn("license")) {
            const parsed = validateLicense(body.license, { allowDefault: false });
            if (!parsed.ok) return res.status(400).json({ success: false, message: t(lang, "upload.invalid_license") });
            metadataChanges.license = parsed.value;
            fields.push("license");
        }
        if (hasOwn("visibility")) {
            const parsed = validateVisibility(body.visibility, { allowDefault: false });
            if (!parsed.ok) return res.status(400).json({ success: false, message: t(lang, "asset.invalid_visibility") });
            metadataChanges.visibility = parsed.value;
            fields.push("visibility");
        }
        const hasMetadata = fields.length > 0;
        if (!hasMetadata && !hasModeration) {
            return res.status(400).json({
                success: false,
                message: t(lang, "admin.no_changes")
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
            const nowDate = now();
            if (!hasMetadata) {
                const nextReason = statusRaw === "active"
                    ? (hasReason ? reason.value : null)
                    : (hasReason ? reason.value : (target.moderationReason ?? null));
                const updated = await repository.moderatePublishedAsset(
                    publicId,
                    { moderationStatus: statusRaw, moderationReason: nextReason },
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
            }

            const changes = { ...metadataChanges };
            let nextStatus = target.moderationStatus || "active";
            let nextReason = target.moderationReason ?? null;
            if (hasModeration) {
                nextStatus = statusRaw;
                nextReason = statusRaw === "active"
                    ? (hasReason ? reason.value : null)
                    : (hasReason ? reason.value : (target.moderationReason ?? null));
                changes.moderationStatus = nextStatus;
                changes.moderationReason = nextReason;
            } else if (hasReason) {
                nextReason = reason.value;
                changes.moderationReason = nextReason;
            }
            let updated = null;
            if (typeof repository.updatePublishedAssetAdmin === "function") {
                updated = await repository.updatePublishedAssetAdmin(publicId, changes, nowDate);
            }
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
                action: "admin_asset_updated",
                metadata: {
                    title: updated.title,
                    fields,
                    moderationStatus: nextStatus,
                    ownerUsername: target.author ? target.author.username : null
                },
                createdAt: nowDate
            }, log);
            if (hasModeration) {
                await safeAudit(repository, {
                    actorUserId: req.auth.user.id,
                    targetType: "asset",
                    targetId: publicId,
                    action: "admin_asset_moderated",
                    metadata: {
                        title: updated.title,
                        moderationStatus: nextStatus,
                        moderationReason: nextReason,
                        ownerUsername: target.author ? target.author.username : null
                    },
                    createdAt: nowDate
                }, log);
            }
            return res.json({
                success: true,
                message: t(lang, hasModeration ? "admin.asset_moderated" : "admin.asset_updated"),
                asset: toPublicAsset(updated, { includeModeration: true })
            });
        } catch (error) {
            log("[admin] asset update failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.post("/assets/:publicId/transfer", async (req, res) => {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string" ? req.params.publicId.trim() : "";
        const body = isPlainObject(req.body) ? req.body : {};
        const targetUsername = typeof body.targetUsername === "string"
            ? body.targetUsername.trim().toLowerCase()
            : "";
        if (!targetUsername || targetUsername.length > 64) {
            return res.status(400).json({
                success: false,
                message: t(lang, "admin.transfer_invalid_target")
            });
        }
        try {
            const asset = await repository.findPublishedAssetByPublicId(publicId, null);
            if (!asset) {
                return res.status(404).json({ success: false, message: t(lang, "admin.asset_not_found") });
            }
            const target = await repository.findUserByUsername(targetUsername);
            if (!target) {
                return res.status(404).json({ success: false, message: t(lang, "admin.user_not_found") });
            }
            if (target.status !== "active") {
                return res.status(409).json({
                    success: false,
                    code: "target_suspended",
                    message: t(lang, "admin.target_suspended")
                });
            }
            if (Number(target.id) === Number(asset.userId)) {
                return res.status(400).json({
                    success: false,
                    code: "asset_same_owner",
                    message: t(lang, "admin.asset_same_owner")
                });
            }
            const nowDate = now();
            const updated = await repository.transferPublishedAsset(publicId, target.id, nowDate);
            if (!updated) {
                return res.status(404).json({ success: false, message: t(lang, "admin.asset_not_found") });
            }
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "asset",
                targetId: publicId,
                action: "admin_asset_transferred",
                metadata: {
                    title: asset.title,
                    fromUsername: asset.author ? asset.author.username : null,
                    toUsername: target.username,
                    publicId
                },
                createdAt: nowDate
            }, log);
            return res.json({
                success: true,
                message: t(lang, "admin.asset_transferred"),
                asset: toPublicAsset(updated, { includeModeration: true })
            });
        } catch (error) {
            log("[admin] asset transfer failed:", error && error.message);
            return res.status(500).json({ success: false, message: t(lang, "error.internal") });
        }
    });

    router.delete("/assets/:publicId", async (req, res) => {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string" ? req.params.publicId.trim() : "";
        try {
            const asset = await repository.findPublishedAssetByPublicId(publicId, null);
            if (!asset) {
                return res.status(404).json({ success: false, message: t(lang, "admin.asset_not_found") });
            }
            const deleted = await deleteAssetRecord(asset);
            if (!deleted) {
                return res.status(404).json({ success: false, message: t(lang, "admin.asset_not_found") });
            }
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "asset",
                targetId: publicId,
                action: "admin_asset_deleted",
                metadata: {
                    title: asset.title,
                    ownerUsername: asset.author ? asset.author.username : null,
                    publicId,
                    storageKey: asset.storageKey ?? null
                },
                createdAt: now()
            }, log);
            return res.json({
                success: true,
                message: t(lang, "admin.asset_deleted")
            });
        } catch (error) {
            log("[admin] asset delete failed:", error && error.message);
            return res.status(500).json({ success: false, message: t(lang, "error.internal") });
        }
    });

    router.post("/assets/bulk", async (req, res) => {
        const lang = getLang(req);
        const body = isPlainObject(req.body) ? req.body : {};
        const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
        const allowed = ["approve", "reject", "hide", "restore", "delete"];
        if (!allowed.includes(action)) {
            return res.status(400).json({ success: false, message: t(lang, "admin.bulk_invalid_action") });
        }
        const publicIds = Array.isArray(body.publicIds)
            ? body.publicIds.filter((id) => typeof id === "string" && PUBLIC_ID_RE.test(id.trim())).map((id) => id.trim())
            : [];
        if (!publicIds.length || publicIds.length > MAX_BULK_ASSETS) {
            return res.status(400).json({ success: false, message: t(lang, "admin.bulk_invalid_ids") });
        }
        const reasonRaw = body.reason;
        if (action === "reject" && (typeof reasonRaw !== "string" || !reasonRaw.trim())) {
            return res.status(400).json({
                success: false,
                code: "review_reason_required",
                message: t(lang, "review.reason_required")
            });
        }
        const succeeded = [];
        const failed = [];
        for (const publicId of [...new Set(publicIds)]) {
            try {
                const nowDate = now();
                if (action === "approve") {
                    await getMediaService().approveAsset(publicId, req.auth.user, reasonRaw);
                } else if (action === "reject") {
                    await getMediaService().rejectAsset(publicId, req.auth.user, reasonRaw);
                } else {
                    const asset = await repository.findPublishedAssetByPublicId(publicId, null);
                    if (!asset) {
                        const err = new Error("asset_not_found");
                        err.code = "asset_not_found";
                        err.status = 404;
                        throw err;
                    }
                    if (action === "delete") {
                        const deleted = await deleteAssetRecord(asset);
                        if (!deleted) {
                            const err = new Error("asset_not_found");
                            err.code = "asset_not_found";
                            throw err;
                        }
                        await safeAudit(repository, {
                            actorUserId: req.auth.user.id,
                            targetType: "asset",
                            targetId: publicId,
                            action: "admin_asset_deleted",
                            metadata: {
                                title: asset.title,
                                ownerUsername: asset.author ? asset.author.username : null,
                                publicId,
                                storageKey: asset.storageKey ?? null,
                                bulk: true
                            },
                            createdAt: nowDate
                        }, log);
                    } else {
                        const reason = validateModerationReason(reasonRaw);
                        if (!reason.ok) {
                            const err = new Error("invalid_moderation_reason");
                            err.code = "invalid_moderation_reason";
                            throw err;
                        }
                        const nextStatus = action === "hide" ? "hidden" : "active";
                        const updated = await repository.moderatePublishedAsset(
                            publicId,
                            {
                                moderationStatus: nextStatus,
                                moderationReason: nextStatus === "hidden" ? reason.value : null
                            },
                            nowDate
                        );
                        if (!updated) {
                            const err = new Error("asset_not_found");
                            err.code = "asset_not_found";
                            throw err;
                        }
                        await safeAudit(repository, {
                            actorUserId: req.auth.user.id,
                            targetType: "asset",
                            targetId: publicId,
                            action: "admin_asset_moderated",
                            metadata: {
                                title: asset.title,
                                moderationStatus: nextStatus,
                                moderationReason: nextStatus === "hidden" ? reason.value : null,
                                ownerUsername: asset.author ? asset.author.username : null,
                                bulk: true
                            },
                            createdAt: nowDate
                        }, log);
                    }
                }
                succeeded.push(publicId);
            } catch (error) {
                const code = error && error.code ? error.code : "failed";
                let message = error && error.message ? error.message : t(lang, "admin.bulk_item_failed");
                if (error && error.name === "UploadError") {
                    const key = error.messageKey || "upload.failed";
                    const translated = t(lang, key);
                    message = translated === key ? t(lang, "upload.failed") : translated;
                }
                failed.push({ publicId, code, message });
            }
        }
        return res.json({
            success: true,
            message: t(lang, "admin.bulk_complete"),
            succeeded,
            failed
        });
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
            const scoped = await resolveScopedUser(req, res, lang);
            if (!scoped.ok) return;
            const result = await repository.listAuditLogs({
                action,
                userId: scoped.user ? scoped.user.id : null,
                userPublicId: scoped.user ? scoped.user.publicId : null,
                limit,
                offset
            });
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

    async function buildSiteControlsResponse(detailed) {
        const metadata = {};
        for (const key of Object.keys(detailed.values)) {
            const meta = detailed.meta[key] || {};
            let updatedByUsername = null;
            if (meta.updatedByUserId && typeof repository.findUserById === "function") {
                try {
                    const user = await repository.findUserById(meta.updatedByUserId);
                    updatedByUsername = user ? user.username : null;
                } catch {
                    // Best-effort enrichment.
                }
            }
            metadata[key] = {
                updatedAt: meta.updatedAt ?? null,
                updatedByUserId: meta.updatedByUserId ?? null,
                updatedByUsername
            };
        }
        return {
            settings: detailed.settings,
            metadata,
            updated: metadata,
            cache: detailed.cache,
            diskUsage: await computeDiskUsage()
        };
    }

    router.get("/site-controls", async (req, res) => {
        const lang = getLang(req);
        try {
            const detailed = await siteSettings.getDetailed();
            const payload = await buildSiteControlsResponse(detailed);
            return res.json({ success: true, ...payload });
        } catch (error) {
            log("[admin] site controls read failed:", error && error.message);
            return res.status(500).json({ success: false, message: t(lang, "error.internal") });
        }
    });

    router.patch("/site-controls", async (req, res) => {
        const lang = getLang(req);
        const body = isPlainObject(req.body) ? req.body : {};
        try {
            const result = await siteSettings.update(body, req.auth.user.id);
            if (!result.ok) {
                const messageKey = result.code === "no_changes"
                    ? "admin.no_changes"
                    : result.code === "invalid_request"
                        ? "auth.invalid_request"
                        : "admin.invalid_site_control";
                return res.status(400).json({
                    success: false,
                    code: result.code,
                    message: t(lang, messageKey)
                });
            }
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "site",
                targetId: "controls",
                action: "admin_site_controls_updated",
                metadata: {
                    changedKeys: result.changedKeys
                },
                createdAt: now()
            }, log);
            const detailed = await siteSettings.getDetailed();
            const payload = await buildSiteControlsResponse(detailed);
            return res.json({
                success: true,
                message: t(lang, "admin.site_controls_updated"),
                changedKeys: result.changedKeys,
                ...payload
            });
        } catch (error) {
            log("[admin] site controls update failed:", error && error.message);
            return res.status(500).json({ success: false, message: t(lang, "error.internal") });
        }
    });

    router.post("/site-controls/prune", async (req, res) => {
        const lang = getLang(req);
        try {
            const nowDate = now();
            const mediaService = getMediaService();
            const storage = getStorage();
            const counts = await runStoragePrune({
                repository,
                mediaService,
                storage,
                now: nowDate
            });
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "site",
                targetId: "prune",
                action: "admin_site_controls_pruned",
                metadata: counts,
                createdAt: nowDate
            }, log);
            return res.json({
                success: true,
                message: t(lang, "admin.prune_complete"),
                counts,
                ...counts
            });
        } catch (error) {
            log("[admin] site controls prune failed:", error && error.message);
            return res.status(500).json({ success: false, message: t(lang, "error.internal") });
        }
    });

    router.post("/site-controls/flush-cache", async (req, res) => {
        const lang = getLang(req);
        try {
            const flushed = await siteSettings.flush();
            let profileCacheCleared = false;
            const profileService = runtime.profileService;
            if (profileService && typeof profileService.clearCache === "function") {
                profileService.clearCache();
                profileCacheCleared = true;
            }
            let runtimeFlushed = false;
            if (typeof runtime.flushCaches === "function") {
                await runtime.flushCaches();
                runtimeFlushed = true;
            }
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "site",
                targetId: "cache",
                action: "admin_cache_flushed",
                metadata: {
                    siteSettings: true,
                    profileCacheCleared,
                    runtimeFlushed
                },
                createdAt: now()
            }, log);
            return res.json({
                success: true,
                message: t(lang, "admin.cache_flushed"),
                flushed: {
                    siteSettings: true,
                    profileCache: profileCacheCleared,
                    runtime: runtimeFlushed,
                    cache: flushed.cache
                }
            });
        } catch (error) {
            log("[admin] cache flush failed:", error && error.message);
            return res.status(500).json({ success: false, message: t(lang, "error.internal") });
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
