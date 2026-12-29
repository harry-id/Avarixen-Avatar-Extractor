"use strict";

// Aggregated public Roblox profile lookup.
//
// Uses only unauthenticated public endpoints:
//   - users.roblox.com core profile
//   - friends.roblox.com counts (friends/followers/followings)
//   - thumbnails.roblox.com avatar headshot and equipped-item thumbnails
//   - groups.roblox.com group memberships + roles
//   - avatar.roblox.com currently worn avatar assets
//
// Secondary calls are best-effort and run in parallel with Promise.allSettled.
// Successful normalized profiles are cached in a small bounded TTL map so
// repeated lookups do not hammer Roblox.

const {
    fetchWithTimeout: defaultFetchWithTimeout,
    isTimeoutError,
    readJsonLimited
} = require("./fetch-utils");
const { getLang, t } = require("./i18n");
const { parsePositiveNumber } = require("./config");

const USER_ID_RE = /^[1-9]\d{0,19}$/;

const DEFAULT_CACHE_TTL_MS = 90_000;
const MAX_CACHE_ENTRIES = 200;
const DEFAULT_CORE_TIMEOUT_MS = 10_000;
const DEFAULT_SECONDARY_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_EQUIPPED_ITEMS = 100;
const EQUIPPED_THUMBNAIL_CHUNK_SIZE = 50;

function isValidUserId(value) {
    return typeof value === "string" && USER_ID_RE.test(value);
}

function isAllowedThumbnailUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) {
        return false;
    }

    let url;

    try {
        url = new URL(rawUrl);
    } catch {
        return false;
    }

    if (url.protocol !== "https:") {
        return false;
    }

    if (url.username || url.password) {
        return false;
    }

    // Only the default HTTPS port is allowed (new URL normalizes :443 away).
    if (url.port && url.port !== "443") {
        return false;
    }

    const hostname = url.hostname.toLowerCase();

    return hostname === "rbxcdn.com" || hostname.endsWith(".rbxcdn.com");
}

function normalizeCountPayload(data) {
    const count = Number(data && data.count);

    if (!Number.isFinite(count) || count < 0) {
        throw new Error("Invalid count payload");
    }

    return Math.trunc(count);
}

function mapGroupEntry(entry) {
    if (!entry || typeof entry !== "object" || !entry.group || typeof entry.group !== "object") {
        throw new Error("Invalid group entry");
    }

    const group = entry.group;
    const role = entry.role && typeof entry.role === "object" ? entry.role : {};
    const memberCount = Number(group.memberCount);
    const rank = Number(role.rank);

    return {
        id: Number(group.id),
        name: typeof group.name === "string" ? group.name : "",
        memberCount: Number.isFinite(memberCount) ? memberCount : null,
        isVerifiedBadge: Boolean(group.hasVerifiedBadge),
        role: {
            name: typeof role.name === "string" ? role.name : "",
            rank: Number.isFinite(rank) ? rank : 0
        }
    };
}

function parseAssetId(value) {
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value) || value <= 0) {
            return null;
        }
        const text = String(value);
        return USER_ID_RE.test(text) ? value : null;
    }

    if (typeof value === "string" && USER_ID_RE.test(value)) {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }

    return null;
}

function normalizeAssetType(rawType) {
    if (typeof rawType === "string") {
        return { id: null, name: rawType };
    }

    if (rawType && typeof rawType === "object") {
        const id = parseAssetId(rawType.id);
        const name = typeof rawType.name === "string" ? rawType.name : "";
        return { id, name };
    }

    return { id: null, name: "" };
}

function mapEquippedAsset(entry) {
    if (!entry || typeof entry !== "object") {
        return null;
    }

    const id = parseAssetId(entry.id);
    if (id === null) {
        return null;
    }

    return {
        id,
        name: typeof entry.name === "string" ? entry.name : "",
        assetType: normalizeAssetType(entry.assetType),
        thumbnailUrl: null
    };
}

