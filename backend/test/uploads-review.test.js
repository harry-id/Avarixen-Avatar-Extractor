"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const express = require("express");
const { once } = require("events");
const sharp = require("sharp");
const JSZip = require("jszip");

const {
    createAccountRouter,
    createPublicUserHandler,
    hashSessionToken
} = require("../auth");
const { createAdminRouter } = require("../admin");
const {
    createCommunityAssetsRouter,
    createUserAssetsHandler
} = require("../assets");
const {
    createMediaService,
    createMediaRouter,
    createUploadRouter
} = require("../media");
const { createStorage } = require("../storage");
const {
    validateImageBuffer,
    validateModelUpload,
    validateInWorker,
    ValidationError
} = require("../upload-validator");
const {
    buildWorkerEnv,
    WORKER_ENV_ALLOWLIST
} = require("../worker/conversion-pool");
const { resolveStorageConfig } = require("../config");
const { listMigrationFiles, MIGRATIONS_DIR } = require("../db/migrate");

const ALLOWED_ORIGIN = "https://rblx.harrycore.web.id";

function clone(value) {
    if (value === undefined || value === null) return value;
    if (value instanceof Date) return new Date(value.getTime());
    if (Buffer.isBuffer(value)) return Buffer.from(value);
    if (Array.isArray(value)) return value.map(clone);
    if (typeof value === "object") {
        const out = {};
        for (const [key, entry] of Object.entries(value)) out[key] = clone(entry);
        return out;
    }
    return value;
}

function createMemoryRepository() {
    let nextUserId = 1;
    let nextAssetId = 1;
    let nextAuditId = 1;
    const users = new Map();
    const sessions = new Map();
    const assets = new Map();
    const likes = new Map();
    const auditLogs = [];

    const findUser = (predicate) => {
        for (const user of users.values()) {
            if (predicate(user)) return clone(user);
        }
        return null;
    };
    const assetAuthor = (asset, includeEmail = false) => {
        const user = users.get(asset.userId);
        if (!user) return null;
        return {
            publicId: user.publicId,
            username: user.username,
            displayName: user.displayName,
            avatarKey: user.avatarKey ?? null,
            ...(includeEmail ? { email: user.email ?? null } : {})
        };
    };
    const assetOut = (asset, viewerUserId = null, includeEmail = false) => {
        const likedSet = likes.get(asset.id) || new Set();
        return {
            ...clone(asset),
            robloxUserId: asset.robloxUserId === null || asset.robloxUserId === undefined
                ? null
                : String(asset.robloxUserId),
            tags: Array.isArray(asset.tags) ? [...asset.tags] : [],
            preset: asset.preset && typeof asset.preset === "object" ? clone(asset.preset) : null,
            sourceType: asset.sourceType || "roblox_preset",
            reviewStatus: asset.reviewStatus || "approved",
            category: asset.category || "avatar",
            license: asset.license || "personal_use",
            sourceFormat: asset.sourceFormat || "roblox",
            storageKey: asset.storageKey ?? null,
            thumbKey: asset.thumbKey ?? null,
            fileSha256: asset.fileSha256 ?? null,
            fileSizeBytes: Number(asset.fileSizeBytes) || 0,
            validation: asset.validation ?? null,
            reviewedByUserId: asset.reviewedByUserId ?? null,
            reviewedAt: asset.reviewedAt ?? null,
            reviewNote: asset.reviewNote ?? null,
            likedByMe: viewerUserId !== null && viewerUserId !== undefined
                ? likedSet.has(viewerUserId)
                : false,
            author: assetAuthor(asset, includeEmail)
        };
    };
    const sortAssets = (list, sort = "newest") => list.slice().sort((a, b) => {
        if (sort === "popular" && (Number(b.likeCount) || 0) !== (Number(a.likeCount) || 0)) {
            return (Number(b.likeCount) || 0) - (Number(a.likeCount) || 0);
        }
        const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        if (diff !== 0) return diff;
        return b.id - a.id;
    });
    const matchesQuery = (asset, q) => {
        if (!q) return true;
        const author = assetAuthor(asset);
        const haystack = [
            asset.title, asset.description, asset.robloxUsername, asset.publicId,
            Array.isArray(asset.tags) ? asset.tags.join(" ") : "",
            author ? author.username : ""
        ].filter(Boolean).join(" ").toLowerCase();
        return haystack.includes(String(q).toLowerCase());
    };
    const publicVisible = (asset) => {
        const author = users.get(asset.userId);
        return Boolean(
            author &&
            author.status === "active" &&
            asset.visibility === "public" &&
            (asset.moderationStatus || "active") === "active" &&
            (asset.reviewStatus || "approved") === "approved"
        );
    };

    const repo = {
        users,
        sessions,
        assets,
        likes,
        auditLogs,
        async findUserByUsername(username) {
            return findUser((u) => u.username === username);
        },
        async findUserByEmail(email) {
            return findUser((u) => u.email === email);
        },
        async findUserById(id) {
            return users.has(id) ? clone(users.get(id)) : null;
        },
        async findUserByPublicId(publicId) {
            return findUser((u) => u.publicId === publicId);
        },
        async createUser(user) {
            for (const existing of users.values()) {
                if (
                    existing.username === user.username ||
                    (user.email && existing.email === user.email)
                ) {
                    const error = new Error("Duplicate entry");
                    error.code = "ER_DUP_ENTRY";
                    throw error;
                }
            }
            const record = {
                avatarKey: null,
                ...clone(user),
                id: nextUserId++
            };
            users.set(record.id, record);
            return clone(record);
        },
        async updateUserAvatarKey(userId, avatarKey, when) {
            const user = users.get(userId);
            if (!user) return null;
            user.avatarKey = avatarKey ?? null;
            user.updatedAt = when || new Date();
            return clone(user);
        },
        async updateUserProfile(userId, profile, when) {
            const user = users.get(userId);
            if (!user) return null;
            user.displayName = profile.displayName;
            user.bio = profile.bio || "";
            user.robloxUserId = profile.robloxUserId ?? null;
            user.updatedAt = when || new Date();
            return clone(user);
        },
        async createSession(session) {
            sessions.set(session.id, clone(session));
            return clone(session);
        },
        async findSessionWithUser(sessionId) {
            const session = sessions.get(sessionId);
            if (!session) return null;
            const user = users.get(session.userId);
            if (!user) return null;
            return { session: clone(session), user: clone(user) };
        },
        async touchSession(sessionId, when) {
            const session = sessions.get(sessionId);
            if (session) session.lastUsedAt = when;
        },
        async deleteSession(sessionId) {
            sessions.delete(sessionId);
        },
        async createAuditLog(entry) {
            auditLogs.push({
                id: nextAuditId++,
                ...clone(entry),
                createdAt: entry.createdAt || new Date()
            });
        },
        async findAuditLogsByActor(actorUserId) {
            return auditLogs
                .filter((entry) => entry.actorUserId === actorUserId)
                .sort((a, b) => b.id - a.id)
                .map(clone);
        },
        async createPublishedAsset(asset) {
            const record = {
                ...clone(asset),
                id: nextAssetId++,
                sourceType: asset.sourceType || "roblox_preset",
                reviewStatus: asset.reviewStatus || "approved",
                category: asset.category || "avatar",
                license: asset.license || "personal_use",
                sourceFormat: asset.sourceFormat || "roblox",
                storageKey: asset.storageKey ?? null,
                thumbKey: asset.thumbKey ?? null,
                fileSha256: asset.fileSha256 ?? null,
                fileSizeBytes: Number(asset.fileSizeBytes) || 0,
                validation: asset.validation ?? null,
                reviewedByUserId: asset.reviewedByUserId ?? null,
                reviewedAt: asset.reviewedAt ?? null,
                reviewNote: asset.reviewNote ?? null,
                moderationStatus: asset.moderationStatus || "active",
                moderationReason: asset.moderationReason ?? null,
                visibility: asset.visibility || "public",
                likeCount: Number(asset.likeCount) || 0
            };
            assets.set(record.id, record);
            likes.set(record.id, new Set());
            return assetOut(record, null, true);
        },
        async findPublishedAssetById(id) {
            return assets.has(id) ? assetOut(assets.get(id), null, true) : null;
        },
        async findPublishedAssetByPublicId(publicId, viewerUserId = null) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId) {
                    return assetOut(asset, viewerUserId, true);
                }
            }
            return null;
        },
        async findPublicPublishedAssetByPublicId(publicId, viewerUserId = null) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId && publicVisible(asset)) {
                    return assetOut(asset, viewerUserId, false);
                }
            }
            return null;
        },
        async findPublishedAssetByPublicIdForUser(publicId, userId) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId && asset.userId === userId) {
                    return assetOut(asset, userId, true);
                }
            }
            return null;
        },
        async findPublishedAssetByFileSha256(fileSha256, excludePublicId = null) {
            if (!fileSha256) return null;
            for (const asset of assets.values()) {
                if (asset.fileSha256 === fileSha256 && asset.publicId !== excludePublicId) {
                    return assetOut(asset, null, false);
                }
            }
            return null;
        },
        async listPublishedAssets({ q = "", tag = "", rig = "", sort = "newest", limit = 12, offset = 0, viewerUserId = null } = {}) {
            const matched = [...assets.values()].filter((asset) => {
                if (!publicVisible(asset)) return false;
                if (!matchesQuery(asset, q)) return false;
                if (tag && !(Array.isArray(asset.tags) && asset.tags.includes(tag))) return false;
                if (rig && !(asset.preset && asset.preset.rigVersion === rig)) return false;
                return true;
            });
            const ordered = sortAssets(matched, sort);
            return {
                assets: ordered.slice(offset, offset + limit).map((asset) => assetOut(asset, viewerUserId, false)),
                total: ordered.length
            };
        },
        async listPublishedAssetsByUsername(username, viewerUserId = null) {
            const user = findUser((entry) => entry.username === username && entry.status === "active");
            if (!user) return [];
            return sortAssets([...assets.values()].filter((asset) => {
                return asset.userId === user.id && publicVisible(asset);
            })).map((asset) => assetOut(asset, viewerUserId, false));
        },
        async listPublishedAssetsByUserId(userId) {
            return sortAssets([...assets.values()].filter((asset) => asset.userId === userId))
                .map((asset) => assetOut(asset, userId, true));
        },
        async countPublishedAssetsByUserId(userId) {
            return [...assets.values()].filter((asset) => asset.userId === userId).length;
        },
        async updatePublishedAsset(publicId, userId, changes, when) {
            for (const asset of assets.values()) {
                if (asset.publicId !== publicId || asset.userId !== userId) continue;
                for (const key of ["title", "description", "tags", "preset", "thumbnailUrl", "visibility", "category", "license"]) {
                    if (Object.prototype.hasOwnProperty.call(changes, key)) {
                        asset[key] = clone(changes[key]);
                    }
                }
                asset.updatedAt = when || new Date();
                return assetOut(asset, userId, true);
            }
            return null;
        },
        async deletePublishedAssetForUser(publicId, userId) {
            for (const [id, asset] of assets.entries()) {
                if (asset.publicId === publicId && asset.userId === userId) {
                    assets.delete(id);
                    likes.delete(id);
                    return true;
                }
            }
            return false;
        },
        async togglePublishedAssetLike(assetId, userId) {
            const asset = assets.get(assetId);
            if (!asset) return null;
            if (!likes.has(assetId)) likes.set(assetId, new Set());
            const set = likes.get(assetId);
            let liked;
            if (set.has(userId)) {
                set.delete(userId);
                liked = false;
            } else {
                set.add(userId);
                liked = true;
            }
            asset.likeCount = set.size;
            return { liked, likeCount: asset.likeCount };
        },
        async listAdminAssets({ q = "", status = "", limit = 20, offset = 0 } = {}) {
            const matched = [...assets.values()].filter((asset) => {
                if (status && (asset.moderationStatus || "active") !== status) return false;
                return matchesQuery(asset, q);
            });
            const ordered = sortAssets(matched);
            return {
                assets: ordered.slice(offset, offset + limit).map((asset) => assetOut(asset, null, true)),
                total: ordered.length
            };
        },
        async moderatePublishedAsset(publicId, changes, when) {
            for (const asset of assets.values()) {
                if (asset.publicId !== publicId) continue;
                asset.moderationStatus = changes.moderationStatus;
                asset.moderationReason = changes.moderationReason ?? null;
                asset.updatedAt = when || new Date();
                return assetOut(asset, null, true);
            }
            return null;
        },
        async countPendingReview() {
            return [...assets.values()].filter((asset) => (asset.reviewStatus || "approved") === "pending_review").length;
        },
        async listReviewQueue({ status = "pending_review", q = "", limit = 20, offset = 0 } = {}) {
            const matched = [...assets.values()].filter((asset) => {
                const review = asset.reviewStatus || "approved";
                const moderation = asset.moderationStatus || "active";
                if (status === "pending_review" && review !== "pending_review") return false;
                if (status === "approved" && !(review === "approved" && moderation === "active")) return false;
                if (status === "rejected" && review !== "rejected") return false;
                if (status === "hidden" && moderation !== "hidden") return false;
                return matchesQuery(asset, q);
            });
            const ordered = sortAssets(matched);
            return {
                assets: ordered.slice(offset, offset + limit).map((asset) => assetOut(asset, null, true)),
                total: ordered.length,
                pendingCount: [...assets.values()].filter((asset) => (asset.reviewStatus || "approved") === "pending_review").length
            };
        },
        async approvePublishedAsset(publicId, { reviewedByUserId, reviewedAt, reviewNote = null } = {}, when) {
            for (const asset of assets.values()) {
                if (
                    asset.publicId !== publicId ||
                    asset.sourceType !== "uploaded_model" ||
                    asset.reviewStatus !== "pending_review"
                ) continue;
                asset.reviewStatus = "approved";
                asset.moderationStatus = "active";
                asset.moderationReason = null;
                asset.reviewedByUserId = reviewedByUserId ?? null;
                asset.reviewedAt = reviewedAt || when || new Date();
                asset.reviewNote = reviewNote ?? null;
                asset.updatedAt = when || new Date();
                return assetOut(asset, null, true);
            }
            return null;
        },
        async rejectPublishedAsset(publicId, { reviewedByUserId, reviewedAt, reviewNote = null } = {}, when) {
            for (const asset of assets.values()) {
                if (
                    asset.publicId !== publicId ||
                    asset.sourceType !== "uploaded_model" ||
                    asset.reviewStatus !== "pending_review"
                ) continue;
                asset.reviewStatus = "rejected";
                asset.reviewedByUserId = reviewedByUserId ?? null;
                asset.reviewedAt = reviewedAt || when || new Date();
                asset.reviewNote = reviewNote ?? null;
                asset.updatedAt = when || new Date();
                return assetOut(asset, null, true);
            }
            return null;
        },
        async clearPublishedAssetStorage(publicId, when) {
            for (const asset of assets.values()) {
                if (asset.publicId !== publicId) continue;
                asset.storageKey = null;
                asset.thumbKey = null;
                asset.updatedAt = when || new Date();
            }
        },
        async listRejectedAssetsOlderThan(cutoff) {
            const cutoffMs = new Date(cutoff).getTime();
            return [...assets.values()]
                .filter((asset) => {
                    if (asset.reviewStatus !== "rejected") return false;
                    const stamp = new Date(asset.reviewedAt || asset.updatedAt || 0).getTime();
                    return stamp <= cutoffMs;
                })
                .map((asset) => assetOut(asset, null, false));
        }
    };
    return repo;
}

