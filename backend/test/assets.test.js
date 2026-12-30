"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { once } = require("events");
const crypto = require("crypto");

const {
    createAccountRouter,
    hashSessionToken
} = require("../auth");
const { createAdminRouter } = require("../admin");
const {
    createCommunityAssetsRouter,
    createUserAssetsHandler,
    validateTags,
    validatePreset,
    validateThumbnailUrl,
    validateRobloxUserId
} = require("../assets");

const ALLOWED_ORIGIN = "https://rblx.harrycore.web.id";

function clone(value) {
    if (value === undefined || value === null) {
        return value;
    }
    if (value instanceof Date) {
        return new Date(value.getTime());
    }
    if (Array.isArray(value)) {
        return value.map(clone);
    }
    if (typeof value === "object") {
        const out = {};
        for (const [key, entry] of Object.entries(value)) {
            out[key] = clone(entry);
        }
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
            if (predicate(user)) {
                return clone(user);
            }
        }
        return null;
    };

    const assetAuthor = (asset) => {
        const user = users.get(asset.userId);
        return user
            ? {
                publicId: user.publicId,
                username: user.username,
                displayName: user.displayName
            }
            : null;
    };

    const assetOut = (asset, viewerUserId = null) => {
        const likedSet = likes.get(asset.id) || new Set();
        return {
            ...clone(asset),
            robloxUserId: asset.robloxUserId === null || asset.robloxUserId === undefined
                ? null
                : String(asset.robloxUserId),
            tags: Array.isArray(asset.tags) ? [...asset.tags] : [],
            preset: asset.preset && typeof asset.preset === "object"
                ? clone(asset.preset)
                : null,
            sourceType: asset.sourceType || "roblox_preset",
            reviewStatus: asset.reviewStatus || "approved",
            category: asset.category || "avatar",
            license: asset.license || "personal_use",
            sourceFormat: asset.sourceFormat || "roblox",
            fileSizeBytes: Number(asset.fileSizeBytes) || 0,
            validation: asset.validation ?? null,
            reviewedByUserId: asset.reviewedByUserId ?? null,
            reviewedAt: asset.reviewedAt ?? null,
            reviewNote: asset.reviewNote ?? null,
            likedByMe: viewerUserId !== null && viewerUserId !== undefined
                ? likedSet.has(viewerUserId)
                : false,
            author: assetAuthor(asset)
        };
    };

    const sortAssets = (list, sort = "newest") => list.slice().sort((a, b) => {
        if (sort === "popular" && b.likeCount !== a.likeCount) {
            return b.likeCount - a.likeCount;
        }
        const timeDiff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        if (timeDiff !== 0) return timeDiff;
        return b.id - a.id;
    });

    const matchesQuery = (asset, q) => {
        if (!q) return true;
        const author = assetAuthor(asset);
        const haystack = [
            asset.title,
            asset.description,
            asset.robloxUsername,
            asset.publicId,
            Array.isArray(asset.tags) ? asset.tags.join(" ") : "",
            author ? author.username : ""
        ].filter(Boolean).join(" ").toLowerCase();
        return haystack.includes(String(q).toLowerCase());
    };

    const repo = {
        users,
        sessions,
        assets,
        likes,
        auditLogs,

        async findUserByUsername(username) {
            return findUser((user) => user.username === username);
        },
        async findUserByEmail(email) {
            return findUser((user) => user.email === email);
        },
        async findUserById(id) {
            return users.has(id) ? clone(users.get(id)) : null;
        },
        async findUserByPublicId(publicId) {
            return findUser((user) => user.publicId === publicId);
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
            const record = { ...clone(user), id: nextUserId++ };
            users.set(record.id, record);
            return clone(record);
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
                likeCount: Number(asset.likeCount) || 0
            };
            assets.set(record.id, record);
            likes.set(record.id, new Set());
            return assetOut(record, null);
        },
        async findPublishedAssetById(id) {
            return assets.has(id) ? assetOut(assets.get(id), null) : null;
        },
        async findPublishedAssetByPublicId(publicId, viewerUserId = null) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId) {
                    return assetOut(asset, viewerUserId);
                }
            }
            return null;
        },
        async findPublicPublishedAssetByPublicId(publicId, viewerUserId = null) {
            for (const asset of assets.values()) {
                const author = users.get(asset.userId);
                if (
                    asset.publicId === publicId &&
                    author && author.status === "active" &&
                    asset.visibility === "public" &&
                    asset.moderationStatus === "active" &&
                    (asset.reviewStatus || "approved") === "approved"
                ) {
                    return assetOut(asset, viewerUserId);
                }
            }
            return null;
        },
        async findPublishedAssetByPublicIdForUser(publicId, userId) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId && asset.userId === userId) {
                    return assetOut(asset, userId);
                }
            }
            return null;
        },
        async listPublishedAssets({ q = "", tag = "", rig = "", sort = "newest", limit = 12, offset = 0, viewerUserId = null } = {}) {
            const matched = [...assets.values()].filter((asset) => {
                const author = users.get(asset.userId);
                if (!author || author.status !== "active") return false;
                if (asset.visibility !== "public" || asset.moderationStatus !== "active" || (asset.reviewStatus || "approved") !== "approved") return false;
                if (!matchesQuery(asset, q)) return false;
                if (tag && !(Array.isArray(asset.tags) && asset.tags.includes(tag))) return false;
                if (rig && !(asset.preset && asset.preset.rigVersion === rig)) return false;
                return true;
            });
            const ordered = sortAssets(matched, sort);
            return {
                assets: ordered.slice(offset, offset + limit).map((asset) => assetOut(asset, viewerUserId)),
                total: ordered.length
            };
        },
        async listPublishedAssetsByUsername(username, viewerUserId = null) {
            const user = findUser((entry) => entry.username === username && entry.status === "active");
            if (!user) return [];
            return sortAssets([...assets.values()].filter((asset) => {
                return asset.userId === user.id
                    && asset.visibility === "public"
                    && asset.moderationStatus === "active"
                    && (asset.reviewStatus || "approved") === "approved";
            })).map((asset) => assetOut(asset, viewerUserId));
        },
        async listPublishedAssetsByUserId(userId) {
            return sortAssets([...assets.values()].filter((asset) => asset.userId === userId))
                .map((asset) => assetOut(asset, userId));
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
                return assetOut(asset, userId);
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
                if (status && asset.moderationStatus !== status) return false;
                return matchesQuery(asset, q);
            });
            const ordered = sortAssets(matched);
            return {
                assets: ordered.slice(offset, offset + limit).map((asset) => assetOut(asset, null)),
                total: ordered.length
            };
        },
        async moderatePublishedAsset(publicId, changes, when) {
            for (const asset of assets.values()) {
                if (asset.publicId !== publicId) continue;
                asset.moderationStatus = changes.moderationStatus;
                asset.moderationReason = changes.moderationReason ?? null;
                asset.updatedAt = when || new Date();
                return assetOut(asset, null);
            }
            return null;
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

function assetPayload(overrides = {}) {
    return {
        title: "Blue R15 Avatar",
        description: "A nice avatar preset",
        robloxUserId: "4437958744",
        robloxUsername: "0xHarry",
        tags: ["r15", "blue"],
        preset: {
            format: "glb",
            subdivision: "2",
            rigVersion: "standard",
            bendAll: true,
            autoRig: false
        },
        thumbnailUrl: "https://tr.rbxcdn.com/180x180/headshot.png",
        visibility: "public",
        ...overrides
    };
}

async function startIntegratedServer(options = {}) {
    const repo = options.repo || createMemoryRepository();
    const config = options.config || makeAuthConfig();
    const corsOrigins = options.corsOrigins || [ALLOWED_ORIGIN];
    const app = express();
    app.use(express.json());
    const routerOptions = {
        repository: repo,
        config,
        corsOrigins,
        production: true,
        getClientIp: () => "203.0.113.42",
        clientIdentityMode: "none",
        accountRateLimitMax: 1000,
        accountRateLimitWindowMs: 60000,
        now: options.now,
        log: () => {}
    };
    app.use("/api/account", createAccountRouter(routerOptions));
    app.use("/api/admin", createAdminRouter({
        ...routerOptions,
        runtime: {}
    }));
    app.use("/api/community", createCommunityAssetsRouter(routerOptions));
    app.get("/api/users/:username/assets", createUserAssetsHandler(routerOptions));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    return {
        base: `http://127.0.0.1:${port}`,
        repo,
        close: () => new Promise((resolve) => server.close(resolve))
    };
}

async function sendJson(base, method, pathName, body, { cookie, origin = ALLOWED_ORIGIN, headers = {} } = {}) {
    const requestHeaders = body === undefined
        ? { ...headers }
        : { "content-type": "application/json", ...headers };
    if (cookie) requestHeaders.cookie = cookie;
    if (origin !== undefined) requestHeaders.origin = origin;
    return fetch(`${base}${pathName}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
}

test("asset validators enforce tags, preset allowlist, thumbnail URL, and Roblox ID rules", () => {
    assert.deepEqual(validateTags([" R15 ", "blue", "r15"]).value, ["r15", "blue"]);
    assert.equal(validateTags(["a", "b", "c", "d", "e", "f"]).ok, false);
    assert.equal(validateTags(["bad tag"]).ok, false);
    assert.equal(validateTags(["UPPER"]).value[0], "upper");
    assert.equal(validateTags("r15").ok, false);
    assert.equal(validateTags(["a".repeat(21)]).ok, false);

    assert.deepEqual(validatePreset({
        format: "glb",
        subdivision: 2,
        rigVersion: "standard",
        bendAll: true,
        autoRig: "false"
    }).value, {
        format: "glb",
        subdivision: "2",
        rigVersion: "standard",
        bendAll: true,
        autoRig: false
    });
    assert.equal(validatePreset({ format: "glb", extra: true }).ok, false);
    assert.equal(validatePreset({ format: "exe" }).ok, false);
    assert.equal(validatePreset({ subdivision: "9" }).ok, false);
    assert.equal(validatePreset({ rigVersion: "legacy" }).ok, false);
    assert.equal(validatePreset({ bendAll: "yes" }).ok, false);
    assert.equal(validatePreset([]).ok, false);

    assert.equal(validateThumbnailUrl("https://tr.rbxcdn.com/a.png").ok, true);
    assert.equal(validateThumbnailUrl("").value, null);
    assert.equal(validateThumbnailUrl(null).value, null);
    for (const bad of [
        "javascript:alert(1)",
        "http://tr.rbxcdn.com/a.png",
        "https://evil.example.com/a.png",
        "https://evilrbxcdn.com/a.png",
        "https://rbxcdn.com.evil.test/a.png",
        "https://user:pass@tr.rbxcdn.com/a.png"
    ]) {
        assert.equal(validateThumbnailUrl(bad).ok, false, `expected rejection for ${bad}`);
    }

    assert.equal(validateRobloxUserId("4437958744").value, "4437958744");
    assert.equal(validateRobloxUserId(123).value, "123");
    assert.equal(validateRobloxUserId("0").ok, false);
    assert.equal(validateRobloxUserId("-1").ok, false);
    assert.equal(validateRobloxUserId("abc").ok, false);
    assert.equal(validateRobloxUserId("18446744073709551616").ok, false);
});

test("guest reads succeed and exclude hidden/unlisted assets from community and user listings", async (t) => {
    const repo = createMemoryRepository();
    const owner = await seedUser(repo, { username: "demo", displayName: "Demo User" });
    const other = await seedUser(repo, { username: "other", displayName: "Other" });
    const ownerCookie = await sessionCookieFor(repo, owner);
    const admin = await seedUser(repo, { username: "admin", role: "admin" });
    const adminCookie = await sessionCookieFor(repo, admin);
    const srv = await startIntegratedServer({ repo });
    t.after(() => srv.close());

    const created = [];
    for (const [title, visibility] of [
        ["Public Asset", "public"],
        ["Unlisted Asset", "unlisted"],
        ["Hidden Asset", "public"]
    ]) {
        const res = await sendJson(srv.base, "POST", "/api/account/assets", assetPayload({ title, visibility }), { cookie: ownerCookie });
        assert.equal(res.status, 201);
        created.push((await res.json()).asset);
    }
    const hidden = created[2];
    const hideRes = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/assets/${hidden.publicId}`,
        { moderationStatus: "hidden", moderationReason: "Needs review" },
        { cookie: adminCookie }
    );
    assert.equal(hideRes.status, 200);

    const community = await fetch(`${srv.base}/api/community/assets`);
    assert.equal(community.status, 200);
    const communityBody = await community.json();
    assert.equal(communityBody.success, true);
    assert.equal(communityBody.total, 1);
    assert.equal(communityBody.assets.length, 1);
    assert.equal(communityBody.assets[0].title, "Public Asset");
    assert.equal(communityBody.assets[0].author.username, "demo");
    assert.equal(communityBody.assets[0].author.email, undefined);
    assert.equal(communityBody.assets[0].id, undefined);
    assert.equal(communityBody.assets[0].userId, undefined);
    assert.equal(communityBody.assets[0].likedByMe, false);
    assert.deepEqual(communityBody.assets[0].tags, ["r15", "blue"]);
    assert.equal(communityBody.assets[0].preset.rigVersion, "standard");

    const userAssets = await fetch(`${srv.base}/api/users/demo/assets`);
    assert.equal(userAssets.status, 200);
    const userBody = await userAssets.json();
    assert.deepEqual(userBody.assets.map((asset) => asset.title), ["Public Asset"]);

    const publicSingle = await fetch(`${srv.base}/api/community/assets/${created[0].publicId}`);
    assert.equal(publicSingle.status, 200);
    const unlistedSingle = await fetch(`${srv.base}/api/community/assets/${created[1].publicId}`);
    assert.equal(unlistedSingle.status, 404);
    const unlistedOwner = await fetch(`${srv.base}/api/community/assets/${created[1].publicId}`, {
        headers: { cookie: ownerCookie }
    });
    assert.equal(unlistedOwner.status, 200);
    const hiddenGuest = await fetch(`${srv.base}/api/community/assets/${hidden.publicId}`);
    assert.equal(hiddenGuest.status, 404);
    const hiddenOwner = await fetch(`${srv.base}/api/community/assets/${hidden.publicId}`, {
        headers: { cookie: ownerCookie }
    });
    assert.equal(hiddenOwner.status, 200);
    const hiddenOwnerBody = await hiddenOwner.json();
    assert.equal(hiddenOwnerBody.asset.moderationStatus, "hidden");
    assert.equal(hiddenOwnerBody.asset.moderationReason, "Needs review");
    const hiddenAdmin = await fetch(`${srv.base}/api/community/assets/${hidden.publicId}`, {
        headers: { cookie: adminCookie }
    });
    assert.equal(hiddenAdmin.status, 200);

    const missingUser = await fetch(`${srv.base}/api/users/missing/assets`);
    assert.equal(missingUser.status, 404);
    const ownerList = await fetch(`${srv.base}/api/account/assets`, {
        headers: { cookie: ownerCookie }
    });
    assert.equal(ownerList.status, 200);
    const ownerListBody = await ownerList.json();
    assert.equal(ownerListBody.assets.length, 3);
    assert.ok(ownerListBody.assets.some((asset) => asset.publicId === hidden.publicId && asset.moderationStatus === "hidden" && asset.moderationReason === "Needs review"));
    assert.ok(other);
});