function createProfileService(options = {}) {
    const fetchWithTimeout = options.fetchWithTimeout || defaultFetchWithTimeout;
    const now = typeof options.now === "function" ? options.now : () => Date.now();
    const cacheTtlMs = options.cacheTtlMs !== undefined
        ? options.cacheTtlMs
        : parsePositiveNumber(process.env.PROFILE_CACHE_TTL_MS, DEFAULT_CACHE_TTL_MS);
    const maxCacheEntries = Number.isFinite(options.maxCacheEntries) && options.maxCacheEntries > 0
        ? Math.floor(options.maxCacheEntries)
        : MAX_CACHE_ENTRIES;
    const coreTimeoutMs = options.coreTimeoutMs || DEFAULT_CORE_TIMEOUT_MS;
    const secondaryTimeoutMs = options.secondaryTimeoutMs || DEFAULT_SECONDARY_TIMEOUT_MS;
    const maxResponseBytes = options.maxResponseBytes || DEFAULT_MAX_RESPONSE_BYTES;

    const cache = new Map();

    function cacheGet(key) {
        const entry = cache.get(key);

        if (!entry) {
            return null;
        }

        if (now() >= entry.expiresAt) {
            cache.delete(key);
            return null;
        }

        return entry.profile;
    }

    function cacheSet(key, profile) {
        if (cache.has(key)) {
            cache.delete(key);
        }

        cache.set(key, {
            profile,
            expiresAt: now() + cacheTtlMs
        });

        while (cache.size > maxCacheEntries) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            cache.delete(oldest);
        }
    }

    async function fetchJson(url, timeoutMs) {
        const response = await fetchWithTimeout(
            url,
            { headers: { Accept: "application/json" } },
            timeoutMs
        );

        if (!response.ok) {
            const error = new Error(`Roblox request failed with HTTP ${response.status}`);
            error.status = response.status;
            throw error;
        }

        return await readJsonLimited(response, maxResponseBytes);
    }

    async function fetchCoreProfile(userId) {
        let response;

        try {
            response = await fetchWithTimeout(
                `https://users.roblox.com/v1/users/${encodeURIComponent(userId)}`,
                { headers: { Accept: "application/json" } },
                coreTimeoutMs
            );
        } catch (error) {
            if (isTimeoutError(error)) {
                return { status: 504, errorKey: "profile.timeout" };
            }
            return { status: 502, errorKey: "profile.upstream_failed" };
        }

        if (response.status === 404) {
            return { status: 404, errorKey: "profile.not_found" };
        }

        if (!response.ok) {
            return { status: 502, errorKey: "profile.upstream_failed" };
        }

        let account;

        try {
            account = await readJsonLimited(response, maxResponseBytes);
        } catch (error) {
            if (isTimeoutError(error)) {
                return { status: 504, errorKey: "profile.timeout" };
            }
            return { status: 502, errorKey: "profile.upstream_failed" };
        }

        if (!account || typeof account !== "object") {
            return { status: 502, errorKey: "profile.upstream_failed" };
        }

        return { status: 200, account };
    }

    function secondaryTasks(userId) {
        const encodedId = encodeURIComponent(userId);

        return [
            {
                key: "friends",
                run: async () => normalizeCountPayload(await fetchJson(
                    `https://friends.roblox.com/v1/users/${encodedId}/friends/count`,
                    secondaryTimeoutMs
                ))
            },
            {
                key: "followers",
                run: async () => normalizeCountPayload(await fetchJson(
                    `https://friends.roblox.com/v1/users/${encodedId}/followers/count`,
                    secondaryTimeoutMs
                ))
            },
            {
                key: "following",
                run: async () => normalizeCountPayload(await fetchJson(
                    `https://friends.roblox.com/v1/users/${encodedId}/followings/count`,
                    secondaryTimeoutMs
                ))
            },
            {
                key: "headshot",
                run: async () => {
                    const data = await fetchJson(
                        `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${encodedId}&size=180x180&format=Png&isCircular=false`,
                        secondaryTimeoutMs
                    );
                    const imageUrl = data && Array.isArray(data.data) && data.data[0]
                        ? data.data[0].imageUrl
                        : null;

                    if (!isAllowedThumbnailUrl(imageUrl)) {
                        throw new Error("Invalid headshot URL");
                    }

                    return imageUrl;
                }
            },
            {
                key: "groups",
                run: async () => {
                    const data = await fetchJson(
                        `https://groups.roblox.com/v2/users/${encodedId}/groups/roles`,
                        secondaryTimeoutMs
                    );

                    if (!data || !Array.isArray(data.data)) {
                        throw new Error("Invalid groups payload");
                    }

                    return data.data.map(mapGroupEntry);
                }
            },
            {
                key: "equipped",
                run: async () => {
                    const data = await fetchJson(
                        `https://avatar.roblox.com/v1/users/${encodedId}/avatar`,
                        secondaryTimeoutMs
                    );

                    if (!data || typeof data !== "object") {
                        throw new Error("Invalid avatar payload");
                    }

                    const avatarType =
                        data.playerAvatarType === "R6" || data.playerAvatarType === "R15"
                            ? data.playerAvatarType
                            : null;
                    const rawAssets = Array.isArray(data.assets) ? data.assets : [];
                    const equipped = [];

                    for (const entry of rawAssets) {
                        if (equipped.length >= MAX_EQUIPPED_ITEMS) {
                            break;
                        }
                        const mapped = mapEquippedAsset(entry);
                        if (mapped) {
                            equipped.push(mapped);
                        }
                    }

                    if (equipped.length === 0) {
                        return { avatarType, equipped, thumbnailsFailed: false };
                    }

                    const chunks = [];
                    for (let i = 0; i < equipped.length; i += EQUIPPED_THUMBNAIL_CHUNK_SIZE) {
                        chunks.push(equipped.slice(i, i + EQUIPPED_THUMBNAIL_CHUNK_SIZE));
                    }

                    const chunkResults = await Promise.allSettled(chunks.map(async (chunk) => {
                        const assetIds = chunk.map((item) => item.id).join(",");
                        const payload = await fetchJson(
                            `https://thumbnails.roblox.com/v1/assets?assetIds=${assetIds}&returnPolicy=PlaceHolder&size=150x150&format=Png&isCircular=false`,
                            secondaryTimeoutMs
                        );

                        if (!payload || !Array.isArray(payload.data)) {
                            throw new Error("Invalid asset thumbnails payload");
                        }

                        return payload.data;
                    }));

                    let thumbnailsFailed = false;
                    const thumbnailsByTarget = new Map();

                    for (const result of chunkResults) {
                        if (result.status !== "fulfilled") {
                            thumbnailsFailed = true;
                            continue;
                        }

                        for (const entry of result.value) {
                            if (!entry || typeof entry !== "object") {
                                continue;
                            }
                            const targetId = String(entry.targetId ?? "");
                            if (!USER_ID_RE.test(targetId)) {
                                continue;
                            }
                            if (entry.state !== "Completed") {
                                continue;
                            }
                            if (!isAllowedThumbnailUrl(entry.imageUrl)) {
                                continue;
                            }
                            thumbnailsByTarget.set(targetId, entry.imageUrl);
                        }
                    }

                    for (const item of equipped) {
                        const thumbnailUrl = thumbnailsByTarget.get(String(item.id)) || null;
                        item.thumbnailUrl = thumbnailUrl;
                        if (!thumbnailUrl) {
                            thumbnailsFailed = true;
                        }
                    }

                    return { avatarType, equipped, thumbnailsFailed };
                }
            }
        ];
    }

    async function getProfile(userId) {
        if (!isValidUserId(userId)) {
            return { status: 400, errorKey: "profile.invalid_user_id" };
        }

        const cached = cacheGet(userId);
        if (cached) {
            return { status: 200, profile: cached };
        }

        const core = await fetchCoreProfile(userId);
        if (core.status !== 200) {
            return core;
        }

        const account = core.account;
        const tasks = secondaryTasks(userId);
        const settled = await Promise.allSettled(tasks.map((task) => task.run()));
        const values = {
            friends: null,
            followers: null,
            following: null,
            headshot: null,
            groups: null,
            equipped: null,
            avatarType: null
        };
        const partialFailures = [];
        let equippedThumbnailsFailed = false;

        settled.forEach((result, index) => {
            const key = tasks[index].key;
            if (result.status === "fulfilled") {
                if (key === "equipped") {
                    values.equipped = result.value.equipped;
                    values.avatarType = result.value.avatarType;
                    if (result.value.thumbnailsFailed) {
                        equippedThumbnailsFailed = true;
                    }
                } else {
                    values[key] = result.value;
                }
            } else {
                values[key] = null;
                if (key === "equipped") {
                    values.avatarType = null;
                }
                partialFailures.push(key);
            }
        });

        if (equippedThumbnailsFailed) {
            partialFailures.push("equippedThumbnails");
        }

        const accountId = Number(account.id);
        const profile = {
            id: Number.isFinite(accountId) ? accountId : Number(userId),
            name: typeof account.name === "string" ? account.name : "",
            displayName: typeof account.displayName === "string" ? account.displayName : "",
            description: typeof account.description === "string" ? account.description : "",
            created: typeof account.created === "string" ? account.created : null,
            isBanned: Boolean(account.isBanned),
            hasVerifiedBadge: Boolean(account.hasVerifiedBadge),
            headshotUrl: values.headshot,
            avatarType: values.avatarType,
            counts: {
                friends: values.friends,
                followers: values.followers,
                following: values.following
            },
            equipped: values.equipped,
            groups: values.groups,
            partialFailures
        };

        cacheSet(userId, profile);
        return { status: 200, profile };
    }

    return {
        getProfile,
        clearCache: () => cache.clear(),
        cacheSize: () => cache.size,
        stats: () => ({
            entries: cache.size,
            ttlMs: cacheTtlMs,
            maxEntries: maxCacheEntries
        }),
        cacheTtlMs,
        maxCacheEntries
    };
}