function makeAuthConfig(overrides = {}) {
    return {
        enabled: true,
        available: true,
        sessionTtlDays: 30,
        sessionCookieName: "aae_session",
        cookieSecure: false,
        rateLimitMax: 10,
        rateLimitWindowMs: 900000,
        accountRateLimitMax: 1000,
        accountRateLimitWindowMs: 60000,
        webauthnRpId: "rblx.harrycore.web.id",
        webauthnOrigin: ALLOWED_ORIGIN,
        ...overrides
    };
}

async function seedUser(repo, overrides = {}) {
    const username = overrides.username || `user${repo.users.size + 1}`;
    return repo.createUser({
        publicId: overrides.publicId || crypto.randomBytes(8).toString("base64url"),
        username,
        displayName: overrides.displayName || username,
        email: overrides.email || `${username}@example.test`,
        emailVerifiedAt: null,
        passwordHash: "scrypt$16384$8$1$c2FsdA$aGFzaA",
        role: overrides.role || "user",
        status: overrides.status || "active",
        robloxUserId: null,
        bio: "",
        prefsJson: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        lastLoginAt: null,
        ...overrides
    });
}

async function sessionCookieFor(repo, user) {
    const rawToken = crypto.randomBytes(24).toString("base64url");
    const sessionId = hashSessionToken(rawToken);
    await repo.createSession({
        id: sessionId,
        userId: user.id,
        userAgent: "test-agent",
        ipPrefix: "203.0.113.0/24",
        expiresAt: new Date(Date.now() + 3600_000),
        lastUsedAt: new Date(),
        createdAt: new Date()
    });
    return `aae_session=${rawToken}`;
}

async function startServer(options = {}) {
    const repo = options.repo || createMemoryRepository();
    const config = options.config || makeAuthConfig();
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "aae-media-test-"));
    const storageConfig = {
        storageDir: tempRoot,
        storageMaxBytes: 1024 * 1024 * 64,
        userStorageQuotaBytes: 1024 * 1024 * 32,
        avatarUploadMaxBytes: 2 * 1024 * 1024,
        modelUploadMaxBytes: 15 * 1024 * 1024,
        modelUncompressedMaxBytes: 50 * 1024 * 1024,
        modelMaxTriangles: 100000,
        maxPendingUploadsPerUser: 3,
        rejectedUploadTtlDays: 7,
        uploadRateLimitMax: 1000,
        uploadRateLimitWindowMs: 900000,
        ...(options.storageConfig || {})
    };
    const storage = createStorage(storageConfig);
    const mediaService = createMediaService({
        repository: repo,
        config,
        storageConfig,
        storage,
        pool: options.pool || null,
        now: options.now,
        log: () => {}
    });
    const corsOrigins = options.corsOrigins || [ALLOWED_ORIGIN];
    const routerOptions = {
        repository: repo,
        config,
        corsOrigins,
        production: true,
        getClientIp: () => "203.0.113.42",
        clientIdentityMode: "none",
        accountRateLimitMax: 1000,
        accountRateLimitWindowMs: 60000,
        mediaService,
        storage,
        storageConfig,
        now: options.now,
        log: () => {}
    };
    const app = express();
    app.use(express.json({ limit: "16kb" }));
    app.use("/api/media", createMediaRouter({ service: mediaService }));
    app.use("/api/account", createAccountRouter(routerOptions));
    app.use("/api/admin", createAdminRouter({ ...routerOptions, runtime: {} }));
    app.use("/api/community", createCommunityAssetsRouter(routerOptions));
    app.get("/api/users/:username/assets", createUserAssetsHandler(routerOptions));
    app.get("/api/users/:username", createPublicUserHandler({ repository: repo, config }));
    app.get("/api/auth/me", async (req, res) => {
        // Minimal /api/auth/me mirroring the real handler for avatar assertions.
        const cookie = String(req.headers.cookie || "");
        const match = /(?:^|;\s*)aae_session=([^;]+)/.exec(cookie);
        if (!match) {
            return res.json({ success: true, authenticated: false, user: null });
        }
        const sessionId = hashSessionToken(match[1]);
        const found = await repo.findSessionWithUser(sessionId);
        if (!found) {
            return res.json({ success: true, authenticated: false, user: null });
        }
        const u = found.user;
        const avatarUrl = u.avatarKey ? `/api/media/avatars/${u.avatarKey}` : null;
        return res.json({
            success: true,
            authenticated: true,
            user: {
                publicId: u.publicId,
                username: u.username,
                displayName: u.displayName,
                email: u.email,
                role: u.role,
                status: u.status,
                avatarUrl
            }
        });
    });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    return {
        base: `http://127.0.0.1:${port}`,
        repo,
        storage,
        storageConfig,
        mediaService,
        tempRoot,
        close: async () => {
            await new Promise((resolve) => server.close(resolve));
            await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
        }
    };
}