test("community filters search, tag, rig, and sort with pagination", async (t) => {
    const repo = createMemoryRepository();
    const owner = await seedUser(repo, { username: "demo" });
    const viewer = await seedUser(repo, { username: "viewer" });
    const ownerCookie = await sessionCookieFor(repo, owner);
    const viewerCookie = await sessionCookieFor(repo, viewer);
    const srv = await startIntegratedServer({ repo });
    t.after(() => srv.close());

    const specs = [
        { title: "Classic Red", tags: ["red"], preset: { format: "glb", rigVersion: "classic" }, likes: 1 },
        { title: "Standard Blue", tags: ["blue"], preset: { format: "fbx", rigVersion: "standard" }, likes: 3 },
        { title: "Classic Blue", tags: ["blue", "red"], preset: { format: "obj", rigVersion: "classic" }, likes: 2 }
    ];
    const ids = [];
    for (const spec of specs) {
        const res = await sendJson(srv.base, "POST", "/api/account/assets", assetPayload({
            title: spec.title,
            description: `${spec.title} description`,
            tags: spec.tags,
            preset: spec.preset
        }), { cookie: ownerCookie });
        assert.equal(res.status, 201);
        const body = await res.json();
        ids.push(body.asset.publicId);
    }
    // Give the second asset likes from viewer + owner so popular order differs.
    for (const cookie of [viewerCookie, ownerCookie]) {
        const likeRes = await sendJson(srv.base, "POST", `/api/community/assets/${ids[1]}/like`, {}, { cookie });
        assert.equal(likeRes.status, 200);
    }

    const byTag = await (await fetch(`${srv.base}/api/community/assets?tag=blue`)).json();
    assert.deepEqual(byTag.assets.map((asset) => asset.title).sort(), ["Classic Blue", "Standard Blue"]);
    const byRig = await (await fetch(`${srv.base}/api/community/assets?rig=standard`)).json();
    assert.deepEqual(byRig.assets.map((asset) => asset.title), ["Standard Blue"]);
    const bySearch = await (await fetch(`${srv.base}/api/community/assets?q=red`)).json();
    assert.deepEqual(bySearch.assets.map((asset) => asset.title).sort(), ["Classic Blue", "Classic Red"]);
    const popular = await (await fetch(`${srv.base}/api/community/assets?sort=popular`)).json();
    assert.equal(popular.assets[0].title, "Standard Blue");
    assert.equal(popular.assets[0].likeCount, 2);
    const paged = await (await fetch(`${srv.base}/api/community/assets?limit=1&page=2`)).json();
    assert.equal(paged.assets.length, 1);
    assert.equal(paged.page, 2);
    assert.equal(paged.limit, 1);
    assert.equal(paged.total, 3);

    const liked = await (await fetch(`${srv.base}/api/community/assets?sort=popular`, {
        headers: { cookie: viewerCookie }
    })).json();
    assert.equal(liked.assets[0].likedByMe, true);
    assert.equal(liked.assets[1].likedByMe, false);

    const badSort = await fetch(`${srv.base}/api/community/assets?sort=oldest`);
    assert.equal(badSort.status, 400);
    const badTag = await fetch(`${srv.base}/api/community/assets?tag=BAD TAG`);
    assert.equal(badTag.status, 400);
    const badRig = await fetch(`${srv.base}/api/community/assets?rig=r6`);
    assert.equal(badRig.status, 400);
});

