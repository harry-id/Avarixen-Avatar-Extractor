"use strict";

// Community published avatar presets (metadata only) and likes.
//
// No binaries are accepted or stored: only Roblox user identifiers, a strict
// allowlisted exporter preset JSON, normalized tags, and validated
// *.rbxcdn.com HTTPS thumbnail URLs. Public reads are guest-accessible;
// owner mutations live under /api/account/assets (session + CSRF + account
// limiter); moderation lives in admin.js.

const crypto = require("crypto");
const express = require("express");
const { getLang, t } = require("./i18n");
const { parsePositiveNumber } = require("./config");
const { getRoleLimits, scaleAccountRateLimit } = require("./roles");
const { createFixedWindowLimiter } = require("./rate-limit");
const { isAllowedThumbnailUrl } = require("./user-profile");

const MAX_PUBLISHED_ASSETS = 50;
const MAX_TAGS = 5;
const MAX_TAG_LENGTH = 20;
const MAX_TITLE_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 280;
const MAX_ROBLOX_USERNAME_LENGTH = 32;
const MAX_THUMBNAIL_URL_LENGTH = 512;
const MAX_MODERATION_REASON_LENGTH = 200;
const DEFAULT_PAGE_LIMIT = 12;
const MAX_PAGE_LIMIT = 50;

const USERNAME_RE = /^[a-z0-9_-]{3,24}$/;
const ROBLOX_ID_RE = /^[1-9]\d{0,19}$/;
const TAG_RE = /^[a-z0-9-]{1,20}$/;
const MAX_BIGINT_ID = 18446744073709551615n;

const VISIBILITIES = Object.freeze(["public", "unlisted"]);
const MODERATION_STATUSES = Object.freeze(["active", "hidden"]);
const FORMATS = Object.freeze(["glb", "obj", "gltf", "fbx"]);
const SUBDIVISIONS = Object.freeze(["0", "1", "2", "3", "4"]);
const RIG_VERSIONS = Object.freeze(["classic", "standard"]);
const PRESET_KEYS = Object.freeze(["format", "subdivision", "rigVersion", "bendAll", "autoRig"]);
const CATEGORIES = Object.freeze(["avatar", "accessory", "rig", "clothing", "other"]);
const LICENSE_RE = /^[a-z0-9_-]{1,32}$/;

function deriveAvatarUrl(avatarKey) {
    if (typeof avatarKey !== "string" || !avatarKey) {
        return null;
    }
    const match = /^([A-Za-z0-9_-]{8,24})\/([a-f0-9]{16}\.webp)$/.exec(avatarKey);
    return match ? `/api/media/avatars/${match[1]}/${match[2]}` : null;
}

function deriveAssetMediaThumbnailUrl(asset) {
    if (!asset || !asset.thumbKey || !asset.publicId) {
        return null;
    }
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(asset.publicId))) {
        return null;
    }
    const status = asset.reviewStatus === "approved" && asset.moderationStatus === "active"
        ? "approved"
        : "pending";
    return `/api/media/models/${status}/${asset.publicId}/thumb.webp`;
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
        if (index === -1) {
            continue;
        }
        const name = part.slice(0, index).trim();
        if (!name) {
            continue;
        }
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

function validateTitle(raw) {
    if (typeof raw !== "string") {
        return { ok: false };
    }
    const title = raw.trim();
    if (title.length < 1 || title.length > MAX_TITLE_LENGTH) {
        return { ok: false };
    }
    return { ok: true, value: title };
}

function validateDescription(raw) {
    if (raw === undefined || raw === null) {
        return { ok: true, value: "" };
    }
    if (typeof raw !== "string") {
        return { ok: false };
    }
    const description = raw.trim();
    if (description.length > MAX_DESCRIPTION_LENGTH) {
        return { ok: false };
    }
    return { ok: true, value: description };
}