async function sendJson(base, method, pathName, body, { cookie, origin = ALLOWED_ORIGIN, headers = {} } = {}) {
    const requestHeaders = body === undefined ? { ...headers } : { "content-type": "application/json", ...headers };
    if (cookie) requestHeaders.cookie = cookie;
    if (origin !== undefined) requestHeaders.origin = origin;
    return fetch(`${base}${pathName}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
}

async function uploadMultipart(base, pathName, { fields = {}, files = [], cookie, origin = ALLOWED_ORIGIN } = {}) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) {
        form.append(key, value);
    }
    for (const file of files) {
        const blob = new Blob([file.data], { type: file.type || "application/octet-stream" });
        form.append(file.field, blob, file.filename);
    }
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (origin !== undefined) headers.origin = origin;
    return fetch(`${base}${pathName}`, {
        method: "POST",
        headers,
        body: form
    });
}

async function makePng(width = 64, height = 64, color = { r: 40, g: 120, b: 220, alpha: 1 }) {
    return sharp({
        create: { width, height, channels: 4, background: color }
    }).png().toBuffer();
}

async function makeJpegWithExif() {
    return sharp({
        create: { width: 48, height: 36, channels: 3, background: { r: 200, g: 30, b: 30 } }
    })
        .jpeg()
        .withExif({ IFD0: { ImageDescription: "secret-exif-marker" } })
        .toBuffer();
}

async function makeWebp() {
    return sharp({
        create: { width: 40, height: 40, channels: 4, background: { r: 10, g: 180, b: 90, alpha: 1 } }
    }).webp().toBuffer();
}

// Minimal stored-ZIP writer so tests can craft Zip Slip / symlink / encrypted
// entries exactly as an attacker would send them.
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
})();
function crc32(buffer) {
    if (typeof zlib.crc32 === "function") return zlib.crc32(buffer) >>> 0;
    let crc = 0xffffffff;
    for (const byte of buffer) {
        crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}
function buildRawZip(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const entry of entries) {
        const name = Buffer.from(entry.name, "utf8");
        const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), "utf8");
        const flags = entry.encrypted ? 0x1 : 0;
        const crc = crc32(data);
        const stored = entry.encrypted ? Buffer.concat([Buffer.alloc(12), data]) : data;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(flags, 6);
        local.writeUInt16LE(0, 8);
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(stored.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);
        localParts.push(local, name, stored);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE((3 << 8) | 20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(flags, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(stored.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        const external = entry.unixPermissions ? (entry.unixPermissions << 16) >>> 0 : 0;
        central.writeUInt32LE(external, 38);
        central.writeUInt32LE(offset, 42);
        centralParts.push(central, name);
        offset += local.length + name.length + stored.length;
    }
    const centralBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...localParts, centralBuf, eocd]);
}

const VALID_OBJ = [
    "mtllib model.mtl",
    "v 0 0 0",
    "v 1 0 0",
    "v 0 1 0",
    "vt 0 0",
    "vt 1 0",
    "vt 0 1",
    "vn 0 0 1",
    "usemtl mat",
    "f 1/1/1 2/2/1 3/3/1"
].join("\n");
const VALID_MTL = [
    "newmtl mat",
    "Kd 0.8 0.2 0.2",
    "map_Kd https://evil.example.com/remote.png",
    "map_Kd ../secret.png",
    "map_Kd /etc/passwd",
    "map_Kd tex.png"
].join("\n");

async function makeValidModelZip() {
    const png = await makePng(32, 32, { r: 200, g: 50, b: 50, alpha: 1 });
    const zip = new JSZip();
    zip.file("folder/model.obj", VALID_OBJ);
    zip.file("folder/model.mtl", VALID_MTL);
    zip.file("folder/tex.png", png);
    return zip.generateAsync({ type: "nodebuffer" });
}

function makeGlb({ positions = [[0, 0, 0], [1, 0, 0], [0, 1, 0]], indices = [0, 1, 2], images = [], extra = {} } = {}) {
    const posArray = new Float32Array(positions.flat());
    const idxArray = new Uint16Array(indices);
    const posBytes = Buffer.from(posArray.buffer);
    const idxBytes = Buffer.from(idxArray.buffer);
    const paddedIdxLen = Math.ceil(idxBytes.length / 4) * 4;
    const bin = Buffer.concat([posBytes, idxBytes, Buffer.alloc(paddedIdxLen - idxBytes.length)]);
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const p of positions) {
        for (let i = 0; i < 3; i += 1) {
            min[i] = Math.min(min[i], p[i]);
            max[i] = Math.max(max[i], p[i]);
        }
    }
    const json = {
        asset: { version: "2.0" },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{
            primitives: [{
                attributes: { POSITION: 0 },
                indices: 1,
                mode: 4
            }]
        }],
        buffers: [{ byteLength: bin.length }],
        bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: posBytes.length, target: 34962 },
            { buffer: 0, byteOffset: posBytes.length, byteLength: idxBytes.length, target: 34963 }
        ],
        accessors: [
            { bufferView: 0, componentType: 5126, count: positions.length, type: "VEC3", min, max },
            { bufferView: 1, componentType: 5123, count: indices.length, type: "SCALAR" }
        ],
        ...extra
    };
    if (images.length) {
        json.images = images;
    }
    let jsonBuf = Buffer.from(JSON.stringify(json), "utf8");
    const jsonPad = (4 - (jsonBuf.length % 4)) % 4;
    jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]);
    const total = 12 + 8 + jsonBuf.length + 8 + bin.length;
    const header = Buffer.alloc(12);
    header.writeUInt32LE(0x46546c67, 0);
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(total, 8);
    const jsonHeader = Buffer.alloc(8);
    jsonHeader.writeUInt32LE(jsonBuf.length, 0);
    jsonHeader.writeUInt32LE(0x4e4f534a, 4);
    const binHeader = Buffer.alloc(8);
    binHeader.writeUInt32LE(bin.length, 0);
    binHeader.writeUInt32LE(0x004e4942, 4);
    return Buffer.concat([header, jsonHeader, jsonBuf, binHeader, bin]);
}

test("005_uploads_review_queue.sql is portable and adds upload/review columns", () => {
    const files = listMigrationFiles();
    assert.ok(files.includes("005_uploads_review_queue.sql"));
    assert.ok(files.indexOf("005_uploads_review_queue.sql") > files.indexOf("004_published_assets.sql"));
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, "005_uploads_review_queue.sql"), "utf8");
    assert.match(sql, /ALTER TABLE users[\s\S]*ADD COLUMN avatar_key VARCHAR\(160\) NULL/);
    assert.match(sql, /MODIFY COLUMN roblox_user_id BIGINT UNSIGNED NULL/);
    assert.match(sql, /ADD COLUMN source_type ENUM\('roblox_preset', 'uploaded_model'\) NOT NULL DEFAULT 'roblox_preset'/);
    assert.match(sql, /ADD COLUMN review_status ENUM\('validating', 'validation_failed', 'pending_review', 'approved', 'rejected'\) NOT NULL DEFAULT 'approved'/);
    assert.match(sql, /ADD COLUMN category ENUM\('avatar', 'accessory', 'rig', 'clothing', 'other'\) NOT NULL DEFAULT 'avatar'/);
    assert.match(sql, /ADD COLUMN license VARCHAR\(32\) NOT NULL DEFAULT 'personal_use'/);
    assert.match(sql, /ADD COLUMN source_format ENUM\('roblox', 'obj', 'glb'\) NOT NULL DEFAULT 'roblox'/);
    assert.match(sql, /ADD COLUMN storage_key VARCHAR\(64\) NULL/);
    assert.match(sql, /ADD COLUMN thumb_key VARCHAR\(160\) NULL/);
    assert.match(sql, /ADD COLUMN file_sha256 CHAR\(64\) NULL/);
    assert.match(sql, /ADD COLUMN file_size_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0/);
    assert.match(sql, /ADD COLUMN validation_json JSON NULL/);
    assert.match(sql, /ADD COLUMN reviewed_by_user_id BIGINT UNSIGNED NULL/);
    assert.match(sql, /ADD COLUMN reviewed_at DATETIME NULL/);
    assert.match(sql, /ADD COLUMN review_note VARCHAR\(280\) NULL/);
    assert.match(sql, /idx_published_assets_review \(review_status, moderation_status, visibility, created_at\)/);
    assert.match(sql, /idx_published_assets_sha256 \(file_sha256\)/);
    assert.match(sql, /FOREIGN KEY \(reviewed_by_user_id\) REFERENCES users \(id\) ON DELETE SET NULL/);
    assert.match(sql, /utf8mb4_unicode_ci/);
    assert.doesNotMatch(sql, /ADD COLUMN IF NOT EXISTS/i);
    assert.doesNotMatch(sql, /validation_json JSON[^,\n]*DEFAULT/i);
    assert.doesNotMatch(sql, /ADD COLUMN[^\n]*TEXT[^\n]*DEFAULT/i);
});

test("avatar upload rejects SVG, spoofed magic bytes, and oversized files", async (t) => {
    const repo = createMemoryRepository();
    const user = await seedUser(repo, { username: "avataruser" });
    const cookie = await sessionCookieFor(repo, user);
    const srv = await startServer({ repo });
    t.after(() => srv.close());

    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const svgRes = await uploadMultipart(srv.base, "/api/account/avatar", {
        files: [{ field: "avatar", filename: "evil.svg", type: "image/svg+xml", data: svg }],
        cookie
    });
    assert.equal(svgRes.status, 422);
    assert.equal((await svgRes.json()).code, "avatar_svg_rejected");

    const png = await makePng();
    const spoofRes = await uploadMultipart(srv.base, "/api/account/avatar", {
        files: [{ field: "avatar", filename: "spoof.jpg", type: "image/jpeg", data: png }],
        cookie
    });
    assert.equal(spoofRes.status, 422);
    assert.equal((await spoofRes.json()).code, "avatar_format_mismatch");

    const fakePng = await uploadMultipart(srv.base, "/api/account/avatar", {
        files: [{ field: "avatar", filename: "fake.png", type: "image/png", data: Buffer.from("not an image at all") }],
        cookie
    });
    assert.equal(fakePng.status, 422);
    assert.equal((await fakePng.json()).code, "avatar_invalid_format");

    const oversize = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2 * 1024 * 1024 + 100)]);
    const bigRes = await uploadMultipart(srv.base, "/api/account/avatar", {
        files: [{ field: "avatar", filename: "big.png", type: "image/png", data: oversize }],
        cookie
    });
    assert.ok([413, 422].includes(bigRes.status));
    const bigBody = await bigRes.json();
    assert.ok(["upload_too_large", "avatar_too_large"].includes(bigBody.code));

    // Unauthenticated / bad origin / non-multipart.
    const guest = await uploadMultipart(srv.base, "/api/account/avatar", {
        files: [{ field: "avatar", filename: "a.png", type: "image/png", data: png }]
    });
    assert.equal(guest.status, 401);
    const badOrigin = await uploadMultipart(srv.base, "/api/account/avatar", {
        files: [{ field: "avatar", filename: "a.png", type: "image/png", data: png }],
        cookie,
        origin: "https://evil.example"
    });
    assert.equal(badOrigin.status, 403);
    const jsonPost = await sendJson(srv.base, "POST", "/api/account/avatar", {}, { cookie });
    assert.equal(jsonPost.status, 415);
});

test("avatar upload accepts PNG/JPEG/WebP, strips EXIF, serves webp safely, replaces and removes files", async (t) => {
    const repo = createMemoryRepository();
    const user = await seedUser(repo, { username: "picuser" });
    const cookie = await sessionCookieFor(repo, user);
    const srv = await startServer({ repo });
    t.after(() => srv.close());

    const png = await makePng(200, 150);
    const first = await uploadMultipart(srv.base, "/api/account/avatar", {
        files: [{ field: "avatar", filename: "me.png", type: "image/png", data: png }],
        cookie
    });
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.success, true);
    assert.match(firstBody.avatarUrl, /^\/api\/media\/avatars\/[A-Za-z0-9_-]{8,24}\/[a-f0-9]{16}\.webp$/);
    const firstUrl = firstBody.avatarUrl;
    const firstKey = repo.users.get(user.id).avatarKey;
    const firstPath = srv.storage.avatarPath(firstKey.split("/")[0], firstKey.split("/")[1]);
    assert.equal(await fsp.stat(firstPath).then(() => true), true);

    const mediaRes = await fetch(`${srv.base}${firstUrl}`);
    assert.equal(mediaRes.status, 200);
    assert.equal(mediaRes.headers.get("content-type"), "image/webp");
    assert.equal(mediaRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(mediaRes.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.match(mediaRes.headers.get("cache-control"), /public, max-age=86400, immutable/);
    const mediaBuf = Buffer.from(await mediaRes.arrayBuffer());
    const meta = await sharp(mediaBuf).metadata();
    assert.equal(meta.format, "webp");
    assert.ok(meta.width <= 512 && meta.height <= 512);

    // EXIF-bearing JPEG is re-encoded to WebP with metadata stripped.
    const jpeg = await makeJpegWithExif();
    const second = await uploadMultipart(srv.base, "/api/account/avatar", {
        files: [{ field: "avatar", filename: "me.jpg", type: "image/jpeg", data: jpeg }],
        cookie
    });
    assert.equal(second.status, 200);
    const secondBody = await second.json();
    assert.notEqual(secondBody.avatarUrl, firstUrl);
    assert.equal(await fsp.stat(firstPath).then(() => true).catch(() => false), false, "old avatar file deleted");
    const jpegKey = repo.users.get(user.id).avatarKey;
    const jpegPath = srv.storage.avatarPath(jpegKey.split("/")[0], jpegKey.split("/")[1]);
    const jpegMedia = await fetch(`${srv.base}${secondBody.avatarUrl}`);
    const jpegBuf = Buffer.from(await jpegMedia.arrayBuffer());
    const jpegMeta = await sharp(jpegBuf).metadata();
    assert.equal(jpegMeta.format, "webp");
    assert.equal(jpegMeta.exif, undefined);
    assert.equal(jpegBuf.includes(Buffer.from("secret-exif-marker")), false);

    // WebP accepted too.
    const webp = await makeWebp();
    const third = await uploadMultipart(srv.base, "/api/account/avatar", {
        files: [{ field: "avatar", filename: "me.webp", type: "image/webp", data: webp }],
        cookie
    });
    assert.equal(third.status, 200);
    assert.equal(await fsp.stat(jpegPath).then(() => true).catch(() => false), false);

    // Exposed on /api/auth/me and /api/users/:username.
    const me = await (await fetch(`${srv.base}/api/auth/me`, { headers: { cookie } })).json();
    assert.match(me.user.avatarUrl, /^\/api\/media\/avatars\//);
    const pub = await (await fetch(`${srv.base}/api/users/picuser`)).json();
    assert.match(pub.user.avatarUrl, /^\/api\/media\/avatars\//);

    // Invalid media paths.
    assert.equal((await fetch(`${srv.base}/api/media/avatars/..%2f..%2fetc/passwd`)).status, 400);
    assert.equal((await fetch(`${srv.base}/api/media/avatars/${user.publicId}/deadbeefdeadbeef.webp`)).status, 404);

    // Remove avatar.
    const removeRes = await sendJson(srv.base, "DELETE", "/api/account/avatar", undefined, { cookie });
    assert.equal(removeRes.status, 200);
    const removeBody = await removeRes.json();
    assert.equal(removeBody.avatarUrl, null);
    assert.equal(repo.users.get(user.id).avatarKey, null);
    const lastKey = jpegKey;
    assert.equal(await fsp.stat(srv.storage.avatarPath(lastKey.split("/")[0], lastKey.split("/")[1])).then(() => true).catch(() => false), false);

    const audits = await repo.findAuditLogsByActor(user.id);
    assert.ok(audits.some((entry) => entry.action === "avatar_updated"));
    assert.ok(audits.some((entry) => entry.action === "avatar_removed"));
});

test("model zip upload validates, sanitizes MTL, enforces private pending media, and flags duplicates", async (t) => {
    const repo = createMemoryRepository();
    const owner = await seedUser(repo, { username: "uploader" });
    const other = await seedUser(repo, { username: "otheruser" });
    const admin = await seedUser(repo, { username: "adminuser", role: "admin" });
    const ownerCookie = await sessionCookieFor(repo, owner);
    const otherCookie = await sessionCookieFor(repo, other);
    const adminCookie = await sessionCookieFor(repo, admin);
    const srv = await startServer({ repo });
    t.after(() => srv.close());

    const zip = await makeValidModelZip();
    const res = await uploadMultipart(srv.base, "/api/account/assets/upload", {
        fields: {
            title: "Uploaded Model",
            description: "Test upload",
            tags: JSON.stringify(["r15", "custom"]),
            category: "accessory",
            license: "cc_by",
            visibility: "public",
            robloxUserId: "12345",
            robloxUsername: "tester"
        },
        files: [{ field: "file", filename: "model.zip", type: "application/zip", data: zip }],
        cookie: ownerCookie
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.success, true);
    const asset = body.asset;
    assert.equal(asset.sourceType, "uploaded_model");
    assert.equal(asset.reviewStatus, "pending_review");
    assert.equal(asset.sourceFormat, "obj");
    assert.equal(asset.category, "accessory");
    assert.equal(asset.license, "cc_by");
    assert.equal(asset.robloxUserId, "12345");
    assert.equal(asset.preset, null);
    assert.equal(asset.validation.triangles, 1);
    assert.equal(asset.validation.vertices, 3);
    assert.equal(asset.validation.textures, 1);
    assert.ok(Array.isArray(asset.validation.warnings));
    assert.ok(asset.thumbnailMediaUrl === null);

    const pendingDir = srv.storage.modelDir("pending", asset.publicId);
    const manifest = JSON.parse(await fsp.readFile(path.join(pendingDir, "manifest.json"), "utf8"));
    assert.equal(manifest.sha256, asset.validation.sha256);
    const mtl = await fsp.readFile(path.join(pendingDir, "model.mtl"), "utf8");
    assert.match(mtl, /map_Kd textures\/tex\.png/);
    assert.doesNotMatch(mtl, /evil\.example|\.\.\/|passwd/);
    const obj = await fsp.readFile(path.join(pendingDir, "model.obj"), "utf8");
    assert.match(obj, /^mtllib model\.mtl$/m);

    // Pending media privacy: guest 401, other 403, owner/admin 200 private.
    const modelPath = `/api/media/models/pending/${asset.publicId}/model.obj`;
    const guest = await fetch(`${srv.base}${modelPath}`);
    assert.equal(guest.status, 401);
    const otherRes = await fetch(`${srv.base}${modelPath}`, { headers: { cookie: otherCookie } });
    assert.equal(otherRes.status, 403);
    const ownerRes = await fetch(`${srv.base}${modelPath}`, { headers: { cookie: ownerCookie } });
    assert.equal(ownerRes.status, 200);
    assert.match(ownerRes.headers.get("cache-control"), /private, no-store/);
    assert.equal(ownerRes.headers.get("cross-origin-resource-policy"), "cross-origin");
    const adminRes = await fetch(`${srv.base}${modelPath}`, { headers: { cookie: adminCookie } });
    assert.equal(adminRes.status, 200);

    // Pending asset is not publicly listed.
    const community = await (await fetch(`${srv.base}/api/community/assets`)).json();
    assert.equal(community.assets.some((entry) => entry.publicId === asset.publicId), false);
    const userAssets = await (await fetch(`${srv.base}/api/users/uploader/assets`)).json();
    assert.equal(userAssets.assets.length, 0);

    // Path traversal / disallowed path attempts.
    for (const bad of [
        `/api/media/models/pending/${asset.publicId}/..%2f..%2fetc%2fpasswd`,
        `/api/media/models/pending/${asset.publicId}/textures%2f..%2fmanifest.json`,
        `/api/media/models/pending/${asset.publicId}/manifest.json`,
        `/api/media/models/approved/${asset.publicId}/model.obj`
    ]) {
        const badRes = await fetch(`${srv.base}${bad}`, { headers: { cookie: ownerCookie } });
        assert.ok([400, 404].includes(badRes.status), `${bad} -> ${badRes.status}`);
    }

    // Duplicate SHA-256 is a warning, not a rejection.
    const dupRes = await uploadMultipart(srv.base, "/api/account/assets/upload", {
        fields: { title: "Duplicate Upload", visibility: "unlisted" },
        files: [{ field: "file", filename: "model.zip", type: "application/zip", data: zip }],
        cookie: ownerCookie
    });
    assert.equal(dupRes.status, 201);
    const dupBody = await dupRes.json();
    assert.equal(dupBody.asset.validation.duplicateOf, asset.publicId);
    assert.ok(dupBody.asset.validation.warnings.some((w) => /Duplicate SHA-256/.test(w)));

    // Owner metadata PATCH works; owner cannot self-approve or bypass moderation.
    const patch = await sendJson(srv.base, "PATCH", `/api/account/assets/${asset.publicId}`, {
        title: "Edited Upload",
        category: "rig",
        license: "mit",
        reviewStatus: "approved",
        moderationStatus: "hidden"
    }, { cookie: ownerCookie });
    assert.equal(patch.status, 200);
    const patched = (await patch.json()).asset;
    assert.equal(patched.title, "Edited Upload");
    assert.equal(patched.category, "rig");
    assert.equal(patched.license, "mit");
    assert.equal(patched.reviewStatus, "pending_review");
    assert.equal(patched.moderationStatus, "active");
    const onlyForbidden = await sendJson(srv.base, "PATCH", `/api/account/assets/${asset.publicId}`, {
        reviewStatus: "approved"
    }, { cookie: ownerCookie });
    assert.equal(onlyForbidden.status, 400);
    assert.equal((await onlyForbidden.json()).code, "asset_no_changes");

    const audits = await repo.findAuditLogsByActor(owner.id);
    assert.ok(audits.some((entry) => entry.action === "asset_submitted"));
});

test("model zip safety rejects Zip Slip, symlinks, encryption, disallowed files, zip bombs, bad geometry, and MTL/GLB URI abuse", async (t) => {
    const repo = createMemoryRepository();
    const owner = await seedUser(repo, { username: "safetyuser" });
    const cookie = await sessionCookieFor(repo, owner);
    const srv = await startServer({ repo });
    t.after(() => srv.close());

    const png = await makePng(16, 16);
    const obj = VALID_OBJ;

    const cases = [
        {
            name: "zip slip",
            zip: buildRawZip([
                { name: "../evil.obj", data: obj },
                { name: "model.obj", data: obj }
            ]),
            code: "model_zip_slip"
        },
        {
            name: "absolute path",
            zip: buildRawZip([{ name: "/abs/model.obj", data: obj }]),
            code: "model_zip_slip"
        },
        {
            name: "symlink",
            zip: buildRawZip([
                { name: "link.png", data: png, unixPermissions: 0o120777 },
                { name: "model.obj", data: obj }
            ]),
            code: "model_zip_symlink"
        },
        {
            name: "encrypted",
            zip: buildRawZip([{ name: "model.obj", data: obj, encrypted: true }]),
            code: "model_zip_encrypted"
        },
        {
            name: "disallowed exe",
            zip: buildRawZip([
                { name: "model.obj", data: obj },
                { name: "payload.exe", data: "MZ" }
            ]),
            code: "model_zip_disallowed_file"
        },
        {
            name: "disallowed js",
            zip: buildRawZip([
                { name: "model.obj", data: obj },
                { name: "x.js", data: "alert(1)" }
            ]),
            code: "model_zip_disallowed_file"
        },
        {
            name: "disallowed svg",
            zip: buildRawZip([
                { name: "model.obj", data: obj },
                { name: "x.svg", data: "<svg/>" }
            ]),
            code: "model_zip_disallowed_file"
        },
        {
            name: "nested archive",
            zip: buildRawZip([
                { name: "model.obj", data: obj },
                { name: "inner.zip", data: "PK" }
            ]),
            code: "model_zip_nested_archive"
        },
        {
            name: "svg renamed png",
            zip: buildRawZip([
                { name: "model.obj", data: obj },
                { name: "tex.png", data: "<svg xmlns='http://www.w3.org/2000/svg'/>" }
            ]),
            code: "model_invalid_texture"
        },
        {
            name: "missing obj",
            zip: buildRawZip([{ name: "readme.txt", data: "no" }]),
            code: "model_zip_disallowed_file"
        },
        {
            name: "ambiguous obj",
            zip: buildRawZip([
                { name: "a.obj", data: obj },
                { name: "b.obj", data: obj }
            ]),
            code: "model_ambiguous_obj"
        },
        {
            name: "non-finite geometry",
            zip: buildRawZip([{ name: "model.obj", data: "v NaN 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n" }]),
            code: "model_invalid_geometry"
        },
        {
            name: "empty geometry",
            zip: buildRawZip([{ name: "model.obj", data: "v 0 0 0\nv 1 0 0\nv 0 1 0\n" }]),
            code: "model_empty_geometry"
        }
    ];

    for (const testCase of cases) {
        const res = await uploadMultipart(srv.base, "/api/account/assets/upload", {
            fields: { title: `Bad ${testCase.name}`, visibility: "public" },
            files: [{ field: "file", filename: "model.zip", type: "application/zip", data: testCase.zip }],
            cookie
        });
        assert.equal(res.status, 422, `${testCase.name} status`);
        const body = await res.json();
        assert.equal(body.success, false);
        assert.equal(body.code, testCase.code, `${testCase.name} code`);
        assert.ok(Array.isArray(body.errors) && body.errors.length >= 1);
    }

    // No orphan staging folders remain after validation failures.
    const tmpEntries = await fsp.readdir(srv.storage.dirs.tmp);
    assert.equal(tmpEntries.filter((name) => name.startsWith("model-")).length, 0);

    // Zip bomb (streaming uncompressed cap) checked directly with tight limits.
    const bombDir = await fsp.mkdtemp(path.join(os.tmpdir(), "aae-bomb-"));
    t.after(() => fsp.rm(bombDir, { recursive: true, force: true }));
    const bombZip = buildRawZip([
        { name: "model.obj", data: obj },
        { name: "big.png", data: Buffer.concat([png, Buffer.alloc(4096)]) }
    ]);
    const bombPath = path.join(bombDir, "bomb.zip");
    await fsp.writeFile(bombPath, bombZip);
    await assert.rejects(
        () => validateModelUpload({
            inputPath: bombPath,
            filename: "bomb.zip",
            outputDir: path.join(bombDir, "out"),
            maxBytes: 1024 * 1024,
            maxUncompressedBytes: 300,
            maxTriangles: 100
        }),
        (err) => err instanceof ValidationError && ["model_zip_bomb", "model_zip_disallowed_file"].includes(err.code)
    );
    assert.equal(await fsp.stat(path.join(bombDir, "out")).then(() => true).catch(() => false), false);

    // Too many entries.
    const manyEntries = [];
    for (let i = 0; i < 70; i += 1) {
        manyEntries.push({ name: `t${i}.png`, data: png });
    }
    manyEntries.push({ name: "model.obj", data: obj });
    const manyZip = buildRawZip(manyEntries);
    const manyPath = path.join(bombDir, "many.zip");
    await fsp.writeFile(manyPath, manyZip);
    await assert.rejects(
        () => validateModelUpload({
            inputPath: manyPath,
            filename: "many.zip",
            outputDir: path.join(bombDir, "many-out"),
            maxBytes: 1024 * 1024,
            maxUncompressedBytes: 10 * 1024 * 1024,
            maxTriangles: 100
        }),
        (err) => err instanceof ValidationError && err.code === "model_zip_too_many_entries"
    );

    // Triangle budget (direct validator with a tight limit).
    const triangleZip = buildRawZip([{
        name: "model.obj",
        data: "v 0 0 0\nv 1 0 0\nv 0 1 0\nv 1 1 0\nf 1 2 3\nf 2 4 3\nf 1 2 4\n"
    }]);
    const trianglePath = path.join(bombDir, "triangles.zip");
    await fsp.writeFile(trianglePath, triangleZip);
    await assert.rejects(
        () => validateModelUpload({
            inputPath: trianglePath,
            filename: "triangles.zip",
            outputDir: path.join(bombDir, "tri-out"),
            maxBytes: 1024 * 1024,
            maxUncompressedBytes: 10 * 1024 * 1024,
            maxTriangles: 2
        }),
        (err) => err instanceof ValidationError && err.code === "model_too_many_triangles"
    );

    // GLB external URIs and invalid geometry.
    const pngGlbUri = `data:image/png;base64,${png.toString("base64")}`;
    const externalImage = makeGlb({
        images: [{ uri: "https://evil.example.com/tex.png" }]
    });
    const externalBuffer = makeGlb({
        extra: { buffers: [{ byteLength: 16, uri: "../buffer.bin" }] }
    });
    const svgDataUri = makeGlb({
        images: [{ uri: `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}` }]
    });
    const badPositions = makeGlb({ positions: [[0, 0, 0], [NaN, 0, 0], [0, 1, 0]] });
    const validGlbWithDataImage = makeGlb({
        images: [{ uri: pngGlbUri }]
    });

    for (const [name, data, code] of [
        ["external image", externalImage, "model_external_uri"],
        ["external buffer", externalBuffer, "model_external_uri"],
        ["svg data uri", svgDataUri, "model_external_uri"],
        ["nan positions", badPositions, "model_invalid_geometry"]
    ]) {
        const res = await uploadMultipart(srv.base, "/api/account/assets/upload", {
            fields: { title: `Bad glb ${name}`, visibility: "public" },
            files: [{ field: "file", filename: "model.glb", type: "model/gltf-binary", data }],
            cookie
        });
        assert.equal(res.status, 422, `${name} status`);
        assert.equal((await res.json()).code, code, `${name} code`);
    }

    // Spoofed .glb magic bytes.
    const spoofGlb = await uploadMultipart(srv.base, "/api/account/assets/upload", {
        fields: { title: "Spoof glb" },
        files: [{ field: "file", filename: "model.glb", type: "model/gltf-binary", data: Buffer.from("not a glb") }],
        cookie
    });
    assert.equal(spoofGlb.status, 422);
    assert.equal((await spoofGlb.json()).code, "model_invalid_glb");

    // Valid GLB with embedded data image is accepted.
    const okGlb = await uploadMultipart(srv.base, "/api/account/assets/upload", {
        fields: { title: "Valid GLB", visibility: "public" },
        files: [{ field: "file", filename: "model.glb", type: "model/gltf-binary", data: validGlbWithDataImage }],
        cookie
    });
    assert.equal(okGlb.status, 201);
    const okGlbBody = await okGlb.json();
    assert.equal(okGlbBody.asset.sourceFormat, "glb");
    assert.equal(okGlbBody.asset.validation.textures, 1);
    assert.equal(okGlbBody.asset.validation.triangles, 1);

    const audits = await repo.findAuditLogsByActor(owner.id);
    assert.ok(audits.some((entry) => entry.action === "asset_upload_rejected_validation"));
});

test("pending upload limit, user storage quota, and global storage cap are enforced", async (t) => {
    // Pending limit = 1.
    {
        const repo = createMemoryRepository();
        const user = await seedUser(repo, { username: "limituser" });
        const cookie = await sessionCookieFor(repo, user);
        const srv = await startServer({
            repo,
            storageConfig: { maxPendingUploadsPerUser: 1 }
        });
        t.after(() => srv.close());
        const zip = await makeValidModelZip();
        const first = await uploadMultipart(srv.base, "/api/account/assets/upload", {
            fields: { title: "First" },
            files: [{ field: "file", filename: "model.zip", type: "application/zip", data: zip }],
            cookie
        });
        assert.equal(first.status, 201);
        const second = await uploadMultipart(srv.base, "/api/account/assets/upload", {
            fields: { title: "Second" },
            files: [{ field: "file", filename: "model.zip", type: "application/zip", data: zip }],
            cookie
        });
        assert.equal(second.status, 409);
        assert.equal((await second.json()).code, "upload_pending_limit");
    }
    // User quota.
    {
        const repo = createMemoryRepository();
        const user = await seedUser(repo, { username: "quotauser" });
        const cookie = await sessionCookieFor(repo, user);
        const srv = await startServer({
            repo,
            storageConfig: { userStorageQuotaBytes: 128 }
        });
        t.after(() => srv.close());
        const zip = await makeValidModelZip();
        const res = await uploadMultipart(srv.base, "/api/account/assets/upload", {
            fields: { title: "Quota" },
            files: [{ field: "file", filename: "model.zip", type: "application/zip", data: zip }],
            cookie
        });
        assert.equal(res.status, 413);
        assert.equal((await res.json()).code, "storage_quota");
    }
    // Global storage cap.
    {
        const repo = createMemoryRepository();
        const user = await seedUser(repo, { username: "globaluser" });
        const cookie = await sessionCookieFor(repo, user);
        const srv = await startServer({
            repo,
            storageConfig: { storageMaxBytes: 8 }
        });
        t.after(() => srv.close());
        const png = await makePng();
        const res = await uploadMultipart(srv.base, "/api/account/avatar", {
            files: [{ field: "avatar", filename: "a.png", type: "image/png", data: png }],
            cookie
        });
        assert.equal(res.status, 413);
        assert.equal((await res.json()).code, "storage_full");
    }
});

test("admin review queue lists pending uploads, approves/rejects, hides/restores, and exposes approved models", async (t) => {
    const repo = createMemoryRepository();
    const owner = await seedUser(repo, { username: "reviewowner" });
    const other = await seedUser(repo, { username: "reviewother" });
    const admin = await seedUser(repo, { username: "reviewadmin", role: "admin" });
    const ownerCookie = await sessionCookieFor(repo, owner);
    const otherCookie = await sessionCookieFor(repo, other);
    const adminCookie = await sessionCookieFor(repo, admin);
    const srv = await startServer({ repo });
    t.after(() => srv.close());

    const zip = await makeValidModelZip();
    const png = await makePng(64, 64);
    const uploaded = await uploadMultipart(srv.base, "/api/account/assets/upload", {
        fields: {
            title: "Needs Review",
            description: "Pending model",
            category: "avatar",
            license: "personal_use",
            visibility: "public"
        },
        files: [
            { field: "file", filename: "model.zip", type: "application/zip", data: zip },
            { field: "thumbnail", filename: "thumb.png", type: "image/png", data: png }
        ],
        cookie: ownerCookie
    });
    assert.equal(uploaded.status, 201);
    const asset = (await uploaded.json()).asset;
    assert.ok(asset.thumbnailMediaUrl.endsWith(`/pending/${asset.publicId}/thumb.webp`));

    // Authorization on review queue.
    assert.equal((await fetch(`${srv.base}/api/admin/review-queue`)).status, 401);
    assert.equal((await fetch(`${srv.base}/api/admin/review-queue`, { headers: { cookie: ownerCookie } })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/admin/review-queue`, { headers: { cookie: adminCookie } })).status, 200);

    const queueRes = await fetch(`${srv.base}/api/admin/review-queue`, { headers: { cookie: adminCookie } });
    const queue = await queueRes.json();
    assert.equal(queue.success, true);
    assert.equal(queue.pendingCount, 1);
    assert.equal(queue.assets.length, 1);
    const pendingAsset = queue.assets[0];
    assert.equal(pendingAsset.publicId, asset.publicId);
    assert.equal(pendingAsset.author.username, "reviewowner");
    assert.equal(pendingAsset.author.email, "reviewowner@example.test");
    assert.ok(pendingAsset.validation);
    assert.equal(pendingAsset.validation.triangles, 1);
    assert.equal(pendingAsset.previewBaseUrl, `/api/media/models/pending/${asset.publicId}`);
    assert.ok(pendingAsset.thumbnailMediaUrl.endsWith("/thumb.webp"));

    const badStatus = await fetch(`${srv.base}/api/admin/review-queue?status=nope`, { headers: { cookie: adminCookie } });
    assert.equal(badStatus.status, 400);

    // Reject requires a reason and keeps files private.
    const rejectNoReason = await sendJson(
        srv.base, "POST", `/api/admin/review-queue/${asset.publicId}/reject`,
        { reason: "   " }, { cookie: adminCookie }
    );
    assert.equal(rejectNoReason.status, 400);
    assert.equal((await rejectNoReason.json()).code, "review_reason_required");

    const rejectRes = await sendJson(
        srv.base, "POST", `/api/admin/review-queue/${asset.publicId}/reject`,
        { reason: "Broken materials" }, { cookie: adminCookie }
    );
    assert.equal(rejectRes.status, 200);
    const rejected = (await rejectRes.json()).asset;
    assert.equal(rejected.reviewStatus, "rejected");
    assert.equal(rejected.reviewNote, "Broken materials");
    assert.equal((await fetch(`${srv.base}/api/community/assets/${asset.publicId}`)).status, 404);
    assert.equal((await fetch(`${srv.base}/api/media/models/approved/${asset.publicId}/model.obj`)).status, 404);
    assert.equal(
        (await fetch(`${srv.base}/api/media/models/pending/${asset.publicId}/model.obj`, {
            headers: { cookie: ownerCookie }
        })).status,
        200
    );
    const rejectAgain = await sendJson(
        srv.base, "POST", `/api/admin/review-queue/${asset.publicId}/reject`,
        { reason: "again" }, { cookie: adminCookie }
    );
    assert.equal(rejectAgain.status, 409);

    // Upload another and approve it.
    const second = await uploadMultipart(srv.base, "/api/account/assets/upload", {
        fields: { title: "Approve Me", visibility: "public", category: "clothing", license: "cc0" },
        files: [{ field: "file", filename: "model.zip", type: "application/zip", data: zip }],
        cookie: ownerCookie
    });
    assert.equal(second.status, 201);
    const approvedCandidate = (await second.json()).asset;

    const nonAdminApprove = await sendJson(
        srv.base, "POST", `/api/admin/review-queue/${approvedCandidate.publicId}/approve`,
        {}, { cookie: ownerCookie }
    );
    assert.equal(nonAdminApprove.status, 403);

    const approveRes = await sendJson(
        srv.base, "POST", `/api/admin/review-queue/${approvedCandidate.publicId}/approve`,
        { reviewNote: "Looks good" }, { cookie: adminCookie }
    );
    assert.equal(approveRes.status, 200);
    const approved = (await approveRes.json()).asset;
    assert.equal(approved.reviewStatus, "approved");
    assert.equal(approved.moderationStatus, "active");
    assert.equal(approved.reviewNote, "Looks good");
    assert.equal(await fsp.stat(srv.storage.modelDir("pending", approvedCandidate.publicId)).then(() => true).catch(() => false), false);
    assert.equal(await fsp.stat(srv.storage.modelDir("approved", approvedCandidate.publicId)).then(() => true), true);

    // Public community lists approved uploaded model with source/category/license.
    const community = await (await fetch(`${srv.base}/api/community/assets`)).json();
    const listed = community.assets.find((entry) => entry.publicId === approvedCandidate.publicId);
    assert.ok(listed);
    assert.equal(listed.sourceType, "uploaded_model");
    assert.equal(listed.sourceFormat, "obj");
    assert.equal(listed.category, "clothing");
    assert.equal(listed.license, "cc0");
    assert.equal(listed.author.avatarUrl, null);

    // Approved media is public with cache headers.
    const mediaRes = await fetch(`${srv.base}/api/media/models/approved/${approvedCandidate.publicId}/model.obj`);
    assert.equal(mediaRes.status, 200);
    assert.match(mediaRes.headers.get("cache-control"), /public, max-age=3600/);
    assert.equal(mediaRes.headers.get("cross-origin-resource-policy"), "cross-origin");
    const approvedSingle = await fetch(`${srv.base}/api/community/assets/${approvedCandidate.publicId}`);
    assert.equal(approvedSingle.status, 200);

    // Hide / restore via existing admin asset moderation route.
    const hideRes = await sendJson(
        srv.base, "PATCH", `/api/admin/assets/${approvedCandidate.publicId}`,
        { moderationStatus: "hidden", moderationReason: "Reported" }, { cookie: adminCookie }
    );
    assert.equal(hideRes.status, 200);
    assert.equal((await fetch(`${srv.base}/api/community/assets/${approvedCandidate.publicId}`)).status, 404);
    assert.equal((await fetch(`${srv.base}/api/media/models/approved/${approvedCandidate.publicId}/model.obj`)).status, 404);
    const hiddenQueue = await (await fetch(`${srv.base}/api/admin/review-queue?status=hidden`, {
        headers: { cookie: adminCookie }
    })).json();
    assert.ok(hiddenQueue.assets.some((entry) => entry.publicId === approvedCandidate.publicId));
    const restoreRes = await sendJson(
        srv.base, "PATCH", `/api/admin/assets/${approvedCandidate.publicId}`,
        { moderationStatus: "active" }, { cookie: adminCookie }
    );
    assert.equal(restoreRes.status, 200);
    assert.equal((await fetch(`${srv.base}/api/media/models/approved/${approvedCandidate.publicId}/model.obj`)).status, 200);

    // Owner PATCH cannot bypass moderation.
    const ownerBypass = await sendJson(
        srv.base, "PATCH", `/api/account/assets/${approvedCandidate.publicId}`,
        { title: "Still Public", moderationStatus: "hidden", reviewStatus: "rejected" },
        { cookie: ownerCookie }
    );
    assert.equal(ownerBypass.status, 200);
    assert.equal((await ownerBypass.json()).asset.moderationStatus, "active");

    const audits = await repo.findAuditLogsByActor(admin.id);
    assert.ok(audits.some((entry) => entry.action === "admin_asset_approved"));
    assert.ok(audits.some((entry) => entry.action === "admin_asset_rejected"));
    assert.ok(audits.some((entry) => entry.action === "admin_asset_moderated"));
});