test("owner CRUD, validation, cross-user 404, hidden preservation, cap, and audit logs", async (t) => {
    const repo = createMemoryRepository();
    const owner = await seedUser(repo, { username: "owner" });
    const other = await seedUser(repo, { username: "other" });
    const admin = await seedUser(repo, { username: "admin", role: "admin" });
    const ownerCookie = await sessionCookieFor(repo, owner);
    const otherCookie = await sessionCookieFor(repo, other);
    const adminCookie = await sessionCookieFor(repo, admin);
    const srv = await startIntegratedServer({ repo });
    t.after(() => srv.close());

    // Invalid create payloads.
    const invalidCases = [
        [{ title: "" }, "asset_invalid_title"],
        [{ title: "x".repeat(65) }, "asset_invalid_title"],
        [{ description: "x".repeat(281) }, "asset_invalid_description"],
        [{ robloxUserId: "abc" }, "asset_invalid_roblox_user_id"],
        [{ robloxUserId: "0" }, "asset_invalid_roblox_user_id"],
        [{ robloxUsername: "x".repeat(33) }, "asset_invalid_roblox_username"],
        [{ tags: ["a", "b", "c", "d", "e", "f"] }, "asset_invalid_tags"],
        [{ tags: ["bad tag"] }, "asset_invalid_tags"],
        [{ preset: { unknown: true } }, "asset_invalid_preset"],
        [{ preset: { format: "exe" } }, "asset_invalid_preset"],
        [{ preset: { subdivision: "9" } }, "asset_invalid_preset"],
        [{ preset: { rigVersion: "legacy" } }, "asset_invalid_preset"],
        [{ preset: { bendAll: "maybe" } }, "asset_invalid_preset"],
        [{ thumbnailUrl: "javascript:alert(1)" }, "asset_invalid_thumbnail"],
        [{ thumbnailUrl: "http://tr.rbxcdn.com/a.png" }, "asset_invalid_thumbnail"],
        [{ thumbnailUrl: "https://evil.example.com/a.png" }, "asset_invalid_thumbnail"],
        [{ visibility: "private" }, "asset_invalid_visibility"]
    ];
    for (const [override, expectedCode] of invalidCases) {
        const res = await sendJson(
            srv.base,
            "POST",
            "/api/account/assets",
            assetPayload(override),
            { cookie: ownerCookie }
        );
        assert.equal(res.status, 400, JSON.stringify(override));
        const body = await res.json();
        assert.equal(body.success, false);
        assert.equal(body.code, expectedCode);
    }

    const createRes = await sendJson(srv.base, "POST", "/api/account/assets", assetPayload({
        title: "  My Avatar  ",
        description: "  Description  ",
        tags: [" R15 ", "Blue", "r15"],
        visibility: "unlisted"
    }), { cookie: ownerCookie });
    assert.equal(createRes.status, 201);
    const createdBody = await createRes.json();
    const asset = createdBody.asset;
    assert.equal(createdBody.success, true);
    assert.equal(asset.title, "My Avatar");
    assert.equal(asset.description, "Description");
    assert.deepEqual(asset.tags, ["r15", "blue"]);
    assert.equal(asset.visibility, "unlisted");
    assert.equal(asset.moderationStatus, "active");
    assert.equal(asset.moderationReason, null);
    assert.equal(asset.likeCount, 0);
    assert.equal(asset.robloxUserId, "4437958744");
    assert.equal(asset.author.username, "owner");
    assert.equal(asset.author.email, undefined);
    assert.equal(asset.id, undefined);
    assert.equal(asset.userId, undefined);

    let audits = await repo.findAuditLogsByActor(owner.id);
    assert.equal(audits[0].action, "asset_published");
    assert.equal(audits[0].targetId, asset.publicId);

    // Owner list includes moderation fields.
    const ownerList = await (await fetch(`${srv.base}/api/account/assets`, {
        headers: { cookie: ownerCookie }
    })).json();
    assert.equal(ownerList.assets.length, 1);
    assert.equal(ownerList.assets[0].publicId, asset.publicId);

    // Cross-user PATCH/DELETE returns 404.
    const crossPatch = await sendJson(
        srv.base,
        "PATCH",
        `/api/account/assets/${asset.publicId}`,
        { title: "Hijacked" },
        { cookie: otherCookie }
    );
    assert.equal(crossPatch.status, 404);
    const crossDelete = await sendJson(
        srv.base,
        "DELETE",
        `/api/account/assets/${asset.publicId}`,
        undefined,
        { cookie: otherCookie }
    );
    assert.equal(crossDelete.status, 404);

    // Owner PATCH updates allowed fields.
    const patchRes = await sendJson(
        srv.base,
        "PATCH",
        `/api/account/assets/${asset.publicId}`,
        {
            title: "Updated Title",
            description: "Updated description",
            tags: ["Updated"],
            preset: { format: "fbx", subdivision: "3", rigVersion: "classic", bendAll: false, autoRig: true },
            visibility: "public",
            thumbnailUrl: null
        },
        { cookie: ownerCookie }
    );
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()).asset;
    assert.equal(patched.title, "Updated Title");
    assert.equal(patched.description, "Updated description");
    assert.deepEqual(patched.tags, ["updated"]);
    assert.equal(patched.preset.format, "fbx");
    assert.equal(patched.preset.subdivision, "3");
    assert.equal(patched.preset.bendAll, false);
    assert.equal(patched.preset.autoRig, true);
    assert.equal(patched.visibility, "public");
    assert.equal(patched.thumbnailUrl, null);
    audits = await repo.findAuditLogsByActor(owner.id);
    assert.equal(audits[0].action, "asset_updated");
    assert.ok(audits[0].metadata.fields.includes("title"));

    const noChanges = await sendJson(
        srv.base,
        "PATCH",
        `/api/account/assets/${asset.publicId}`,
        { moderationStatus: "active" },
        { cookie: ownerCookie }
    );
    assert.equal(noChanges.status, 400);
    assert.equal((await noChanges.json()).code, "asset_no_changes");

    // Admin hides; owner cannot clear moderation_status or reason.
    const hideRes = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/assets/${asset.publicId}`,
        { moderationStatus: "hidden", moderationReason: "Policy violation" },
        { cookie: adminCookie }
    );
    assert.equal(hideRes.status, 200);
    const ownerTriedUnhide = await sendJson(
        srv.base,
        "PATCH",
        `/api/account/assets/${asset.publicId}`,
        { title: "Still Hidden", moderationStatus: "active", moderationReason: null },
        { cookie: ownerCookie }
    );
    assert.equal(ownerTriedUnhide.status, 200);
    const stillHidden = (await ownerTriedUnhide.json()).asset;
    assert.equal(stillHidden.title, "Still Hidden");
    assert.equal(stillHidden.moderationStatus, "hidden");
    assert.equal(stillHidden.moderationReason, "Policy violation");

    // Delete + audit.
    const deleteRes = await sendJson(
        srv.base,
        "DELETE",
        `/api/account/assets/${asset.publicId}`,
        undefined,
        { cookie: ownerCookie }
    );
    assert.equal(deleteRes.status, 200);
    audits = await repo.findAuditLogsByActor(owner.id);
    assert.equal(audits[0].action, "asset_deleted");
    const afterDelete = await fetch(`${srv.base}/api/community/assets/${asset.publicId}`);
    assert.equal(afterDelete.status, 404);

    // Per-user cap of 50.
    const capUser = await seedUser(repo, { username: "capuser" });
    const capCookie = await sessionCookieFor(repo, capUser);
    for (let i = 0; i < 50; i += 1) {
        const res = await sendJson(srv.base, "POST", "/api/account/assets", assetPayload({
            title: `Asset ${i}`
        }), { cookie: capCookie });
        assert.equal(res.status, 201);
    }
    const overCap = await sendJson(srv.base, "POST", "/api/account/assets", assetPayload({
        title: "Asset 51"
    }), { cookie: capCookie });
    assert.equal(overCap.status, 409);
    const overCapBody = await overCap.json();
    assert.equal(overCapBody.code, "asset_limit");
});

test("like toggle updates like_count accurately, rejects double-count, and blocks hidden/missing assets", async (t) => {
    const repo = createMemoryRepository();
    const owner = await seedUser(repo, { username: "owner" });
    const userA = await seedUser(repo, { username: "usera" });
    const userB = await seedUser(repo, { username: "userb" });
    const admin = await seedUser(repo, { username: "admin", role: "admin" });
    const ownerCookie = await sessionCookieFor(repo, owner);
    const aCookie = await sessionCookieFor(repo, userA);
    const bCookie = await sessionCookieFor(repo, userB);
    const adminCookie = await sessionCookieFor(repo, admin);
    const srv = await startIntegratedServer({ repo });
    t.after(() => srv.close());

    const createRes = await sendJson(srv.base, "POST", "/api/account/assets", assetPayload(), { cookie: ownerCookie });
    const asset = (await createRes.json()).asset;

    const guestLike = await sendJson(srv.base, "POST", `/api/community/assets/${asset.publicId}/like`, {}, { cookie: undefined, origin: undefined });
    assert.equal(guestLike.status, 401);
    const csrfLike = await sendJson(srv.base, "POST", `/api/community/assets/${asset.publicId}/like`, {}, {
        cookie: aCookie,
        origin: "https://evil.example"
    });
    assert.equal(csrfLike.status, 403);

    const first = await sendJson(srv.base, "POST", `/api/community/assets/${asset.publicId}/like`, {}, { cookie: aCookie });
    assert.equal(first.status, 200);
    assert.deepEqual({ liked: (await first.json()).liked }, { liked: true });
    let detail = await (await fetch(`${srv.base}/api/community/assets/${asset.publicId}`, {
        headers: { cookie: aCookie }
    })).json();
    assert.equal(detail.asset.likeCount, 1);
    assert.equal(detail.asset.likedByMe, true);

    const second = await sendJson(srv.base, "POST", `/api/community/assets/${asset.publicId}/like`, {}, { cookie: aCookie });
    const secondBody = await second.json();
    assert.equal(secondBody.liked, false);
    assert.equal(secondBody.likeCount, 0);
    detail = await (await fetch(`${srv.base}/api/community/assets/${asset.publicId}`, {
        headers: { cookie: aCookie }
    })).json();
    assert.equal(detail.asset.likeCount, 0);
    assert.equal(detail.asset.likedByMe, false);

    const bLike = await (await sendJson(srv.base, "POST", `/api/community/assets/${asset.publicId}/like`, {}, { cookie: bCookie })).json();
    assert.equal(bLike.liked, true);
    assert.equal(bLike.likeCount, 1);
    const aLike = await (await sendJson(srv.base, "POST", `/api/community/assets/${asset.publicId}/like`, {}, { cookie: aCookie })).json();
    assert.equal(aLike.liked, true);
    assert.equal(aLike.likeCount, 2);

    const stored = [...repo.assets.values()][0];
    assert.equal(stored.likeCount, 2);
    const missing = await sendJson(srv.base, "POST", "/api/community/assets/does-not-exist/like", {}, { cookie: aCookie });
    assert.equal(missing.status, 404);

    const hide = await sendJson(srv.base, "PATCH", `/api/admin/assets/${asset.publicId}`, {
        moderationStatus: "hidden",
        moderationReason: "Hidden"
    }, { cookie: adminCookie });
    assert.equal(hide.status, 200);
    const hiddenLike = await sendJson(srv.base, "POST", `/api/community/assets/${asset.publicId}/like`, {}, { cookie: aCookie });
    assert.equal(hiddenLike.status, 404);

    // API keys cannot access owner/admin asset endpoints.
    const apiKeyHeaders = { authorization: "Bearer aae_live_not_a_real_key" };
    const ownerWithKey = await fetch(`${srv.base}/api/account/assets`, { headers: apiKeyHeaders });
    assert.equal(ownerWithKey.status, 401);
    const adminWithKey = await fetch(`${srv.base}/api/admin/assets`, { headers: apiKeyHeaders });
    assert.equal(adminWithKey.status, 401);
});

test("admin moderation lists, hides, restores assets, writes audit logs, and forbids normal users", async (t) => {
    const repo = createMemoryRepository();
    const owner = await seedUser(repo, { username: "owner", displayName: "Owner User" });
    const admin = await seedUser(repo, { username: "admin", role: "admin" });
    const normal = await seedUser(repo, { username: "normal" });
    const ownerCookie = await sessionCookieFor(repo, owner);
    const adminCookie = await sessionCookieFor(repo, admin);
    const normalCookie = await sessionCookieFor(repo, normal);
    const srv = await startIntegratedServer({ repo });
    t.after(() => srv.close());

    const createRes = await sendJson(srv.base, "POST", "/api/account/assets", assetPayload({
        title: "Moderate Me"
    }), { cookie: ownerCookie });
    const asset = (await createRes.json()).asset;
    await sendJson(srv.base, "POST", `/api/community/assets/${asset.publicId}/like`, {}, { cookie: normalCookie });

    const normalList = await fetch(`${srv.base}/api/admin/assets`, {
        headers: { cookie: normalCookie }
    });
    assert.equal(normalList.status, 403);
    const normalPatch = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/assets/${asset.publicId}`,
        { moderationStatus: "hidden" },
        { cookie: normalCookie }
    );
    assert.equal(normalPatch.status, 403);

    const adminList = await fetch(`${srv.base}/api/admin/assets`, {
        headers: { cookie: adminCookie }
    });
    assert.equal(adminList.status, 200);
    const adminListBody = await adminList.json();
    assert.equal(adminListBody.total, 1);
    assert.equal(adminListBody.assets[0].title, "Moderate Me");
    assert.equal(adminListBody.assets[0].author.username, "owner");
    assert.equal(adminListBody.assets[0].visibility, "public");
    assert.equal(adminListBody.assets[0].moderationStatus, "active");
    assert.equal(adminListBody.assets[0].likeCount, 1);

    const hide = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/assets/${asset.publicId}`,
        { moderationStatus: "hidden", moderationReason: "Spam / low effort" },
        { cookie: adminCookie }
    );
    assert.equal(hide.status, 200);
    const hiddenAsset = (await hide.json()).asset;
    assert.equal(hiddenAsset.moderationStatus, "hidden");
    assert.equal(hiddenAsset.moderationReason, "Spam / low effort");

    let audits = await repo.findAuditLogsByActor(admin.id);
    assert.equal(audits[0].action, "admin_asset_moderated");
    assert.equal(audits[0].targetId, asset.publicId);
    assert.equal(audits[0].metadata.moderationStatus, "hidden");
    assert.equal(audits[0].metadata.moderationReason, "Spam / low effort");
    assert.equal(audits[0].metadata.ownerUsername, "owner");

    const community = await (await fetch(`${srv.base}/api/community/assets`)).json();
    assert.equal(community.total, 0);

    const hiddenFilter = await (await fetch(`${srv.base}/api/admin/assets?status=hidden`, {
        headers: { cookie: adminCookie }
    })).json();
    assert.equal(hiddenFilter.assets.length, 1);
    const activeFilter = await (await fetch(`${srv.base}/api/admin/assets?status=active`, {
        headers: { cookie: adminCookie }
    })).json();
    assert.equal(activeFilter.assets.length, 0);
    const searchFilter = await (await fetch(`${srv.base}/api/admin/assets?q=moderate`, {
        headers: { cookie: adminCookie }
    })).json();
    assert.equal(searchFilter.assets.length, 1);

    const restore = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/assets/${asset.publicId}`,
        { moderationStatus: "active" },
        { cookie: adminCookie }
    );
    assert.equal(restore.status, 200);
    const restored = (await restore.json()).asset;
    assert.equal(restored.moderationStatus, "active");
    assert.equal(restored.moderationReason, null);
    const communityAfter = await (await fetch(`${srv.base}/api/community/assets`)).json();
    assert.equal(communityAfter.total, 1);

    const invalidStatus = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/assets/${asset.publicId}`,
        { moderationStatus: "deleted" },
        { cookie: adminCookie }
    );
    assert.equal(invalidStatus.status, 400);
    const invalidReason = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/assets/${asset.publicId}`,
        { moderationStatus: "hidden", moderationReason: "x".repeat(201) },
        { cookie: adminCookie }
    );
    assert.equal(invalidReason.status, 400);
    const missing = await sendJson(
        srv.base,
        "PATCH",
        "/api/admin/assets/missing",
        { moderationStatus: "hidden" },
        { cookie: adminCookie }
    );
    assert.equal(missing.status, 404);
});

