"use strict";

// Media storage routes and upload lifecycle:
//   - profile picture upload/remove (/api/account/avatar)
//   - 3D model upload with worker validation (/api/account/assets/upload)
//   - media serving (/api/media/avatars/*, /api/media/models/{approved,pending}/*)
//   - approved model downloads / on-demand conversion
//   - admin review queue approve/reject operations

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const Busboy = require("busboy");
const JSZip = require("jszip");
const { getLang, t } = require("./i18n");
const { parsePositiveNumber } = require("./config");
const { getRoleLimits } = require("./roles");
const { createFixedWindowLimiter } = require("./rate-limit");
const { createStorage, pathExists, directorySize, copyDirectory } = require("./storage");
const { validateInWorker, ValidationError } = require("./upload-validator");
const { createSessionMiddleware, isAllowedOrigin } = require("./auth");
const {
    toPublicAsset,
    validateTitle,
    validateDescription,
    validateRobloxUserId,
    validateRobloxUsername,
    validateTags,
    validateThumbnailUrl,
    validateVisibility
} = require("./assets");
const { getSharedPool } = require("./worker/shared-pool");

const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const USER_PUBLIC_ID_RE = /^[A-Za-z0-9_-]{8,24}$/;
const AVATAR_FILENAME_RE = /^[a-f0-9]{16}\.webp$/;
const CATEGORIES = Object.freeze(["avatar", "accessory", "rig", "clothing", "other"]);
const LICENSE_RE = /^[a-z0-9_-]{1,32}$/;
const REVIEW_STATUSES = Object.freeze(["pending_review", "approved", "rejected", "hidden", "all"]);
const MODEL_FILE_RE = /^(model\.obj|model\.mtl|source\.glb|thumb\.webp)$/;
const MODEL_TEXTURE_RE = /^textures\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const CONVERSION_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const REVIEW_NOTE_MAX = 280;

class UploadError extends Error {
    constructor(status, code, messageKey, details = null) {
        super(messageKey || code);
        this.name = "UploadError";
        this.status = status;
        this.code = code;
        this.messageKey = messageKey || "upload.failed";
        this.details = details;
    }
}

function buildAvatarUrl(avatarKey) {
    if (typeof avatarKey !== "string" || !avatarKey) {
        return null;
    }
    const match = /^([A-Za-z0-9_-]{8,24})\/([a-f0-9]{16}\.webp)$/.exec(avatarKey);
    if (!match) {
        return null;
    }
    return `/api/media/avatars/${match[1]}/${match[2]}`;
}

function buildModelMediaPath(status, publicId, relativePath) {
    if (!PUBLIC_ID_RE.test(String(publicId || "")) || !status) {
        return null;
    }
    return `/api/media/models/${status}/${publicId}/${relativePath}`;
}