test("approved model downloads: OBJ conversion/cache/zip, GLB direct + unsupported conversion, and deletion cleanup", async (t) => {
    const { ConversionPool } = require("../worker/conversion-pool");
    const repo = createMemoryRepository();
    const owner = await seedUser(repo, { username: "downloadowner" });
    const admin = await seedUser(repo, { username: "downloadadmin", role: "admin" });
    const ownerCookie = await sessionCookieFor(repo, owner);
    const adminCookie = await sessionCookieFor(repo, admin);
    const pool = new ConversionPool({ size: 1, recycleAfter: 10 });
    const srv = await startServer({ repo, pool });
    t.after(async () => {
        pool.close();
        await srv.close();
    });

    // OBJ asset: upload + approve.
    const zip = await makeValidModelZip();
    const uploadRes = await uploadMultipart(srv.base, "/api/account/assets/upload", {
        fields: { title: "Convert Me", visibility: "public" },
        files: [{ field: "file", filename: "model.zip", type: "application/zip", data: zip }],
        cookie: ownerCookie
    });
    assert.equal(uploadRes.status, 201);
    const objAsset = (await uploadRes.json()).asset;

    // Pending download is rejected for owner (not approved yet).
    const pendingDownload = await fetch(`${srv.base}/api/community/assets/${objAsset.publicId}/download/glb`, {
        headers: { cookie: ownerCookie }
    });
    assert.equal(pendingDownload.status, 409);

    const approveObj = await sendJson(
        srv.base, "POST", `/api/admin/review-queue/${objAsset.publicId}/approve`,
        {}, { cookie: adminCookie }
    );
    assert.equal(approveObj.status, 200);

    // ZIP download.
    const zipRes = await fetch(`${srv.base}/api/community/assets/${objAsset.publicId}/download/zip`);
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get("content-type"), "application/zip");
    const zipBytes = Buffer.from(await zipRes.arrayBuffer());
    const opened = await JSZip.loadAsync(zipBytes);
    assert.ok(opened.file("model.obj"));
    assert.ok(opened.file("model.mtl"));
    assert.ok(opened.file("textures/tex.png"));

    // On-demand GLB conversion via real conversion worker + cache.
    const glbRes = await fetch(`${srv.base}/api/community/assets/${objAsset.publicId}/download/glb`);
    assert.equal(glbRes.status, 200);
    assert.equal(glbRes.headers.get("content-type"), "model/gltf-binary");
    const glbBuf = Buffer.from(await glbRes.arrayBuffer());
    assert.ok(glbBuf.length > 12);
    assert.equal(glbBuf.readUInt32LE(0), 0x46546c67);
    const cacheDir = srv.storage.downloadDir(objAsset.publicId);
    assert.equal(await fsp.stat(path.join(cacheDir, "converted-glb.glb")).then(() => true), true);
    const glbAgain = await fetch(`${srv.base}/api/community/assets/${objAsset.publicId}/download/glb`);
    assert.equal(glbAgain.status, 200);

    // glTF and FBX conversions also work.
    const gltfRes = await fetch(`${srv.base}/api/community/assets/${objAsset.publicId}/download/gltf`);
    assert.equal(gltfRes.status, 200);
    assert.equal(gltfRes.headers.get("content-type"), "model/gltf+json");
    const fbxRes = await fetch(`${srv.base}/api/community/assets/${objAsset.publicId}/download/fbx`);
    assert.equal(fbxRes.status, 200);
    assert.equal(fbxRes.headers.get("content-type"), "application/octet-stream");

    // Invalid format.
    const badFmt = await fetch(`${srv.base}/api/community/assets/${objAsset.publicId}/download/exe`);
    assert.equal(badFmt.status, 400);

    // GLB asset: upload + approve; GLB direct download, others 501.
    const glbUpload = await uploadMultipart(srv.base, "/api/account/assets/upload", {
        fields: { title: "Direct GLB", visibility: "public" },
        files: [{ field: "file", filename: "model.glb", type: "model/gltf-binary", data: makeGlb() }],
        cookie: ownerCookie
    });
    assert.equal(glbUpload.status, 201);
    const glbAsset = (await glbUpload.json()).asset;
    const approveGlb = await sendJson(
        srv.base, "POST", `/api/admin/review-queue/${glbAsset.publicId}/approve`,
        {}, { cookie: adminCookie }
    );
    assert.equal(approveGlb.status, 200);
    const directGlb = await fetch(`${srv.base}/api/community/assets/${glbAsset.publicId}/download/glb`);
    assert.equal(directGlb.status, 200);
    assert.equal(directGlb.headers.get("content-type"), "model/gltf-binary");
    const unsupported = await fetch(`${srv.base}/api/community/assets/${glbAsset.publicId}/download/fbx`);
    assert.equal(unsupported.status, 501);
    assert.equal((await unsupported.json()).code, "download_conversion_unsupported");

    // Preset asset download is 400.
    const presetRes = await sendJson(srv.base, "POST", "/api/account/assets", {
        title: "Preset Asset",
        robloxUserId: "123",
        tags: [],
        preset: { format: "glb", subdivision: "0", rigVersion: "classic", bendAll: false, autoRig: false },
        visibility: "public"
    }, { cookie: ownerCookie });
    assert.equal(presetRes.status, 201);
    const preset = (await presetRes.json()).asset;
    const presetDownload = await fetch(`${srv.base}/api/community/assets/${preset.publicId}/download/glb`);
    assert.equal(presetDownload.status, 400);

    // Deleting an uploaded asset removes storage folders and cache.
    const delRes = await sendJson(
        srv.base, "DELETE", `/api/account/assets/${objAsset.publicId}`, undefined, { cookie: ownerCookie }
    );
    assert.equal(delRes.status, 200);
    assert.equal(await fsp.stat(srv.storage.modelDir("approved", objAsset.publicId)).then(() => true).catch(() => false), false);
    assert.equal(await fsp.stat(cacheDir).then(() => true).catch(() => false), false);
});