function registerUserProfileRoutes(app, options = {}) {
    const service = options.service || createProfileService(options);

    app.get("/api/roblox/profile/:userId", async (req, res) => {
        const lang = getLang(req);
        const { userId } = req.params;

        if (!isValidUserId(userId)) {
            return res.status(400).json({
                success: false,
                message: t(lang, "profile.invalid_user_id")
            });
        }

        let result;

        try {
            result = await service.getProfile(userId);
        } catch (error) {
            const isTimeout = isTimeoutError(error);
            return res.status(isTimeout ? 504 : 502).json({
                success: false,
                message: t(lang, isTimeout ? "profile.timeout" : "profile.upstream_failed")
            });
        }

        if (result.status !== 200) {
            return res.status(result.status).json({
                success: false,
                message: t(lang, result.errorKey || "profile.upstream_failed")
            });
        }

        res.json({
            success: true,
            profile: result.profile
        });
    });

    return service;
}

module.exports = registerUserProfileRoutes;
module.exports.createProfileService = createProfileService;
module.exports.isValidUserId = isValidUserId;
module.exports.isAllowedThumbnailUrl = isAllowedThumbnailUrl;
module.exports.DEFAULT_CACHE_TTL_MS = DEFAULT_CACHE_TTL_MS;
module.exports.MAX_CACHE_ENTRIES = MAX_CACHE_ENTRIES;