function buildAssetMediaThumbnailUrl(asset) {
    if (!asset || !asset.thumbKey || !PUBLIC_ID_RE.test(String(asset.publicId || ""))) {
        return null;
    }
    const status = asset.reviewStatus === "approved" && asset.moderationStatus === "active"
        ? "approved"
        : "pending";
    return buildModelMediaPath(status, asset.publicId, "thumb.webp");
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseCookies(header) {
    const cookies = {};
    if (typeof header !== "string" || !header) {
        return cookies;
    }
    for (const part of header.split(";")) {
        const index = part.indexOf("=");
        if (index === -1) continue;
        const name = part.slice(0, index).trim();
        if (!name) continue;
        let value = part.slice(index + 1).trim();
        if (value.startsWith("\"") && value.endsWith("\"")) {
            value = value.slice(1, -1);
        }
        cookies[name] = value;
    }
    return cookies;
}

async function resolveOptionalUser(req, repository, config, now) {
    try {
        if (!repository || !config || !config.available) {
            return null;
        }
        const cookies = parseCookies(req.headers && req.headers.cookie);
        const rawToken = cookies[config.sessionCookieName || "aae_session"];
        if (!rawToken) {
            return null;
        }
        const sessionId = crypto.createHash("sha256").update(String(rawToken)).digest("hex");
        const found = await repository.findSessionWithUser(sessionId);
        if (!found || !found.session || !found.user) {
            return null;
        }
        const expiresAt = new Date(found.session.expiresAt).getTime();
        if (!Number.isFinite(expiresAt) || expiresAt <= now().getTime()) {
            return null;
        }
        if (found.user.status !== "active") {
            return null;
        }
        return found.user;
    } catch {
        return null;
    }
}

function sanitizeDownloadStem(value, fallback) {
    const raw = String(value || "").trim();
    let cleaned = raw
        .replace(/[\\/:*?"<>|\r\n\x00-\x1f]/g, "_")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
    cleaned = cleaned.replace(/^\.+/, "").replace(/\.+$/, "");
    return cleaned || fallback;
}

function validateCategory(raw, { allowDefault = true } = {}) {
    if ((raw === undefined || raw === null || raw === "") && allowDefault) {
        return { ok: true, value: "avatar" };
    }
    if (typeof raw !== "string" || !CATEGORIES.includes(raw.trim().toLowerCase())) {
        return { ok: false };
    }
    return { ok: true, value: raw.trim().toLowerCase() };
}

function validateLicense(raw, { allowDefault = true } = {}) {
    if ((raw === undefined || raw === null || raw === "") && allowDefault) {
        return { ok: true, value: "personal_use" };
    }
    if (typeof raw !== "string") {
        return { ok: false };
    }
    const value = raw.trim().toLowerCase();
    if (!LICENSE_RE.test(value)) {
        return { ok: false };
    }
    return { ok: true, value };
}

function validateReviewNote(raw, { required = false } = {}) {
    if (raw === undefined || raw === null) {
        if (required) {
            return { ok: false };
        }
        return { ok: true, value: null };
    }
    if (typeof raw !== "string") {
        return { ok: false };
    }
    const value = raw.trim();
    if (required && value.length < 1) {
        return { ok: false };
    }
    if (value.length > REVIEW_NOTE_MAX) {
        return { ok: false };
    }
    return { ok: true, value: value || null };
}

function parseTagsField(raw) {
    if (raw === undefined || raw === null || raw === "") {
        return [];
    }
    if (Array.isArray(raw)) {
        return raw;
    }
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed) return [];
        if (trimmed.startsWith("[")) {
            try {
                const parsed = JSON.parse(trimmed);
                return Array.isArray(parsed) ? parsed : null;
            } catch {
                return null;
            }
        }
        return trimmed.split(",").map((entry) => entry.trim()).filter(Boolean);
    }
    return null;
}

function validationErrorResponse(lang, error) {
    const code = error && error.code ? error.code : "upload.validation_failed";
    const key = `upload.${code}`;
    const translated = t(lang, key);
    const message = translated === key
        ? (error && error.message) || t(lang, "upload.validation_failed")
        : translated;
    return {
        success: false,
        code,
        message,
        errors: Array.isArray(error && error.errors)
            ? error.errors
            : [{ code, message }]
    };
}

function createMediaService(options = {}) {
    const repository = options.repository;
    const config = options.config || {};
    const storageConfig = options.storageConfig || {};
    const storage = options.storage || createStorage(storageConfig);
    const now = typeof options.now === "function" ? options.now : () => new Date();
    const log = typeof options.log === "function" ? options.log : () => {};
    const pool = options.pool || null;
    const conversionLocks = new Map();

    async function audit(entry) {
        if (!repository || typeof repository.createAuditLog !== "function") return;
        try {
            await repository.createAuditLog(entry);
        } catch (error) {
            log("[media] audit log write failed:", error && error.message);
        }
    }

    function getConversionPool() {
        return pool || getSharedPool();
    }

    function effectiveUserQuotaBytes(role) {
        const base = getRoleLimits("user");
        const roleLimits = getRoleLimits(role);
        const configured = Number(storageConfig.userStorageQuotaBytes) || base.storageQuotaBytes;
        const ratio = base.storageQuotaBytes > 0
            ? roleLimits.storageQuotaBytes / base.storageQuotaBytes
            : 1;
        return Math.max(1, Math.round(configured * ratio));
    }

    function effectivePendingUploads(role) {
        const base = getRoleLimits("user");
        const roleLimits = getRoleLimits(role);
        const configured = Number(storageConfig.maxPendingUploadsPerUser) || base.maxPendingUploads;
        const ratio = base.maxPendingUploads > 0
            ? roleLimits.maxPendingUploads / base.maxPendingUploads
            : 1;
        return Math.max(1, Math.round(configured * ratio));
    }

    async function countPendingUploads(userId) {
        if (typeof repository.listPublishedAssetsByUserId === "function") {
            const assets = await repository.listPublishedAssetsByUserId(userId);
            return (assets || []).filter((asset) =>
                asset.sourceType === "uploaded_model" &&
                (asset.reviewStatus === "pending_review" || asset.reviewStatus === "validating")
            ).length;
        }
        return 0;
    }

    async function checkStorageBudget(user, newBytes, { replacingAvatarKey = null } = {}) {
        await storage.ensureDirs();
        const globalUsed = await storage.storageUsageBytes();
        let adjustedGlobal = globalUsed;
        let adjustedUserUsed = 0;
        const userAssets = typeof repository.listPublishedAssetsByUserId === "function"
            ? await repository.listPublishedAssetsByUserId(user.id)
            : [];
        const assetIds = (userAssets || [])
            .filter((asset) => asset.sourceType === "uploaded_model")
            .map((asset) => asset.publicId);
        adjustedUserUsed = await storage.userUsageBytes(user.publicId, assetIds);
        if (replacingAvatarKey) {
            const oldMatch = /^([A-Za-z0-9_-]{8,24})\/([a-f0-9]{16}\.webp)$/.exec(replacingAvatarKey);
            if (oldMatch) {
                try {
                    const oldPath = storage.avatarPath(oldMatch[1], oldMatch[2]);
                    const stat = await fsp.stat(oldPath);
                    adjustedGlobal -= stat.size;
                    adjustedUserUsed -= stat.size;
                } catch {
                    // Old file already gone.
                }
            }
        }
        const maxGlobal = Number(storageConfig.storageMaxBytes) || 1073741824;
        const maxUser = effectiveUserQuotaBytes(user.role);
        if (adjustedGlobal + newBytes > maxGlobal) {
            throw new UploadError(413, "storage_full", "upload.storage_full");
        }
        if (adjustedUserUsed + newBytes > maxUser) {
            throw new UploadError(413, "storage_quota", "upload.storage_quota");
        }
    }

    async function parseMultipart(req, {
        allowedFields = [],
        allowedFiles = [],
        maxFiles = 1,
        maxFieldBytes = 4096,
        maxFields = 20,
        maxFileBytes = 2 * 1024 * 1024
    } = {}) {
        if (!req.is("multipart/form-data")) {
            throw new UploadError(415, "upload_invalid_content_type", "upload.invalid_content_type");
        }
        await storage.ensureDirs();
        const fields = {};
        const files = {};
        const tempPaths = [];
        const writePromises = [];
        let parseError = null;

        const cleanupTemp = async () => {
            for (const tempPath of tempPaths) {
                await fsp.rm(tempPath, { force: true }).catch(() => {});
            }
        };

        try {
            await new Promise((resolve, reject) => {
                let finished = false;
                const finish = (err) => {
                    if (finished) return;
                    finished = true;
                    if (err) reject(err);
                    else resolve();
                };
                let busboy;
                try {
                    busboy = Busboy({
                        headers: req.headers,
                        defParamCharset: "utf8",
                        limits: {
                            fileSize: maxFileBytes,
                            files: maxFiles,
                            fields: maxFields,
                            fieldSize: maxFieldBytes,
                            parts: maxFiles + maxFields + 2
                        }
                    });
                } catch {
                    finish(new UploadError(400, "upload_invalid_multipart", "upload.invalid_multipart"));
                    return;
                }

                busboy.on("field", (name, value) => {
                    if (!allowedFields.includes(name)) {
                        parseError = new UploadError(400, "upload_unknown_field", "upload.unknown_field");
                        return;
                    }
                    if (typeof value === "string" && Buffer.byteLength(value) > maxFieldBytes) {
                        parseError = new UploadError(413, "upload_field_too_large", "upload.field_too_large");
                        return;
                    }
                    fields[name] = value;
                });

                busboy.on("file", (name, stream, info) => {
                    if (!allowedFiles.includes(name)) {
                        parseError = new UploadError(400, "upload_unknown_file", "upload.unknown_file");
                        stream.resume();
                        return;
                    }
                    if (files[name]) {
                        parseError = new UploadError(400, "upload_duplicate_file", "upload.duplicate_file");
                        stream.resume();
                        return;
                    }
                    const tempPath = storage.tmpFile(`up-${name}`);
                    tempPaths.push(tempPath);
                    const writePromise = new Promise((resolveWrite, rejectWrite) => {
                        const out = fs.createWriteStream(tempPath);
                        let size = 0;
                        let truncated = false;
                        stream.on("data", (chunk) => {
                            size += chunk.length;
                        });
                        stream.on("limit", () => {
                            truncated = true;
                        });
                        stream.on("error", (err) => {
                            out.destroy();
                            rejectWrite(new UploadError(400, "upload_stream_failed", "upload.invalid_multipart"));
                        });
                        out.on("error", () => {
                            rejectWrite(new UploadError(500, "upload_write_failed", "upload.failed"));
                        });
                        out.on("finish", () => {
                            if (truncated) {
                                rejectWrite(new UploadError(413, "upload_too_large", "upload.too_large"));
                                return;
                            }
                            files[name] = {
                                path: tempPath,
                                filename: info && info.filename ? String(info.filename) : "",
                                mimetype: info && info.mimeType ? String(info.mimeType) : "",
                                size
                            };
                            resolveWrite();
                        });
                        stream.pipe(out);
                    });
                    writePromises.push(writePromise);
                });

                busboy.on("filesLimit", () => {
                    parseError = new UploadError(400, "upload_too_many_files", "upload.too_many_files");
                });
                busboy.on("fieldsLimit", () => {
                    parseError = new UploadError(400, "upload_too_many_fields", "upload.too_many_fields");
                });
                busboy.on("partsLimit", () => {
                    parseError = new UploadError(400, "upload_too_many_parts", "upload.too_many_parts");
                });
                busboy.on("error", () => {
                    finish(new UploadError(400, "upload_invalid_multipart", "upload.invalid_multipart"));
                });
                req.on("aborted", () => {
                    finish(new UploadError(400, "upload_aborted", "upload.invalid_multipart"));
                });
                busboy.on("close", () => {
                    Promise.all(writePromises)
                        .then(() => {
                            if (parseError) finish(parseError);
                            else finish();
                        })
                        .catch((err) => finish(err));
                });
                req.pipe(busboy);
            });
        } catch (error) {
            await cleanupTemp();
            throw error;
        }

        return {
            fields,
            files,
            cleanup: cleanupTemp
        };
    }

    function mediaHeaders(res, { cacheControl, contentType }) {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        if (cacheControl) {
            res.setHeader("Cache-Control", cacheControl);
        }
        if (contentType) {
            res.setHeader("Content-Type", contentType);
        }
    }

    // ------------------------------------------------------------------
    // Avatars
    // ------------------------------------------------------------------

    async function uploadAvatar(req, res) {
        const lang = getLang(req);
        const user = req.auth.user;
        let parsed = null;
        try {
            parsed = await parseMultipart(req, {
                allowedFields: [],
                allowedFiles: ["avatar"],
                maxFiles: 1,
                maxFileBytes: Number(storageConfig.avatarUploadMaxBytes) || 2097152
            });
            const file = parsed.files.avatar;
            if (!file) {
                throw new UploadError(400, "avatar_missing", "upload.avatar_missing");
            }
            const validated = await validateInWorker({
                kind: "image",
                inputPath: file.path,
                filename: file.filename,
                mimetype: file.mimetype,
                maxBytes: Number(storageConfig.avatarUploadMaxBytes) || 2097152,
                maxDimension: 4096,
                maxPixels: 4096 * 4096,
                resizeMax: 512,
                label: "avatar"
            });
            await checkStorageBudget(user, validated.bytes, {
                replacingAvatarKey: user.avatarKey || null
            });
            const key = `${user.publicId}/${validated.hash16}.webp`;
            const target = storage.avatarPath(user.publicId, `${validated.hash16}.webp`);
            await fsp.mkdir(path.dirname(target), { recursive: true });
            const existed = await pathExists(target);
            const tempWrite = `${target}.tmp-${crypto.randomBytes(4).toString("hex")}`;
            try {
                await fsp.writeFile(tempWrite, validated.buffer);
                await fsp.rename(tempWrite, target);
            } catch (error) {
                await fsp.rm(tempWrite, { force: true }).catch(() => {});
                throw error;
            }
            let updated;
            try {
                updated = await repository.updateUserAvatarKey(user.id, key, now());
            } catch (error) {
                if (!existed) {
                    await fsp.rm(target, { force: true }).catch(() => {});
                }
                throw error;
            }
            const oldKey = user.avatarKey || null;
            if (oldKey && oldKey !== key) {
                const oldMatch = /^([A-Za-z0-9_-]{8,24})\/([a-f0-9]{16}\.webp)$/.exec(oldKey);
                if (oldMatch && oldMatch[1] === user.publicId) {
                    await fsp.rm(storage.avatarPath(oldMatch[1], oldMatch[2]), { force: true }).catch(() => {});
                }
            }
            await audit({
                actorUserId: user.id,
                targetType: "user",
                targetId: user.publicId,
                action: "avatar_updated",
                metadata: { hash: validated.hash16, bytes: validated.bytes },
                createdAt: now()
            });
            const avatarUrl = buildAvatarUrl(key);
            return res.json({
                success: true,
                message: t(lang, "avatar.updated"),
                avatarUrl,
                user: updated ? { avatarUrl } : undefined
            });
        } catch (error) {
            if (error instanceof ValidationError) {
                return res.status(422).json(validationErrorResponse(lang, error));
            }
            if (error instanceof UploadError) {
                return res.status(error.status).json({
                    success: false,
                    code: error.code,
                    message: t(lang, error.messageKey)
                });
            }
            log("[media] avatar upload failed:", error && error.message);
            return res.status(500).json({
                success: false,
                code: "upload_failed",
                message: t(lang, "error.internal")
            });
        } finally {
            if (parsed) await parsed.cleanup();
        }
    }

    async function removeAvatar(req, res) {
        const lang = getLang(req);
        const user = req.auth.user;
        try {
            const oldKey = user.avatarKey || null;
            await repository.updateUserAvatarKey(user.id, null, now());
            if (oldKey) {
                const oldMatch = /^([A-Za-z0-9_-]{8,24})\/([a-f0-9]{16}\.webp)$/.exec(oldKey);
                if (oldMatch && oldMatch[1] === user.publicId) {
                    await fsp.rm(storage.avatarPath(oldMatch[1], oldMatch[2]), { force: true }).catch(() => {});
                }
            }
            await audit({
                actorUserId: user.id,
                targetType: "user",
                targetId: user.publicId,
                action: "avatar_removed",
                metadata: {},
                createdAt: now()
            });
            return res.json({
                success: true,
                message: t(lang, "avatar.removed"),
                avatarUrl: null
            });
        } catch (error) {
            log("[media] avatar remove failed:", error && error.message);
            return res.status(500).json({
                success: false,
                code: "upload_failed",
                message: t(lang, "error.internal")
            });
        }
    }

    // ------------------------------------------------------------------
    // Model uploads
    // ------------------------------------------------------------------

    async function uploadModelAsset(req, res) {
        const lang = getLang(req);
        const user = req.auth.user;
        let parsed = null;
        let publicId = null;
        let stagingDir = null;
        let finalDir = null;
        let createdRow = false;
        try {
            parsed = await parseMultipart(req, {
                allowedFields: [
                    "title", "description", "tags", "category", "license",
                    "visibility", "robloxUserId", "robloxUsername", "autoApprove",
                    "thumbnailUrl"
                ],
                allowedFiles: ["file", "thumbnail"],
                maxFiles: 2,
                maxFileBytes: Math.max(
                    Number(storageConfig.modelUploadMaxBytes) || 15728640,
                    Number(storageConfig.avatarUploadMaxBytes) || 2097152
                )
            });
            const file = parsed.files.file;
            if (!file) {
                throw new UploadError(400, "model_missing_file", "upload.model_missing_file");
            }
            const maxModelBytes = Number(storageConfig.modelUploadMaxBytes) || 15728640;
            if (file.size > maxModelBytes) {
                throw new UploadError(413, "model_too_large", "upload.too_large");
            }
            const fields = parsed.fields || {};
            const title = validateTitle(fields.title);
            if (!title.ok) {
                throw new UploadError(400, "asset_invalid_title", "asset.invalid_title");
            }
            const description = validateDescription(fields.description);
            if (!description.ok) {
                throw new UploadError(400, "asset_invalid_description", "asset.invalid_description");
            }
            const tagsRaw = parseTagsField(fields.tags);
            const tags = validateTags(tagsRaw);
            if (!tags.ok) {
                throw new UploadError(400, "asset_invalid_tags", "asset.invalid_tags");
            }
            const category = validateCategory(fields.category);
            if (!category.ok) {
                throw new UploadError(400, "asset_invalid_category", "upload.invalid_category");
            }
            const license = validateLicense(fields.license);
            if (!license.ok) {
                throw new UploadError(400, "asset_invalid_license", "upload.invalid_license");
            }
            const visibility = validateVisibility(fields.visibility);
            if (!visibility.ok) {
                throw new UploadError(400, "asset_invalid_visibility", "asset.invalid_visibility");
            }
            let robloxUserId = { ok: true, value: null };
            if (fields.robloxUserId !== undefined && fields.robloxUserId !== "") {
                robloxUserId = validateRobloxUserId(fields.robloxUserId);
                if (!robloxUserId.ok) {
                    throw new UploadError(400, "asset_invalid_roblox_user_id", "asset.invalid_roblox_user_id");
                }
            }
            const robloxUsername = validateRobloxUsername(fields.robloxUsername);
            if (!robloxUsername.ok) {
                throw new UploadError(400, "asset_invalid_roblox_username", "asset.invalid_roblox_username");
            }
            const thumbnailUrl = validateThumbnailUrl(fields.thumbnailUrl);
            if (!thumbnailUrl.ok) {
                throw new UploadError(400, "asset_invalid_thumbnail", "asset.invalid_thumbnail");
            }
            const thumbnailFile = parsed.files.thumbnail || null;
            const maxAvatarBytes = Number(storageConfig.avatarUploadMaxBytes) || 2097152;
            if (thumbnailFile && thumbnailFile.size > maxAvatarBytes) {
                throw new UploadError(413, "upload_too_large", "upload.too_large");
            }

            const roleLimits = getRoleLimits(user.role);
            const maxPending = effectivePendingUploads(user.role);
            const pendingCount = await countPendingUploads(user.id);
            if (pendingCount >= maxPending) {
                throw new UploadError(409, "upload_pending_limit", "upload.pending_limit");
            }
            const totalCount = typeof repository.countPublishedAssetsByUserId === "function"
                ? await repository.countPublishedAssetsByUserId(user.id)
                : 0;
            if (totalCount >= roleLimits.maxPublishedAssets) {
                throw new UploadError(409, "asset_limit", "asset.limit");
            }
            await checkStorageBudget(user, file.size + (thumbnailFile ? thumbnailFile.size : 0));

            publicId = crypto.randomBytes(12).toString("base64url");
            stagingDir = storage.stagingModelDir(publicId);
            await storage.removeStaging(publicId);
            const manifest = await validateInWorker({
                kind: "model",
                inputPath: file.path,
                filename: file.filename,
                outputDir: stagingDir,
                maxBytes: maxModelBytes,
                maxUncompressedBytes: Number(storageConfig.modelUncompressedMaxBytes) || 52428800,
                maxTriangles: Number(storageConfig.modelMaxTriangles) || 100000
            });

            let hasThumb = false;
            if (thumbnailFile) {
                const thumbResult = await validateInWorker({
                    kind: "image",
                    inputPath: thumbnailFile.path,
                    filename: thumbnailFile.filename,
                    mimetype: thumbnailFile.mimetype,
                    maxBytes: maxAvatarBytes,
                    maxDimension: 4096,
                    maxPixels: 4096 * 4096,
                    resizeMax: 640,
                    label: "thumbnail"
                });
                await fsp.writeFile(path.join(stagingDir, "thumb.webp"), thumbResult.buffer);
                hasThumb = true;
            }

            // Duplicate SHA-256 is a review warning, never a silent auto-reject.
            if (typeof repository.findPublishedAssetByFileSha256 === "function") {
                const duplicate = await repository.findPublishedAssetByFileSha256(manifest.sha256, publicId);
                if (duplicate) {
                    manifest.duplicateOf = duplicate.publicId;
                    manifest.warnings = Array.isArray(manifest.warnings) ? manifest.warnings : [];
                    manifest.warnings.push(`Duplicate SHA-256 matches existing asset ${duplicate.publicId}`);
                }
            }
            await fsp.writeFile(
                path.join(stagingDir, "manifest.json"),
                JSON.stringify(manifest, null, 2),
                "utf8"
            );

            const actualBytes = await directorySize(stagingDir);
            await checkStorageBudget(user, actualBytes);

            const wantsAutoApprove = ["1", "true", "yes", "on"].includes(
                String(fields.autoApprove || "").trim().toLowerCase()
            );
            const autoApproveTrusted = user.role === "trusted";
            const autoApproveAdmin = user.role === "admin" && wantsAutoApprove;
            const autoApprove = autoApproveTrusted || autoApproveAdmin;
            const targetStatus = autoApprove ? "approved" : "pending";
            finalDir = storage.modelDir(targetStatus, publicId);
            await storage.moveDirectory(stagingDir, finalDir, { overwrite: true });
            stagingDir = null;

            const nowDate = now();
            const created = await repository.createPublishedAsset({
                publicId,
                userId: user.id,
                robloxUserId: robloxUserId.value,
                robloxUsername: robloxUsername.value,
                title: title.value,
                description: description.value,
                tags: tags.value,
                preset: null,
                sourceType: "uploaded_model",
                reviewStatus: autoApprove ? "approved" : "pending_review",
                category: category.value,
                license: license.value,
                sourceFormat: manifest.sourceFormat,
                storageKey: publicId,
                thumbKey: hasThumb ? "thumb.webp" : null,
                fileSha256: manifest.sha256,
                fileSizeBytes: manifest.fileSizeBytes,
                validation: manifest,
                reviewedByUserId: autoApproveAdmin ? user.id : null,
                reviewedAt: autoApprove ? nowDate : null,
                reviewNote: autoApproveTrusted
                    ? "Auto-approved by trusted upload"
                    : (autoApproveAdmin ? "Auto-approved by admin upload" : null),
                thumbnailUrl: thumbnailUrl.value,
                visibility: visibility.value,
                moderationStatus: "active",
                moderationReason: null,
                likeCount: 0,
                createdAt: nowDate,
                updatedAt: nowDate
            });
            createdRow = true;

            await audit({
                actorUserId: user.id,
                targetType: "asset",
                targetId: publicId,
                action: "asset_submitted",
                metadata: {
                    title: created.title,
                    sourceFormat: manifest.sourceFormat,
                    fileSizeBytes: manifest.fileSizeBytes,
                    reviewStatus: created.reviewStatus,
                    sha256: manifest.sha256,
                    duplicateOf: manifest.duplicateOf || null
                },
                createdAt: nowDate
            });
            if (autoApproveAdmin) {
                await audit({
                    actorUserId: user.id,
                    targetType: "asset",
                    targetId: publicId,
                    action: "admin_asset_approved",
                    metadata: {
                        title: created.title,
                        ownerUsername: user.username,
                        sourceFormat: manifest.sourceFormat,
                        reviewNote: "Auto-approved by admin upload"
                    },
                    createdAt: nowDate
                });
            }
            if (autoApproveTrusted) {
                await audit({
                    actorUserId: user.id,
                    targetType: "asset",
                    targetId: publicId,
                    action: "asset_auto_approved_trusted",
                    metadata: {
                        title: created.title,
                        ownerUsername: user.username,
                        sourceFormat: manifest.sourceFormat,
                        reviewNote: "Auto-approved by trusted upload"
                    },
                    createdAt: nowDate
                });
            }
            return res.status(201).json({
                success: true,
                message: t(lang, autoApprove ? "upload.approved" : "upload.submitted"),
                asset: toPublicAsset(created, { includeModeration: true })
            });
        } catch (error) {
            if (stagingDir) {
                await storage.removeStaging(publicId).catch(() => {});
            }
            if (finalDir && !createdRow) {
                await storage.removePath(finalDir).catch(() => {});
            }
            if (error instanceof ValidationError) {
                await audit({
                    actorUserId: user.id,
                    targetType: "asset",
                    targetId: publicId || "upload",
                    action: "asset_upload_rejected_validation",
                    metadata: {
                        code: error.code,
                        errors: error.errors,
                        filename: parsed && parsed.files && parsed.files.file
                            ? parsed.files.file.filename
                            : null
                    },
                    createdAt: now()
                });
                return res.status(422).json(validationErrorResponse(lang, error));
            }
            if (error instanceof UploadError) {
                return res.status(error.status).json({
                    success: false,
                    code: error.code,
                    message: t(lang, error.messageKey),
                    ...(error.details ? { errors: error.details } : {})
                });
            }
            log("[media] model upload failed:", error && error.message);
            return res.status(500).json({
                success: false,
                code: "upload_failed",
                message: t(lang, "error.internal")
            });
        } finally {
            if (parsed) await parsed.cleanup();
        }
    }

    // ------------------------------------------------------------------
    // Media serving
    // ------------------------------------------------------------------

    async function serveAvatar(req, res) {
        const userPublicId = req.params.userPublicId;
        const filename = req.params.filename;
        if (
            typeof userPublicId !== "string" ||
            typeof filename !== "string" ||
            !USER_PUBLIC_ID_RE.test(userPublicId) ||
            !AVATAR_FILENAME_RE.test(filename)
        ) {
            return res.status(400).json({ success: false, code: "invalid_media_path", message: t(getLang(req), "media.invalid_path") });
        }
        try {
            if (!repository) {
                return res.status(404).json({ success: false, code: "media_not_found", message: t(getLang(req), "media.not_found") });
            }
            const user = typeof repository.findUserByPublicId === "function"
                ? await repository.findUserByPublicId(userPublicId)
                : null;
            if (!user || user.avatarKey !== `${userPublicId}/${filename}`) {
                return res.status(404).json({ success: false, code: "media_not_found", message: t(getLang(req), "media.not_found") });
            }
            const target = storage.avatarPath(userPublicId, filename);
            if (!(await pathExists(target))) {
                return res.status(404).json({ success: false, code: "media_not_found", message: t(getLang(req), "media.not_found") });
            }
            mediaHeaders(res, {
                cacheControl: "public, max-age=86400, immutable",
                contentType: "image/webp"
            });
            return res.sendFile(path.resolve(target));
        } catch (error) {
            if (error && error.code === "ESTORAGEUNSAFE") {
                return res.status(400).json({ success: false, code: "invalid_media_path", message: t(getLang(req), "media.invalid_path") });
            }
            log("[media] avatar serve failed:", error && error.message);
            return res.status(500).json({ success: false, message: t(getLang(req), "error.internal") });
        }
    }

    async function serveModel(req, res) {
        const lang = getLang(req);
        const status = req.params.status;
        const assetPublicId = req.params.assetPublicId;
        const rawRelative = req.params.relativePath;
        if (status !== "approved" && status !== "pending") {
            return res.status(404).json({ success: false, message: t(lang, "media.not_found") });
        }
        if (!PUBLIC_ID_RE.test(String(assetPublicId || ""))) {
            return res.status(400).json({ success: false, code: "invalid_media_path", message: t(lang, "media.invalid_path") });
        }
        if (typeof rawRelative !== "string" || !rawRelative) {
            return res.status(400).json({ success: false, code: "invalid_media_path", message: t(lang, "media.invalid_path") });
        }
        let relativePath;
        try {
            relativePath = decodeURIComponent(rawRelative);
        } catch {
            return res.status(400).json({ success: false, code: "invalid_media_path", message: t(lang, "media.invalid_path") });
        }
        if (
            relativePath.includes("\\") ||
            relativePath.includes("\0") ||
            relativePath.includes("..") ||
            relativePath.startsWith("/") ||
            /^[A-Za-z]:/.test(relativePath)
        ) {
            return res.status(400).json({ success: false, code: "invalid_media_path", message: t(lang, "media.invalid_path") });
        }
        const allowlisted = MODEL_FILE_RE.test(relativePath) ||
            (MODEL_TEXTURE_RE.test(relativePath) && !relativePath.split("/").includes(".."));
        if (!allowlisted) {
            return res.status(404).json({ success: false, code: "media_not_found", message: t(lang, "media.not_found") });
        }

        try {
            if (!repository) {
                return res.status(404).json({ success: false, code: "media_not_found", message: t(lang, "media.not_found") });
            }
            const asset = await repository.findPublishedAssetByPublicId(assetPublicId, null);
            if (!asset) {
                return res.status(404).json({ success: false, code: "media_not_found", message: t(lang, "media.not_found") });
            }
            const viewer = await resolveOptionalUser(req, repository, config, now);
            const isOwner = Boolean(viewer && Number(viewer.id) === Number(asset.userId));
            const isAdmin = Boolean(viewer && viewer.role === "admin");

            if (status === "pending") {
                if (!viewer) {
                    return res.status(401).json({ success: false, code: "auth_required", message: t(lang, "auth.required") });
                }
                if (!isOwner && !isAdmin) {
                    return res.status(403).json({ success: false, code: "media_forbidden", message: t(lang, "media.forbidden") });
                }
                if (asset.sourceType !== "uploaded_model") {
                    return res.status(404).json({ success: false, code: "media_not_found", message: t(lang, "media.not_found") });
                }
                const target = storage.modelFilePath("pending", assetPublicId, relativePath);
                if (!(await pathExists(target))) {
                    return res.status(404).json({ success: false, code: "media_not_found", message: t(lang, "media.not_found") });
                }
                mediaHeaders(res, {
                    cacheControl: "private, no-store",
                    contentType: contentTypeFor(relativePath)
                });
                return res.sendFile(path.resolve(target));
            }

            if (
                asset.reviewStatus !== "approved" ||
                asset.moderationStatus !== "active" ||
                asset.sourceType !== "uploaded_model"
            ) {
                return res.status(404).json({ success: false, code: "media_not_found", message: t(lang, "media.not_found") });
            }
            if (asset.visibility !== "public" && !isOwner && !isAdmin) {
                return res.status(404).json({ success: false, code: "media_not_found", message: t(lang, "media.not_found") });
            }
            const target = storage.modelFilePath("approved", assetPublicId, relativePath);
            if (!(await pathExists(target))) {
                return res.status(404).json({ success: false, code: "media_not_found", message: t(lang, "media.not_found") });
            }
            mediaHeaders(res, {
                cacheControl: "public, max-age=3600",
                contentType: contentTypeFor(relativePath)
            });
            return res.sendFile(path.resolve(target));
        } catch (error) {
            if (error && error.code === "ESTORAGEUNSAFE") {
                return res.status(400).json({ success: false, code: "invalid_media_path", message: t(lang, "media.invalid_path") });
            }
            log("[media] model serve failed:", error && error.message);
            return res.status(500).json({ success: false, message: t(lang, "error.internal") });
        }
    }

    function contentTypeFor(relativePath) {
        const lower = relativePath.toLowerCase();
        if (lower.endsWith(".glb")) return "model/gltf-binary";
        if (lower.endsWith(".obj") || lower.endsWith(".mtl")) return "text/plain; charset=utf-8";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".webp")) return "image/webp";
        return "application/octet-stream";
    }

    // ------------------------------------------------------------------
    // Downloads / on-demand conversion for approved uploaded models
    // ------------------------------------------------------------------

    async function ensureObjWorkDir(asset) {
        const workDir = path.join(storage.downloadDir(asset.publicId), "work");
        const marker = path.join(workDir, ".ready");
        if (await pathExists(marker)) {
            return workDir;
        }
        await fsp.mkdir(workDir, { recursive: true });
        const approvedDir = storage.modelDir("approved", asset.publicId);
        await copyDirectory(approvedDir, workDir);
        const objSrc = path.join(workDir, "model.obj");
        if (!(await pathExists(objSrc))) {
            throw new UploadError(404, "model_files_missing", "media.not_found");
        }
        await fsp.copyFile(objSrc, path.join(workDir, "avatar.obj"));
        const mtlSrc = path.join(workDir, "model.mtl");
        if (await pathExists(mtlSrc)) {
            await fsp.copyFile(mtlSrc, path.join(workDir, "avatar.mtl"));
        }
        await fsp.writeFile(marker, String(Date.now()), "utf8");
        return workDir;
    }

    async function convertObjModel(asset, fmt) {
        const cacheDir = storage.downloadDir(asset.publicId);
        const ext = fmt === "gltf" ? "gltf" : fmt;
        const cachePath = path.join(cacheDir, `converted-${fmt}.${ext}`);
        try {
            const stat = await fsp.stat(cachePath);
            if (Date.now() - stat.mtimeMs < CONVERSION_CACHE_MAX_AGE_MS) {
                return cachePath;
            }
        } catch {
            // Not cached yet.
        }
        const lockKey = `${asset.publicId}:${fmt}`;
        if (conversionLocks.has(lockKey)) {
            await conversionLocks.get(lockKey).catch(() => {});
            if (await pathExists(cachePath)) {
                return cachePath;
            }
        }
        const job = (async () => {
            const workDir = await ensureObjWorkDir(asset);
            const conversionPool = getConversionPool();
            const result = await conversionPool.run({
                fmt,
                assetDir: workDir,
                separate: false,
                options: {
                    rig: false,
                    splitParts: true,
                    groupName: "Model",
                    subdivision: 0,
                    moreJoints: false,
                    bendAccessories: false,
                    rigVersion: "classic",
                    embedTextures: true,
                    excludeSubdivision: []
                }
            });
            let buffer;
            if (result.kind === "glb" || result.kind === "fbx") {
                buffer = Buffer.from(result.data);
            } else if (result.kind === "gltf") {
                buffer = Buffer.from(result.text, "utf8");
            } else {
                throw new Error("Unexpected conversion result");
            }
            await fsp.mkdir(cacheDir, { recursive: true });
            const tmp = `${cachePath}.tmp-${crypto.randomBytes(4).toString("hex")}`;
            await fsp.writeFile(tmp, buffer);
            await fsp.rename(tmp, cachePath);
            return cachePath;
        })();
        conversionLocks.set(lockKey, job);
        try {
            return await job;
        } finally {
            conversionLocks.delete(lockKey);
        }
    }

    async function streamObjZip(res, asset) {
        const approvedDir = storage.modelDir("approved", asset.publicId);
        const zip = new JSZip();
        const objPath = path.join(approvedDir, "model.obj");
        if (!(await pathExists(objPath))) {
            throw new UploadError(404, "model_files_missing", "media.not_found");
        }
        zip.file("model.obj", await fsp.readFile(objPath));
        const mtlPath = path.join(approvedDir, "model.mtl");
        if (await pathExists(mtlPath)) {
            zip.file("model.mtl", await fsp.readFile(mtlPath));
        }
        const texturesDir = path.join(approvedDir, "textures");
        try {
            const entries = await fsp.readdir(texturesDir, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.isFile() && /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(entry.name)) {
                    zip.file(`textures/${entry.name}`, await fsp.readFile(path.join(texturesDir, entry.name)));
                }
            }
        } catch {
            // No textures directory.
        }
        const stem = sanitizeDownloadStem(asset.title, asset.publicId);
        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", `attachment; filename="${stem}.zip"`);
        res.setHeader("Cache-Control", "no-store");
        const stream = zip.generateNodeStream({ type: "nodebuffer", streamFiles: true });
        return new Promise((resolve) => {
            stream.on("error", () => {
                if (!res.headersSent) res.status(500).end();
                else res.destroy();
                resolve();
            });
            res.on("finish", resolve);
            res.on("close", () => {
                if (!res.writableEnded) stream.destroy();
                resolve();
            });
            stream.pipe(res);
        });
    }

    async function downloadCommunityAsset(req, res) {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string" ? req.params.publicId.trim() : "";
        const fmt = String(req.params.format || "").toLowerCase();
        if (!["glb", "gltf", "fbx", "zip"].includes(fmt)) {
            return res.status(400).json({
                success: false,
                code: "download_invalid_format",
                message: t(lang, "download.invalid_format")
            });
        }
        try {
            if (!repository) {
                return res.status(404).json({ success: false, code: "asset_not_found", message: t(lang, "asset.not_found") });
            }
            const asset = await repository.findPublishedAssetByPublicId(publicId, null);
            if (!asset) {
                return res.status(404).json({ success: false, code: "asset_not_found", message: t(lang, "asset.not_found") });
            }
            const viewer = await resolveOptionalUser(req, repository, config, now);
            const isOwner = Boolean(viewer && Number(viewer.id) === Number(asset.userId));
            const isAdmin = Boolean(viewer && viewer.role === "admin");
            if (!isOwner && !isAdmin) {
                if (
                    asset.visibility !== "public" ||
                    asset.moderationStatus !== "active" ||
                    asset.reviewStatus !== "approved"
                ) {
                    return res.status(404).json({ success: false, code: "asset_not_found", message: t(lang, "asset.not_found") });
                }
            } else if (asset.reviewStatus !== "approved" || asset.moderationStatus !== "active") {
                return res.status(409).json({
                    success: false,
                    code: "asset_not_approved",
                    message: t(lang, "download.not_approved")
                });
            }
            if (asset.sourceType !== "uploaded_model") {
                return res.status(400).json({
                    success: false,
                    code: "asset_not_uploaded_model",
                    message: t(lang, "download.not_uploaded_model")
                });
            }
            if (asset.visibility === "unlisted" && !isOwner && !isAdmin) {
                return res.status(404).json({ success: false, code: "asset_not_found", message: t(lang, "asset.not_found") });
            }
            const stem = sanitizeDownloadStem(asset.title, publicId);

            if (asset.sourceFormat === "glb") {
                if (fmt !== "glb") {
                    return res.status(501).json({
                        success: false,
                        code: "download_conversion_unsupported",
                        message: t(lang, "download.glb_conversion_unsupported")
                    });
                }
                const sourcePath = storage.modelFilePath("approved", publicId, "source.glb");
                if (!(await pathExists(sourcePath))) {
                    return res.status(404).json({ success: false, code: "asset_not_found", message: t(lang, "asset.not_found") });
                }
                res.setHeader("Content-Type", "model/gltf-binary");
                res.setHeader("Content-Disposition", `attachment; filename="${stem}.glb"`);
                res.setHeader("Cache-Control", "no-store");
                return res.sendFile(path.resolve(sourcePath));
            }

            if (asset.sourceFormat !== "obj") {
                return res.status(400).json({
                    success: false,
                    code: "asset_not_uploaded_model",
                    message: t(lang, "download.not_uploaded_model")
                });
            }
            if (fmt === "zip") {
                return await streamObjZip(res, asset);
            }
            const cachePath = await convertObjModel(asset, fmt);
            const contentTypes = {
                glb: "model/gltf-binary",
                gltf: "model/gltf+json",
                fbx: "application/octet-stream"
            };
            res.setHeader("Content-Type", contentTypes[fmt]);
            res.setHeader("Content-Disposition", `attachment; filename="${stem}.${fmt}"`);
            res.setHeader("Cache-Control", "no-store");
            return res.sendFile(path.resolve(cachePath));
        } catch (error) {
            if (error instanceof UploadError) {
                return res.status(error.status).json({
                    success: false,
                    code: error.code,
                    message: t(lang, error.messageKey)
                });
            }
            if (error && error.code === "EOBJTOOLARGE") {
                return res.status(413).json({
                    success: false,
                    code: "convert_too_large",
                    message: t(lang, "convert.too_large")
                });
            }
            log("[media] download failed:", error && error.message);
            if (!res.headersSent) {
                return res.status(500).json({
                    success: false,
                    code: "download_failed",
                    message: t(lang, "convert.failed")
                });
            }
            res.destroy();
        }
    }

    // ------------------------------------------------------------------
    // Admin review queue
    // ------------------------------------------------------------------

    function toAdminReviewAsset(asset) {
        const base = toPublicAsset(asset, { includeModeration: true });
        if (!base) return null;
        const pendingLike = !(asset.reviewStatus === "approved" && asset.moderationStatus === "active");
        const previewStatus = pendingLike ? "pending" : "approved";
        return {
            ...base,
            fileSha256: asset.fileSha256 ?? null,
            fileSizeBytes: Number(asset.fileSizeBytes) || 0,
            validation: asset.validation ?? null,
            reviewStatus: asset.reviewStatus || "approved",
            reviewNote: asset.reviewNote ?? null,
            reviewedAt: asset.reviewedAt ?? null,
            reviewedByUserId: asset.reviewedByUserId ?? null,
            storageKey: asset.storageKey ?? null,
            previewBaseUrl: asset.sourceType === "uploaded_model"
                ? `/api/media/models/${previewStatus}/${asset.publicId}`
                : null,
            author: asset.author
                ? {
                    publicId: asset.author.publicId,
                    username: asset.author.username,
                    displayName: asset.author.displayName,
                    avatarUrl: buildAvatarUrl(asset.author.avatarKey),
                    email: asset.author.email ?? null
                }
                : null
        };
    }

    async function listReviewQueue({ status = "pending_review", q = "", limit = 20, offset = 0 } = {}) {
        if (!REVIEW_STATUSES.includes(status)) {
            throw new UploadError(400, "review_invalid_status", "review.invalid_status");
        }
        const result = await repository.listReviewQueue({ status, q, limit, offset });
        return {
            assets: (result.assets || []).map(toAdminReviewAsset),
            total: Number(result.total) || 0,
            pendingCount: Number(result.pendingCount) || 0
        };
    }

    async function approveAsset(publicId, adminUser, noteRaw) {
        const note = validateReviewNote(noteRaw, { required: false });
        if (!note.ok) {
            throw new UploadError(400, "review_invalid_note", "review.invalid_note");
        }
        const asset = await repository.findPublishedAssetByPublicId(publicId, null);
        if (!asset) {
            throw new UploadError(404, "asset_not_found", "admin.asset_not_found");
        }
        if (asset.sourceType !== "uploaded_model") {
            throw new UploadError(400, "review_not_uploaded_model", "review.not_uploaded_model");
        }
        if (asset.reviewStatus !== "pending_review") {
            throw new UploadError(409, "review_invalid_state", "review.invalid_state");
        }
        const pendingDir = storage.modelDir("pending", publicId);
        const approvedDir = storage.modelDir("approved", publicId);
        const hasPending = await pathExists(pendingDir);
        if (!hasPending) {
            throw new UploadError(409, "review_files_missing", "review.files_missing");
        }
        await storage.moveDirectory(pendingDir, approvedDir, { overwrite: true });
        const nowDate = now();
        let updated;
        try {
            updated = await repository.approvePublishedAsset(
                publicId,
                {
                    reviewedByUserId: adminUser.id,
                    reviewedAt: nowDate,
                    reviewNote: note.value
                },
                nowDate
            );
        } catch (error) {
            // Best-effort rollback so files and DB state stay consistent.
            await storage.moveDirectory(approvedDir, pendingDir, { overwrite: true }).catch(() => {});
            throw error;
        }
        if (!updated) {
            await storage.moveDirectory(approvedDir, pendingDir, { overwrite: true }).catch(() => {});
            throw new UploadError(409, "review_invalid_state", "review.invalid_state");
        }
        await audit({
            actorUserId: adminUser.id,
            targetType: "asset",
            targetId: publicId,
            action: "admin_asset_approved",
            metadata: {
                title: asset.title,
                ownerUsername: asset.author ? asset.author.username : null,
                sourceFormat: asset.sourceFormat,
                reviewNote: note.value
            },
            createdAt: nowDate
        });
        return updated;
    }

    async function rejectAsset(publicId, adminUser, reasonRaw) {
        const reason = validateReviewNote(reasonRaw, { required: true });
        if (!reason.ok) {
            throw new UploadError(400, "review_reason_required", "review.reason_required");
        }
        const asset = await repository.findPublishedAssetByPublicId(publicId, null);
        if (!asset) {
            throw new UploadError(404, "asset_not_found", "admin.asset_not_found");
        }
        if (asset.sourceType !== "uploaded_model") {
            throw new UploadError(400, "review_not_uploaded_model", "review.not_uploaded_model");
        }
        if (asset.reviewStatus !== "pending_review") {
            throw new UploadError(409, "review_invalid_state", "review.invalid_state");
        }
        const nowDate = now();
        const updated = await repository.rejectPublishedAsset(
            publicId,
            {
                reviewedByUserId: adminUser.id,
                reviewedAt: nowDate,
                reviewNote: reason.value
            },
            nowDate
        );
        if (!updated) {
            throw new UploadError(409, "review_invalid_state", "review.invalid_state");
        }
        await audit({
            actorUserId: adminUser.id,
            targetType: "asset",
            targetId: publicId,
            action: "admin_asset_rejected",
            metadata: {
                title: asset.title,
                ownerUsername: asset.author ? asset.author.username : null,
                sourceFormat: asset.sourceFormat,
                reason: reason.value
            },
            createdAt: nowDate
        });
        return updated;
    }

    async function pruneRejectedUploads(nowDate = now()) {
        return storage.pruneRejectedUploads({
            repository,
            ttlDays: Number(storageConfig.rejectedUploadTtlDays) || 7,
            now: nowDate
        });
    }

    function startMaintenance() {
        const timers = [];
        const dailyPrune = () => {
            pruneRejectedUploads().catch((error) => {
                log("[media] rejected upload prune failed:", error && error.message);
            });
        };
        const hourlyDownloads = () => {
            storage.pruneDownloads(CONVERSION_CACHE_MAX_AGE_MS).catch(() => {});
        };
        dailyPrune();
        hourlyDownloads();
        const dailyTimer = setInterval(dailyPrune, 24 * 60 * 60 * 1000);
        const hourlyTimer = setInterval(hourlyDownloads, 60 * 60 * 1000);
        if (typeof dailyTimer.unref === "function") dailyTimer.unref();
        if (typeof hourlyTimer.unref === "function") hourlyTimer.unref();
        timers.push(dailyTimer, hourlyTimer);
        return () => {
            for (const timer of timers) clearInterval(timer);
        };
    }

    return {
        storage,
        storageConfig,
        repository,
        config,
        now,
        log,
        uploadAvatar,
        removeAvatar,
        uploadModelAsset,
        serveAvatar,
        serveModel,
        downloadCommunityAsset,
        toAdminReviewAsset,
        listReviewQueue,
        approveAsset,
        rejectAsset,
        pruneRejectedUploads,
        startMaintenance,
        buildAssetMediaThumbnailUrl
    };
}