function validateRobloxUserId(raw) {
    let text;
    if (typeof raw === "number") {
        if (!Number.isSafeInteger(raw) || raw <= 0) {
            return { ok: false };
        }
        text = String(raw);
    } else if (typeof raw === "string") {
        text = raw.trim();
    } else {
        return { ok: false };
    }
    if (!ROBLOX_ID_RE.test(text)) {
        return { ok: false };
    }
    try {
        if (BigInt(text) > MAX_BIGINT_ID) {
            return { ok: false };
        }
    } catch {
        return { ok: false };
    }
    return { ok: true, value: text };
}

function validateRobloxUsername(raw) {
    if (raw === undefined || raw === null) {
        return { ok: true, value: "" };
    }
    if (typeof raw !== "string") {
        return { ok: false };
    }
    const value = raw.trim();
    if (value.length > MAX_ROBLOX_USERNAME_LENGTH) {
        return { ok: false };
    }
    return { ok: true, value };
}

function validateTags(raw) {
    if (raw === undefined || raw === null) {
        return { ok: true, value: [] };
    }
    if (!Array.isArray(raw)) {
        return { ok: false };
    }
    if (raw.length > MAX_TAGS) {
        return { ok: false };
    }
    const tags = [];
    const seen = new Set();
    for (const entry of raw) {
        if (typeof entry !== "string") {
            return { ok: false };
        }
        const tag = entry.trim().toLowerCase();
        if (!TAG_RE.test(tag) || tag.length > MAX_TAG_LENGTH) {
            return { ok: false };
        }
        if (!seen.has(tag)) {
            seen.add(tag);
            tags.push(tag);
        }
    }
    return { ok: true, value: tags };
}

function validatePreset(raw) {
    if (raw === undefined || raw === null) {
        return { ok: true, value: null };
    }
    if (!isPlainObject(raw)) {
        return { ok: false };
    }
    const preset = {};
    for (const [key, value] of Object.entries(raw)) {
        if (!PRESET_KEYS.includes(key)) {
            return { ok: false };
        }
        if (key === "format") {
            if (typeof value !== "string" || !FORMATS.includes(value)) {
                return { ok: false };
            }
            preset.format = value;
        } else if (key === "subdivision") {
            const normalized = typeof value === "number" ? String(value) : value;
            if (typeof normalized !== "string" || !SUBDIVISIONS.includes(normalized)) {
                return { ok: false };
            }
            preset.subdivision = normalized;
        } else if (key === "rigVersion") {
            if (typeof value !== "string" || !RIG_VERSIONS.includes(value)) {
                return { ok: false };
            }
            preset.rigVersion = value;
        } else if (key === "bendAll" || key === "autoRig") {
            if (typeof value === "boolean") {
                preset[key] = value;
            } else if (value === "true" || value === "false") {
                preset[key] = value === "true";
            } else {
                return { ok: false };
            }
        }
    }
    return { ok: true, value: preset };
}

function validateThumbnailUrl(raw) {
    if (raw === undefined || raw === null || raw === "") {
        return { ok: true, value: null };
    }
    if (typeof raw !== "string") {
        return { ok: false };
    }
    const url = raw.trim();
    if (!url) {
        return { ok: true, value: null };
    }
    if (url.length > MAX_THUMBNAIL_URL_LENGTH || !isAllowedThumbnailUrl(url)) {
        return { ok: false };
    }
    return { ok: true, value: url };
}