test("pruneRejectedUploads deletes only expired rejected folders and clears storage keys", async (t) => {
    const repo = createMemoryRepository();
    const owner = await seedUser(repo, { username: "pruneuser" });
    const admin = await seedUser(repo, { username: "pruneadmin", role: "admin" });
    const ownerCookie = await sessionCookieFor(repo, owner);
    const adminCookie = await sessionCookieFor(repo, admin);
    const srv = await startServer({ repo });
    t.after(() => srv.close());
    const zip = await makeValidModelZip();

    const uploads = [];
    for (const title of ["Reject Old", "Reject Fresh", "Approve Keep"]) {
        const res = await uploadMultipart(srv.base, "/api/account/assets/upload", {
            fields: { title },
            files: [{ field: "file", filename: "model.zip", type: "application/zip", data: zip }],
            cookie: ownerCookie
        });
        assert.equal(res.status, 201);
        uploads.push((await res.json()).asset);
    }
    const [oldRejected, freshRejected, approved] = uploads;
    await sendJson(srv.base, "POST", `/api/admin/review-queue/${oldRejected.publicId}/reject`, { reason: "old" }, { cookie: adminCookie });
    await sendJson(srv.base, "POST", `/api/admin/review-queue/${freshRejected.publicId}/reject`, { reason: "fresh" }, { cookie: adminCookie });
    await sendJson(srv.base, "POST", `/api/admin/review-queue/${approved.publicId}/approve`, {}, { cookie: adminCookie });

    // Backdate the first rejected asset beyond the TTL.
    for (const asset of repo.assets.values()) {
        if (asset.publicId === oldRejected.publicId) {
            asset.reviewedAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        }
    }
    const result = await srv.mediaService.pruneRejectedUploads(new Date());
    assert.equal(result.pruned, 1);
    assert.deepEqual(result.publicIds, [oldRejected.publicId]);
    assert.equal(await fsp.stat(srv.storage.modelDir("pending", oldRejected.publicId)).then(() => true).catch(() => false), false);
    assert.equal(await fsp.stat(srv.storage.modelDir("pending", freshRejected.publicId)).then(() => true), true);
    assert.equal(await fsp.stat(srv.storage.modelDir("approved", approved.publicId)).then(() => true), true);
    const cleared = await repo.findPublishedAssetByPublicId(oldRejected.publicId, null);
    assert.equal(cleared.storageKey, null);
});