function createMediaRouter(options = {}) {
    const service = options.service || createMediaService(options);
    const router = express.Router();
    router.get(/^\/avatars\/([^/]+)\/([^/]+)$/, (req, res) => {
        req.params = {
            userPublicId: decodeURIComponentSafe(req.params[0]),
            filename: decodeURIComponentSafe(req.params[1])
        };
        return service.serveAvatar(req, res);
    });
    router.get(/^\/models\/(approved|pending)\/([^/]+)\/(.+)$/, (req, res) => {
        req.params = {
            status: req.params[0],
            assetPublicId: decodeURIComponentSafe(req.params[1]),
            relativePath: req.params[2]
        };
        return service.serveModel(req, res);
    });
    return router;
}

function decodeURIComponentSafe(value) {
    try {
        return decodeURIComponent(String(value || ""));
    } catch {
        return "";
    }
}

function createUploadRouter(options = {}) {
    const service = options.service || createMediaService(options);
    const {
        repository,
        config = {},
        corsOrigins = [],
        production = false,
        siteSettings = null,
        getClientIp,
        clientIdentityMode = "none",
        now = () => new Date(),
        log = () => {}
    } = options;
    const storageConfig = service.storageConfig || options.storageConfig || {};

    const router = express.Router();

    const uploadLimiter = createFixedWindowLimiter({
        max: parsePositiveNumber(storageConfig.uploadRateLimitMax, 10),
        windowMs: parsePositiveNumber(storageConfig.uploadRateLimitWindowMs, 900000),
        keyFn(req) {
            const accountId = req.auth && req.auth.user ? req.auth.user.id : null;
            if (accountId !== null && accountId !== undefined) {
                return `upload:${accountId}`;
            }
            const ip = typeof getClientIp === "function"
                ? getClientIp(req, clientIdentityMode)
                : req.ip;
            return `ip:${ip || "unknown"}`;
        },
        onLimit(req) {
            return {
                status: 429,
                headers: {},
                body: {
                    success: false,
                    code: "upload_rate_limited",
                    message: t(getLang(req), "upload.rate_limited")
                }
            };
        }
    });

    function availabilityGate(req, res, next) {
        if (!config.available) {
            return res.status(503).json({
                success: false,
                code: "auth_unavailable",
                message: t(getLang(req), "auth.unavailable")
            });
        }
        return next();
    }

    function csrfGuard(req, res, next) {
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
    }

    const sessionMiddleware = createSessionMiddleware({
        repository,
        config,
        now,
        log,
        label: "upload"
    });

    async function uploadControlsGate(req, res, next) {
        if (req.method !== "POST" || !siteSettings || typeof siteSettings.getSnapshot !== "function") {
            return next();
        }
        try {
            const snapshot = await siteSettings.getSnapshot();
            if (snapshot && snapshot.uploadsPaused) {
                return res.status(503).json({
                    success: false,
                    code: "uploads_paused",
                    message: t(getLang(req), "site.uploads_paused")
                });
            }
        } catch {
            // Fail open on cache read errors.
        }
        return next();
    }

    const chain = [availabilityGate, csrfGuard, sessionMiddleware, uploadControlsGate, uploadLimiter];
    router.post("/avatar", ...chain, (req, res) => service.uploadAvatar(req, res));
    router.delete("/avatar", ...chain, (req, res) => service.removeAvatar(req, res));
    router.post("/assets/upload", ...chain, (req, res) => service.uploadModelAsset(req, res));
    return router;
}

module.exports = {
    UploadError,
    CATEGORIES,
    REVIEW_STATUSES,
    PUBLIC_ID_RE,
    USER_PUBLIC_ID_RE,
    buildAvatarUrl,
    buildModelMediaPath,
    buildAssetMediaThumbnailUrl,
    validateCategory,
    validateLicense,
    validateReviewNote,
    parseTagsField,
    createMediaService,
    createMediaRouter,
    createUploadRouter
};