test("worker env allowlist keeps database/auth secrets out of conversion workers", () => {
    const { buildWorkerEnv, WORKER_ENV_ALLOWLIST } = require("../worker/conversion-pool");
    const env = buildWorkerEnv({
        DB_PASSWORD: "secret",
        SESSION_SECRET: "secret",
        WEBAUTHN_ORIGIN: "https://example.test",
        DISCORD_CLIENT_SECRET: "secret",
        NODE_ENV: "test"
    });
    assert.equal(env.DB_PASSWORD, undefined);
    assert.equal(env.SESSION_SECRET, undefined);
    assert.equal(env.WEBAUTHN_ORIGIN, undefined);
    assert.equal(env.DISCORD_CLIENT_SECRET, undefined);
    assert.equal(env.NODE_ENV, "test");
    assert.equal(WORKER_ENV_ALLOWLIST.includes("DB_PASSWORD"), false);
});

// Optional live MariaDB/MySQL integration (skipped unless TEST_DB_URL is set).
test(
    "live DB published assets repository + migration 004 round-trip",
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

        let createdUserId = null;
        let createdAssetPublicId = null;
        t.after(async () => {
            try {
                if (createdUserId) {
                    await pool.execute(
                        "DELETE FROM audit_logs WHERE actor_user_id = ? OR target_id = ?",
                        [createdUserId, createdAssetPublicId]
                    );
                    await pool.execute("DELETE FROM users WHERE id = ?", [createdUserId]);
                }
            } finally {
                await pool.end().catch(() => {});
            }
        });

        await runMigrations(pool);
        const repo = createMysqlRepository(pool);
        const suffix = Date.now().toString(36);
        const username = `liveasset_${suffix}`.slice(0, 24);
        const user = await repo.createUser({
            publicId: crypto.randomBytes(12).toString("base64url"),
            username,
            displayName: "Live Asset User",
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
        createdUserId = user.id;

        const created = await repo.createPublishedAsset({
            publicId: crypto.randomBytes(12).toString("base64url"),
            userId: user.id,
            robloxUserId: "4437958744",
            robloxUsername: "0xHarry",
            title: "Live Published Asset",
            description: "Live DB round-trip",
            tags: ["r15", "live"],
            preset: {
                format: "glb",
                subdivision: "2",
                rigVersion: "standard",
                bendAll: true,
                autoRig: false
            },
            thumbnailUrl: "https://tr.rbxcdn.com/180x180/live.png",
            visibility: "public",
            moderationStatus: "active",
            moderationReason: null,
            likeCount: 0,
            createdAt: new Date(),
            updatedAt: new Date()
        });
        createdAssetPublicId = created.publicId;
        assert.equal(created.title, "Live Published Asset");
        assert.deepEqual(created.tags, ["r15", "live"]);
        assert.equal(created.preset.rigVersion, "standard");
        assert.equal(created.author.username, username);

        const found = await repo.findPublishedAssetByPublicId(created.publicId, user.id);
        assert.equal(found.publicId, created.publicId);
        assert.equal(found.likedByMe, false);

        const listed = await repo.listPublishedAssets({
            q: "Live Published",
            tag: "r15",
            rig: "standard",
            sort: "newest",
            limit: 10,
            offset: 0,
            viewerUserId: user.id
        });
        assert.ok(listed.assets.some((asset) => asset.publicId === created.publicId));

        const liked = await repo.togglePublishedAssetLike(created.id, user.id, new Date());
        assert.equal(liked.liked, true);
        assert.equal(liked.likeCount, 1);
        const unliked = await repo.togglePublishedAssetLike(created.id, user.id, new Date());
        assert.equal(unliked.liked, false);
        assert.equal(unliked.likeCount, 0);

        const updated = await repo.updatePublishedAsset(
            created.publicId,
            user.id,
            { title: "Updated Live Asset", visibility: "unlisted" },
            new Date()
        );
        assert.equal(updated.title, "Updated Live Asset");
        assert.equal(updated.visibility, "unlisted");

        const adminList = await repo.listAdminAssets({ q: "Updated Live Asset", limit: 10, offset: 0 });
        assert.ok(adminList.assets.some((asset) => asset.publicId === created.publicId));
        const moderated = await repo.moderatePublishedAsset(
            created.publicId,
            { moderationStatus: "hidden", moderationReason: "Live moderation" },
            new Date()
        );
        assert.equal(moderated.moderationStatus, "hidden");
        assert.equal(moderated.moderationReason, "Live moderation");

        const deleted = await repo.deletePublishedAssetForUser(created.publicId, user.id);
        assert.equal(deleted, true);
        const afterDelete = await repo.findPublishedAssetByPublicId(created.publicId, null);
        assert.equal(afterDelete, null);
    }
);