test("upload rate limiter fires independently without starving normal account calls", async (t) => {
    const repo = createMemoryRepository();
    const user = await seedUser(repo, { username: "rateuser" });
    const cookie = await sessionCookieFor(repo, user);
    const srv = await startServer({
        repo,
        storageConfig: { uploadRateLimitMax: 1, uploadRateLimitWindowMs: 600000 }
    });
    t.after(() => srv.close());
    const png = await makePng();
    const first = await uploadMultipart(srv.base, "/api/account/avatar", {
        files: [{ field: "avatar", filename: "a.png", type: "image/png", data: png }],
        cookie
    });
    assert.equal(first.status, 200);
    const second = await uploadMultipart(srv.base, "/api/account/avatar", {
        files: [{ field: "avatar", filename: "b.png", type: "image/png", data: await makePng(32, 32) }],
        cookie
    });
    assert.equal(second.status, 429);
    assert.equal((await second.json()).code, "upload_rate_limited");
    // Normal account endpoint still works.
    const normal = await fetch(`${srv.base}/api/account/assets`, { headers: { cookie } });
    assert.equal(normal.status, 200);
});

test("WORKER_ENV_ALLOWLIST excludes storage, upload, model, avatar, database, session, webauthn, and discord env vars", () => {
    const forbidden = [
        "STORAGE_DIR", "STORAGE_MAX_BYTES", "UPLOAD_RATE_LIMIT_MAX",
        "MODEL_UPLOAD_MAX_BYTES", "MODEL_MAX_TRIANGLES", "AVATAR_UPLOAD_MAX_BYTES",
        "DB_HOST", "DB_PASSWORD", "DB_NAME", "DB_USER", "DB_PORT", "DB_SSL",
        "SESSION_COOKIE_NAME", "SESSION_TTL_DAYS", "WEBAUTHN_RP_ID",
        "WEBAUTHN_ORIGIN", "DISCORD_CLIENT_SECRET", "DISCORD_CLIENT_ID",
        "ROBLOX_API_KEY", "USER_STORAGE_QUOTA_BYTES"
    ];
    for (const key of forbidden) {
        assert.equal(WORKER_ENV_ALLOWLIST.includes(key), false, `${key} must not be allowlisted`);
    }
    const env = Object.fromEntries(forbidden.map((key) => [key, "secret-value"]));
    env.NODE_ENV = "production";
    env.MAX_OBJ_BYTES = "123";
    const built = buildWorkerEnv(env, WORKER_ENV_ALLOWLIST);
    for (const key of forbidden) {
        assert.equal(built[key], undefined, `${key} must not be forwarded`);
    }
    assert.equal(built.NODE_ENV, "production");
    assert.equal(built.MAX_OBJ_BYTES, "123");
});