function validateVisibility(raw, { allowDefault = true } = {}) {
    if ((raw === undefined || raw === null) && allowDefault) {
        return { ok: true, value: "public" };
    }
    if (typeof raw !== "string" || !VISIBILITIES.includes(raw)) {
        return { ok: false };
    }
    return { ok: true, value: raw };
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

function validateModerationReason(raw) {
    if (raw === undefined || raw === null) {
        return { ok: true, value: null };
    }
    if (typeof raw !== "string") {
        return { ok: false };
    }
    const value = raw.trim();
    if (value.length > MAX_MODERATION_REASON_LENGTH) {
        return { ok: false };
    }
    return { ok: true, value: value || null };
}

function parsePageLimit(query) {
    const rawPage = Number.parseInt(String(query.page ?? ""), 10);
    const rawLimit = Number.parseInt(String(query.limit ?? ""), 10);
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1
        ? Math.min(MAX_PAGE_LIMIT, rawLimit)
        : DEFAULT_PAGE_LIMIT;
    return { page, limit, offset: (page - 1) * limit };
}

function toPublicAsset(asset, { includeModeration = false } = {}) {
    if (!asset) {
        return null;
    }
    const result = {
        publicId: asset.publicId,
        title: asset.title,
        description: asset.description || "",
        tags: Array.isArray(asset.tags) ? [...asset.tags] : [],
        preset: asset.preset && typeof asset.preset === "object" ? { ...asset.preset } : null,
        thumbnailUrl: asset.thumbnailUrl ?? null,
        thumbnailMediaUrl: deriveAssetMediaThumbnailUrl(asset),
        robloxUserId: asset.robloxUserId === null || asset.robloxUserId === undefined
            ? null
            : String(asset.robloxUserId),
        robloxUsername: asset.robloxUsername || "",
        visibility: asset.visibility || "public",
        moderationStatus: asset.moderationStatus || "active",
        sourceType: asset.sourceType || "roblox_preset",
        reviewStatus: asset.reviewStatus || "approved",
        category: asset.category || "avatar",
        license: asset.license || "personal_use",
        sourceFormat: asset.sourceFormat || "roblox",
        fileSizeBytes: Number(asset.fileSizeBytes) || 0,
        likeCount: Number(asset.likeCount) || 0,
        likedByMe: Boolean(asset.likedByMe),
        createdAt: asset.createdAt ?? null,
        updatedAt: asset.updatedAt ?? null,
        author: asset.author
            ? {
                publicId: asset.author.publicId,
                username: asset.author.username,
                displayName: asset.author.displayName,
                avatarUrl: deriveAvatarUrl(asset.author.avatarKey)
            }
            : null
    };
    if (includeModeration) {
        result.moderationReason = asset.moderationReason ?? null;
        result.reviewNote = asset.reviewNote ?? null;
        result.reviewedAt = asset.reviewedAt ?? null;
        result.validation = asset.validation ?? null;
        result.reviewedByUserId = asset.reviewedByUserId ?? null;
    }
    return result;
}

function createAssetsService(options = {}) {
    const repository = options.repository;
    const config = options.config || {};
    const now = typeof options.now === "function" ? options.now : () => new Date();
    const log = typeof options.log === "function" ? options.log : () => {};

    function fail(res, lang, status, code, key) {
        return res.status(status).json({
            success: false,
            code,
            message: t(lang, key)
        });
    }

    async function audit(entry) {
        try {
            await repository.createAuditLog(entry);
        } catch (error) {
            log("[assets] audit log write failed:", error && error.message);
        }
    }

    function unavailable(res, lang) {
        return res.status(503).json({
            success: false,
            code: "auth_unavailable",
            message: t(lang, "auth.unavailable")
        });
    }

    async function listCommunityAssets(req, res) {
        const lang = getLang(req);
        if (!config.available) {
            return unavailable(res, lang);
        }
        const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
        const tag = typeof req.query.tag === "string"
            ? req.query.tag.trim().toLowerCase()
            : "";
        const rig = typeof req.query.rig === "string"
            ? req.query.rig.trim().toLowerCase()
            : "";
        const sort = typeof req.query.sort === "string" && req.query.sort.trim()
            ? req.query.sort.trim().toLowerCase()
            : "newest";
        if (tag && !TAG_RE.test(tag)) {
            return fail(res, lang, 400, "asset_invalid_tag", "asset.invalid_tag");
        }
        if (rig && !RIG_VERSIONS.includes(rig)) {
            return fail(res, lang, 400, "asset_invalid_rig", "asset.invalid_rig");
        }
        if (!["newest", "popular"].includes(sort)) {
            return fail(res, lang, 400, "asset_invalid_sort", "asset.invalid_sort");
        }
        const { page, limit, offset } = parsePageLimit(req.query);
        try {
            const viewer = await resolveOptionalUser(req, repository, config, now);
            const result = await repository.listPublishedAssets({
                q,
                tag,
                rig,
                sort,
                limit,
                offset,
                viewerUserId: viewer ? viewer.id : null
            });
            return res.json({
                success: true,
                assets: (result.assets || []).map((asset) => toPublicAsset(asset)),
                total: Number(result.total) || 0,
                page,
                limit
            });
        } catch (error) {
            log("[assets] community list failed:", error && error.message);
            return fail(res, lang, 500, "asset_error", "error.internal");
        }
    }

    async function getCommunityAsset(req, res) {
        const lang = getLang(req);
        if (!config.available) {
            return unavailable(res, lang);
        }
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        if (!publicId) {
            return fail(res, lang, 404, "asset_not_found", "asset.not_found");
        }
        try {
            const viewer = await resolveOptionalUser(req, repository, config, now);
            let asset;
            if (!viewer && typeof repository.findPublicPublishedAssetByPublicId === "function") {
                asset = await repository.findPublicPublishedAssetByPublicId(publicId, null);
            } else {
                asset = await repository.findPublishedAssetByPublicId(
                    publicId,
                    viewer ? viewer.id : null
                );
            }
            if (!asset) {
                return fail(res, lang, 404, "asset_not_found", "asset.not_found");
            }
            const isOwner = Boolean(viewer && Number(viewer.id) === Number(asset.userId));
            const isAdmin = Boolean(viewer && viewer.role === "admin");
            if (
                !isOwner &&
                !isAdmin &&
                (
                    asset.visibility !== "public" ||
                    asset.moderationStatus !== "active" ||
                    asset.reviewStatus !== "approved"
                )
            ) {
                return fail(res, lang, 404, "asset_not_found", "asset.not_found");
            }
            return res.json({
                success: true,
                asset: toPublicAsset(asset, { includeModeration: isOwner || isAdmin })
            });
        } catch (error) {
            log("[assets] community get failed:", error && error.message);
            return fail(res, lang, 500, "asset_error", "error.internal");
        }
    }

    async function listUserAssets(req, res) {
        const lang = getLang(req);
        if (!config.available) {
            return unavailable(res, lang);
        }
        const username = typeof req.params.username === "string"
            ? req.params.username.trim().toLowerCase()
            : "";
        if (!USERNAME_RE.test(username)) {
            return fail(res, lang, 404, "user_not_found", "auth.user_not_found");
        }
        try {
            const owner = await repository.findUserByUsername(username);
            if (!owner || owner.status !== "active") {
                return fail(res, lang, 404, "user_not_found", "auth.user_not_found");
            }
            const viewer = await resolveOptionalUser(req, repository, config, now);
            const assets = await repository.listPublishedAssetsByUsername(
                username,
                viewer ? viewer.id : null
            );
            return res.json({
                success: true,
                assets: (assets || []).map((asset) => toPublicAsset(asset))
            });
        } catch (error) {
            log("[assets] user assets list failed:", error && error.message);
            return fail(res, lang, 500, "asset_error", "error.internal");
        }
    }

    async function listOwnerAssets(req, res) {
        const lang = getLang(req);
        try {
            const assets = await repository.listPublishedAssetsByUserId(req.auth.user.id);
            return res.json({
                success: true,
                assets: (assets || []).map((asset) => toPublicAsset(asset, {
                    includeModeration: true
                }))
            });
        } catch (error) {
            log("[assets] owner list failed:", error && error.message);
            return fail(res, lang, 500, "asset_error", "error.internal");
        }
    }

    async function createOwnerAsset(req, res) {
        const lang = getLang(req);
        const body = isPlainObject(req.body) ? req.body : {};

        const title = validateTitle(body.title);
        if (!title.ok) {
            return fail(res, lang, 400, "asset_invalid_title", "asset.invalid_title");
        }
        const description = validateDescription(body.description);
        if (!description.ok) {
            return fail(res, lang, 400, "asset_invalid_description", "asset.invalid_description");
        }
        const robloxUserIdRaw = body.robloxUserId !== undefined
            ? body.robloxUserId
            : body.roblox_user_id;
        const robloxUserId = validateRobloxUserId(robloxUserIdRaw);
        if (!robloxUserId.ok) {
            return fail(res, lang, 400, "asset_invalid_roblox_user_id", "asset.invalid_roblox_user_id");
        }
        const robloxUsernameRaw = body.robloxUsername !== undefined
            ? body.robloxUsername
            : body.roblox_username;
        const robloxUsername = validateRobloxUsername(robloxUsernameRaw);
        if (!robloxUsername.ok) {
            return fail(res, lang, 400, "asset_invalid_roblox_username", "asset.invalid_roblox_username");
        }
        const tags = validateTags(body.tags);
        if (!tags.ok) {
            return fail(res, lang, 400, "asset_invalid_tags", "asset.invalid_tags");
        }
        const preset = validatePreset(body.preset);
        if (!preset.ok) {
            return fail(res, lang, 400, "asset_invalid_preset", "asset.invalid_preset");
        }
        const thumbnailRaw = body.thumbnailUrl !== undefined
            ? body.thumbnailUrl
            : body.thumbnail_url;
        const thumbnail = validateThumbnailUrl(thumbnailRaw);
        if (!thumbnail.ok) {
            return fail(res, lang, 400, "asset_invalid_thumbnail", "asset.invalid_thumbnail");
        }
        const visibility = validateVisibility(body.visibility);
        if (!visibility.ok) {
            return fail(res, lang, 400, "asset_invalid_visibility", "asset.invalid_visibility");
        }
        const category = validateCategory(body.category);
        if (!category.ok) {
            return fail(res, lang, 400, "asset_invalid_category", "upload.invalid_category");
        }
        const license = validateLicense(body.license);
        if (!license.ok) {
            return fail(res, lang, 400, "asset_invalid_license", "upload.invalid_license");
        }

        try {
            const userId = req.auth.user.id;
            const existingCount = await repository.countPublishedAssetsByUserId(userId);
            if (existingCount >= getRoleLimits(req.auth.user.role).maxPublishedAssets) {
                return fail(res, lang, 409, "asset_limit", "asset.limit");
            }
            const nowDate = now();
            const created = await repository.createPublishedAsset({
                publicId: crypto.randomBytes(12).toString("base64url"),
                userId,
                robloxUserId: robloxUserId.value,
                robloxUsername: robloxUsername.value,
                title: title.value,
                description: description.value,
                tags: tags.value,
                preset: preset.value,
                sourceType: "roblox_preset",
                reviewStatus: "approved",
                category: category.value,
                license: license.value,
                sourceFormat: "roblox",
                storageKey: null,
                thumbKey: null,
                fileSha256: null,
                fileSizeBytes: 0,
                validation: null,
                reviewedByUserId: null,
                reviewedAt: null,
                reviewNote: null,
                thumbnailUrl: thumbnail.value,
                visibility: visibility.value,
                moderationStatus: "active",
                moderationReason: null,
                likeCount: 0,
                createdAt: nowDate,
                updatedAt: nowDate
            });
            await audit({
                actorUserId: userId,
                targetType: "asset",
                targetId: created.publicId,
                action: "asset_published",
                metadata: {
                    title: created.title,
                    robloxUserId: created.robloxUserId,
                    visibility: created.visibility
                },
                createdAt: nowDate
            });
            return res.status(201).json({
                success: true,
                message: t(lang, "asset.created"),
                asset: toPublicAsset(created, { includeModeration: true })
            });
        } catch (error) {
            log("[assets] create failed:", error && error.message);
            return fail(res, lang, 500, "asset_error", "error.internal");
        }
    }

    async function updateOwnerAsset(req, res) {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        const body = isPlainObject(req.body) ? req.body : {};
        const changes = {};
        const fields = [];

        if (Object.prototype.hasOwnProperty.call(body, "title")) {
            const title = validateTitle(body.title);
            if (!title.ok) {
                return fail(res, lang, 400, "asset_invalid_title", "asset.invalid_title");
            }
            changes.title = title.value;
            fields.push("title");
        }
        if (Object.prototype.hasOwnProperty.call(body, "description")) {
            const description = validateDescription(body.description);
            if (!description.ok) {
                return fail(res, lang, 400, "asset_invalid_description", "asset.invalid_description");
            }
            changes.description = description.value;
            fields.push("description");
        }
        if (Object.prototype.hasOwnProperty.call(body, "tags")) {
            const tags = validateTags(body.tags);
            if (!tags.ok) {
                return fail(res, lang, 400, "asset_invalid_tags", "asset.invalid_tags");
            }
            changes.tags = tags.value;
            fields.push("tags");
        }
        if (Object.prototype.hasOwnProperty.call(body, "preset")) {
            const preset = validatePreset(body.preset);
            if (!preset.ok) {
                return fail(res, lang, 400, "asset_invalid_preset", "asset.invalid_preset");
            }
            changes.preset = preset.value;
            fields.push("preset");
        }
        if (Object.prototype.hasOwnProperty.call(body, "thumbnailUrl")
            || Object.prototype.hasOwnProperty.call(body, "thumbnail_url")) {
            const raw = Object.prototype.hasOwnProperty.call(body, "thumbnailUrl")
                ? body.thumbnailUrl
                : body.thumbnail_url;
            const thumbnail = validateThumbnailUrl(raw);
            if (!thumbnail.ok) {
                return fail(res, lang, 400, "asset_invalid_thumbnail", "asset.invalid_thumbnail");
            }
            changes.thumbnailUrl = thumbnail.value;
            fields.push("thumbnailUrl");
        }
        if (Object.prototype.hasOwnProperty.call(body, "visibility")) {
            const visibility = validateVisibility(body.visibility, { allowDefault: false });
            if (!visibility.ok) {
                return fail(res, lang, 400, "asset_invalid_visibility", "asset.invalid_visibility");
            }
            changes.visibility = visibility.value;
            fields.push("visibility");
        }
        if (Object.prototype.hasOwnProperty.call(body, "category")) {
            const category = validateCategory(body.category, { allowDefault: false });
            if (!category.ok) {
                return fail(res, lang, 400, "asset_invalid_category", "upload.invalid_category");
            }
            changes.category = category.value;
            fields.push("category");
        }
        if (Object.prototype.hasOwnProperty.call(body, "license")) {
            const license = validateLicense(body.license, { allowDefault: false });
            if (!license.ok) {
                return fail(res, lang, 400, "asset_invalid_license", "upload.invalid_license");
            }
            changes.license = license.value;
            fields.push("license");
        }
        // Owners can never change review_status or moderation_status; those
        // fields are intentionally ignored (no_changes when only those are sent).

        if (!fields.length) {
            return fail(res, lang, 400, "asset_no_changes", "asset.no_changes");
        }

        try {
            const existing = await repository.findPublishedAssetByPublicIdForUser(
                publicId,
                req.auth.user.id
            );
            if (!existing) {
                return fail(res, lang, 404, "asset_not_found", "asset.not_found");
            }
            const nowDate = now();
            const updated = await repository.updatePublishedAsset(
                publicId,
                req.auth.user.id,
                changes,
                nowDate
            );
            if (!updated) {
                return fail(res, lang, 404, "asset_not_found", "asset.not_found");
            }
            await audit({
                actorUserId: req.auth.user.id,
                targetType: "asset",
                targetId: publicId,
                action: "asset_updated",
                metadata: {
                    fields,
                    visibility: updated.visibility
                },
                createdAt: nowDate
            });
            return res.json({
                success: true,
                message: t(lang, "asset.updated"),
                asset: toPublicAsset(updated, { includeModeration: true })
            });
        } catch (error) {
            log("[assets] update failed:", error && error.message);
            return fail(res, lang, 500, "asset_error", "error.internal");
        }
    }

    async function deleteOwnerAsset(req, res) {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        try {
            const existing = await repository.findPublishedAssetByPublicIdForUser(
                publicId,
                req.auth.user.id
            );
            if (!existing) {
                return fail(res, lang, 404, "asset_not_found", "asset.not_found");
            }
            const deleted = await repository.deletePublishedAssetForUser(
                publicId,
                req.auth.user.id
            );
            if (!deleted) {
                return fail(res, lang, 404, "asset_not_found", "asset.not_found");
            }
            if (existing.sourceType === "uploaded_model") {
                try {
                    const storage = options.storage || (options.mediaService && options.mediaService.storage);
                    if (storage && /^[A-Za-z0-9_-]{8,64}$/.test(publicId)) {
                        await storage.removeModelDir(publicId).catch(() => {});
                        await storage.removeDownloads(publicId).catch(() => {});
                    }
                } catch (error) {
                    log("[assets] storage cleanup failed:", error && error.message);
                }
            }
            const nowDate = now();
            await audit({
                actorUserId: req.auth.user.id,
                targetType: "asset",
                targetId: publicId,
                action: "asset_deleted",
                metadata: {
                    title: existing.title,
                    robloxUserId: existing.robloxUserId
                },
                createdAt: nowDate
            });
            return res.json({
                success: true,
                message: t(lang, "asset.deleted")
            });
        } catch (error) {
            log("[assets] delete failed:", error && error.message);
            return fail(res, lang, 500, "asset_error", "error.internal");
        }
    }

    async function toggleLike(req, res) {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        try {
            const viewer = req.auth.user;
            const asset = await repository.findPublishedAssetByPublicId(publicId, viewer.id);
            if (
                !asset ||
                asset.moderationStatus !== "active" ||
                asset.reviewStatus !== "approved" ||
                asset.visibility !== "public"
            ) {
                return fail(res, lang, 404, "asset_not_found", "asset.not_found");
            }
            const result = await repository.togglePublishedAssetLike(
                asset.id,
                viewer.id,
                now()
            );
            if (!result) {
                return fail(res, lang, 404, "asset_not_found", "asset.not_found");
            }
            return res.json({
                success: true,
                liked: Boolean(result.liked),
                likeCount: Number(result.likeCount) || 0,
                message: t(lang, result.liked ? "asset.liked" : "asset.unliked")
            });
        } catch (error) {
            log("[assets] like toggle failed:", error && error.message);
            return fail(res, lang, 500, "asset_error", "error.internal");
        }
    }

    return {
        listCommunityAssets,
        getCommunityAsset,
        listUserAssets,
        listOwnerAssets,
        createOwnerAsset,
        updateOwnerAsset,
        deleteOwnerAsset,
        toggleLike
    };
}

function attachAccountAssetRoutes(router, options = {}) {
    const service = options.service || createAssetsService(options);
    router.get("/assets", (req, res) => service.listOwnerAssets(req, res));
    router.post("/assets", (req, res) => service.createOwnerAsset(req, res));
    router.patch("/assets/:publicId", (req, res) => service.updateOwnerAsset(req, res));
    router.delete("/assets/:publicId", (req, res) => service.deleteOwnerAsset(req, res));
    return service;
}

function createUserAssetsHandler(options = {}) {
    const service = options.service || createAssetsService(options);
    return (req, res) => service.listUserAssets(req, res);
}

function createCommunityAssetsRouter(options = {}) {
    const repository = options.repository;
    const config = options.config || {};
    const corsOrigins = options.corsOrigins || [];
    const production = Boolean(options.production);
    const now = typeof options.now === "function" ? options.now : () => new Date();
    const log = typeof options.log === "function" ? options.log : () => {};
    const getClientIp = options.getClientIp;
    const clientIdentityMode = options.clientIdentityMode || "none";
    const service = options.service || createAssetsService({
        repository,
        config,
        now,
        log
    });

    // Lazily resolve auth helpers so auth.js can require this module for
    // account route attachment without a load-time cycle.
    const {
        createSessionMiddleware,
        isAllowedOrigin
    } = require("./auth");

    const accountRateLimitMax = parsePositiveNumber(
        options.accountRateLimitMax ?? config.accountRateLimitMax,
        60
    );
    const accountRateLimitWindowMs = parsePositiveNumber(
        options.accountRateLimitWindowMs ?? config.accountRateLimitWindowMs,
        60000
    );
    const accountRateLimiter = createFixedWindowLimiter({
        max: accountRateLimitMax,
        windowMs: accountRateLimitWindowMs,
        resolveMax(req) {
            const role = req.auth && req.auth.user ? req.auth.user.role : "user";
            return scaleAccountRateLimit(role, accountRateLimitMax);
        },
        keyFn(req) {
            const accountId = req.auth && req.auth.user ? req.auth.user.id : null;
            if (accountId !== null && accountId !== undefined) {
                return `account:${accountId}`;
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
                    code: "account_rate_limited",
                    message: t(getLang(req), "account.rate_limited")
                }
            };
        }
    });

    const router = express.Router();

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

    function jsonGuard(req, res, next) {
        if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
            return next();
        }
        const lang = getLang(req);
        const hasBodyHeader = Boolean(
            req.headers["content-type"] ||
            req.headers["content-length"] ||
            req.headers["transfer-encoding"]
        );
        if (!hasBodyHeader) {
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
    }

    const sessionMiddleware = createSessionMiddleware({
        repository,
        config,
        now,
        log,
        label: "assets"
    });

    let mediaService = options.mediaService || null;
    const getMediaService = () => {
        if (!mediaService) {
            const { createMediaService } = require("./media");
            mediaService = createMediaService({
                repository,
                config,
                now,
                log,
                storage: options.storage,
                storageConfig: options.storageConfig,
                pool: options.pool
            });
        }
        return mediaService;
    };

    router.get("/assets", (req, res) => service.listCommunityAssets(req, res));
    router.get("/assets/:publicId/download/:format", (req, res) => {
        return getMediaService().downloadCommunityAsset(req, res);
    });
    router.get("/assets/:publicId", (req, res) => service.getCommunityAsset(req, res));
    router.post(
        "/assets/:publicId/like",
        availabilityGate,
        csrfGuard,
        jsonGuard,
        sessionMiddleware,
        accountRateLimiter,
        (req, res) => service.toggleLike(req, res)
    );

    return router;
}

module.exports = {
    MAX_PUBLISHED_ASSETS,
    MAX_TAGS,
    MAX_TAG_LENGTH,
    MAX_TITLE_LENGTH,
    MAX_DESCRIPTION_LENGTH,
    MAX_MODERATION_REASON_LENGTH,
    VISIBILITIES,
    MODERATION_STATUSES,
    PRESET_KEYS,
    CATEGORIES,
    validateTitle,
    validateDescription,
    validateRobloxUserId,
    validateRobloxUsername,
    validateTags,
    validatePreset,
    validateThumbnailUrl,
    validateVisibility,
    validateCategory,
    validateLicense,
    validateModerationReason,
    deriveAvatarUrl,
    deriveAssetMediaThumbnailUrl,
    parsePageLimit,
    toPublicAsset,
    createAssetsService,
    attachAccountAssetRoutes,
    createUserAssetsHandler,
    createCommunityAssetsRouter
};