test("image validator directly enforces dimensions, SVG rejection, and resize caps", async () => {
    const png = await makePng(100, 80);
    const out = await validateImageBuffer(png, {
        filename: "a.png",
        maxBytes: 1024 * 1024,
        resizeMax: 32,
        maxDimension: 4096,
        maxPixels: 4096 * 4096
    });
    assert.equal(out.width, 32);
    assert.equal(out.height, 26);
    await assert.rejects(
        () => validateImageBuffer(Buffer.from("<svg></svg>"), { filename: "a.svg" }),
        (err) => err instanceof ValidationError && err.code === "image_svg_rejected"
    );
    const hugePng = await makePng(300, 300);
    await assert.rejects(
        () => validateImageBuffer(hugePng, { filename: "a.png", maxDimension: 100, maxPixels: 10000 }),
        (err) => err instanceof ValidationError && err.code === "image_dimensions"
    );
    const workerOut = await validateInWorker({
        kind: "image",
        inputPath: (await (async () => {
            const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "aae-img-"));
            const p = path.join(dir, "a.png");
            await fsp.writeFile(p, png);
            return p;
        })()),
        filename: "a.png",
        maxBytes: 1024 * 1024,
        resizeMax: 32,
        label: "avatar"
    });
    assert.equal(workerOut.format, "webp");
    assert.equal(Buffer.isBuffer(workerOut.buffer), true);
    assert.equal(workerOut.width, 32);
});

// Optional live MariaDB/MySQL integration (skipped unless TEST_DB_URL is set).
test(
    "live DB migration 005 + upload/review columns and beta.5 preset defaults",
    { skip: !process.env.TEST_DB_URL && "set TEST_DB_URL to run live DB tests" },
    async (t) => {
        const url = new URL(process.env.TEST_DB_URL);
        const { createPool } = require("../db/pool");
        const { runMigrations } = require("../db/migrate");
        const { createMysqlRepository } = require("../db/repository");
        const pool = createPool({
            configured: true,
            host: url.hostname,
            port: Number(url.port || 3306),
            database: url.pathname.replace(/^\//, ""),
            user: decodeURIComponent(url.username),
            password: decodeURIComponent(url.password),
            ssl: url.searchParams.get("ssl") === "true",
            poolSize: 2
        });
        let userId = null;
        t.after(async () => {
            try {
                if (userId) {
                    await pool.execute("DELETE FROM audit_logs WHERE actor_user_id = ?", [userId]);
                    await pool.execute("DELETE FROM users WHERE id = ?", [userId]);
                }
            } finally {
                await pool.end().catch(() => {});
            }
        });
        await runMigrations(pool);
        const repo = createMysqlRepository(pool);
        const suffix = Date.now().toString(36);
        const username = `liveupload_${suffix}`.slice(0, 24);
        const user = await repo.createUser({
            publicId: crypto.randomBytes(12).toString("base64url"),
            username,
            displayName: "Live Upload User",
            email: `${username}@example.test`,
            emailVerifiedAt: null,
            passwordHash: null,
            role: "user",
            status: "active",
            robloxUserId: null,
            bio: "",
            prefsJson: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            lastLoginAt: null
        });
        userId = user.id;
        const updatedAvatar = await repo.updateUserAvatarKey(
            user.id,
            `${user.publicId}/0123456789abcdef.webp`,
            new Date()
        );
        assert.equal(updatedAvatar.avatarKey, `${user.publicId}/0123456789abcdef.webp`);

        // Existing beta.5-style preset insert defaults to approved/roblox_preset.
        const preset = await repo.createPublishedAsset({
            publicId: crypto.randomBytes(12).toString("base64url"),
            userId: user.id,
            robloxUserId: "12345",
            robloxUsername: "live",
            title: "Beta5 Preset",
            description: "",
            tags: ["live"],
            preset: { format: "glb", subdivision: "0", rigVersion: "classic", bendAll: false, autoRig: false },
            thumbnailUrl: null,
            visibility: "public",
            moderationStatus: "active",
            moderationReason: null,
            likeCount: 0,
            createdAt: new Date(),
            updatedAt: new Date()
        });
        assert.equal(preset.sourceType, "roblox_preset");
        assert.equal(preset.reviewStatus, "approved");
        assert.equal(preset.moderationStatus, "active");

        // Uploaded model insert with null roblox_user_id and review queue methods.
        const uploaded = await repo.createPublishedAsset({
            publicId: crypto.randomBytes(12).toString("base64url"),
            userId: user.id,
            robloxUserId: null,
            robloxUsername: "",
            title: "Live Upload",
            description: "",
            tags: [],
            preset: null,
            sourceType: "uploaded_model",
            reviewStatus: "pending_review",
            category: "rig",
            license: "cc_by",
            sourceFormat: "obj",
            storageKey: "storagekey",
            thumbKey: null,
            fileSha256: "a".repeat(64),
            fileSizeBytes: 123,
            validation: { triangles: 1, vertices: 3, meshes: 1, textures: 0 },
            thumbnailUrl: null,
            visibility: "public",
            moderationStatus: "active",
            moderationReason: null,
            likeCount: 0,
            createdAt: new Date(),
            updatedAt: new Date()
        });
        assert.equal(uploaded.robloxUserId, null);
        assert.equal(uploaded.reviewStatus, "pending_review");
        assert.equal(uploaded.category, "rig");
        const queue = await repo.listReviewQueue({ status: "pending_review", limit: 50, offset: 0 });
        assert.ok(queue.assets.some((asset) => asset.publicId === uploaded.publicId));
        assert.ok(queue.pendingCount >= 1);
        const approved = await repo.approvePublishedAsset(uploaded.publicId, {
            reviewedByUserId: user.id,
            reviewedAt: new Date(),
            reviewNote: "live"
        }, new Date());
        assert.equal(approved.reviewStatus, "approved");
        assert.equal(approved.moderationStatus, "active");
        await repo.deletePublishedAssetForUser(uploaded.publicId, user.id);
        await repo.deletePublishedAssetForUser(preset.publicId, user.id);
    }
);
