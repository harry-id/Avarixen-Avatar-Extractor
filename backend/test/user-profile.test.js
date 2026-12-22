"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const express = require("express");

const registerUserProfileRoutes = require("../user-profile");
const {
    createProfileService,
    isAllowedThumbnailUrl,
    isValidUserId,
    DEFAULT_CACHE_TTL_MS
} = require("../user-profile");

const BACKEND = path.join(__dirname, "..");

function jsonResponse(status, payload) {
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    const buffer = Buffer.from(body, "utf8");

    return {
        ok: status >= 200 && status < 300,
        status,
        arrayBuffer: async () => buffer,
        json: async () => JSON.parse(buffer.toString("utf8"))
    };
}

function timeoutError() {
    const error = new Error("timed out");
    error.name = "AbortError";
    error.code = "ETIMEDOUT";
    return error;
}

function profileRoutes(overrides = {}) {
    const account = {
        id: 156,
        name: "builderman",
        displayName: "Builderman",
        description: "Hello Roblox",
        created: "2006-09-01T00:00:00.000Z",
        isBanned: false,
        hasVerifiedBadge: true,
        ...overrides.account
    };

    const responses = {
        core: () => jsonResponse(200, account),
        friends: () => jsonResponse(200, { count: 10 }),
        followers: () => jsonResponse(200, { count: 20 }),
        following: () => jsonResponse(200, { count: 30 }),
        headshot: () => jsonResponse(200, {
            data: [{ imageUrl: "https://tr.rbxcdn.com/180x180/headshot.png" }]
        }),
        groups: () => jsonResponse(200, {
            data: [
                {
                    group: {
                        id: 123,
                        name: "Example Group",
                        memberCount: 456,
                        hasVerifiedBadge: true
                    },
                    role: { name: "Owner", rank: 255 }
                }
            ]
        }),
        avatar: () => jsonResponse(200, {
            playerAvatarType: "R15",
            assets: [
                {
                    id: 301811432,
                    name: "Oakley Pants",
                    assetType: { id: 12, name: "Pants" }
                },
                {
                    id: 607702162,
                    name: "Roblox Baseball Cap",
                    assetType: { id: 8, name: "Hat" }
                }
            ]
        }),
        equippedThumbnails: () => jsonResponse(200, {
            data: [
                {
                    targetId: 301811432,
                    state: "Completed",
                    imageUrl: "https://tr.rbxcdn.com/150x150/pants.png"
                },
                {
                    targetId: 607702162,
                    state: "Completed",
                    imageUrl: "https://tr.rbxcdn.com/150x150/hat.png"
                }
            ]
        }),
        ...overrides.responses
    };

    const calls = [];
    const fetchWithTimeout = async (url, options, timeoutMs) => {
        calls.push({ url, options, timeoutMs });
        let key;
        if (url.includes("users.roblox.com/v1/users/")) key = "core";
        else if (url.includes("/friends/count")) key = "friends";
        else if (url.includes("/followers/count")) key = "followers";
        else if (url.includes("/followings/count")) key = "following";
        else if (url.includes("avatar-headshot")) key = "headshot";
        else if (url.includes("groups.roblox.com")) key = "groups";
        else if (url.includes("avatar.roblox.com/v1/users/")) key = "avatar";
        else if (url.includes("thumbnails.roblox.com/v1/assets?")) key = "equippedThumbnails";
        else throw new Error(`Unexpected URL: ${url}`);

        const handler = responses[key];
        if (typeof handler === "function") {
            return await handler(url, options, timeoutMs);
        }
        return handler;
    };

    return { fetchWithTimeout, calls };
}

async function withProfileRoute(run, options = {}) {
    const app = express();
    const service = registerUserProfileRoutes(app, options);
    const server = await new Promise((resolve) => {
        const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
        await run({ base, service });
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

function successFetchForAnyUser() {
    const calls = [];
    const fetchWithTimeout = async (url, options, timeoutMs) => {
        calls.push({ url, timeoutMs });
        const idMatch = url.match(/\/users\/(\d+)/);
        const id = idMatch ? Number(idMatch[1]) : 0;

        if (url.includes("users.roblox.com/v1/users/")) {
            return jsonResponse(200, {
                id,
                name: `user${id}`,
                displayName: `User ${id}`,
                description: "",
                created: "2020-01-01T00:00:00.000Z",
                isBanned: false,
                hasVerifiedBadge: false
            });
        }
        if (url.includes("/friends/count")) return jsonResponse(200, { count: 1 });
        if (url.includes("/followers/count")) return jsonResponse(200, { count: 2 });
        if (url.includes("/followings/count")) return jsonResponse(200, { count: 3 });
        if (url.includes("avatar-headshot")) {
            return jsonResponse(200, {
                data: [{ imageUrl: "https://tr.rbxcdn.com/180x180/headshot.png" }]
            });
        }
        if (url.includes("groups.roblox.com")) {
            return jsonResponse(200, { data: [] });
        }
        if (url.includes("avatar.roblox.com/v1/users/")) {
            return jsonResponse(200, { playerAvatarType: "R15", assets: [] });
        }
        if (url.includes("thumbnails.roblox.com/v1/assets?")) {
            throw new Error("thumbnail request should be skipped when equipped is empty");
        }
        throw new Error(`Unexpected URL: ${url}`);
    };
    return { fetchWithTimeout, calls };
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on("error", reject);
        srv.listen(0, "127.0.0.1", () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

async function waitForHealth(port, timeoutMs = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
        try {
            const r = await fetch(`http://127.0.0.1:${port}/api/health`);
            if (r.status === 200) return true;
        } catch {
            // not up yet
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
}

test("isValidUserId accepts only positive numeric IDs", () => {
    assert.equal(isValidUserId("1"), true);
    assert.equal(isValidUserId("156"), true);
    assert.equal(isValidUserId("12345678901234567890"), true);
    assert.equal(isValidUserId("0"), false);
    assert.equal(isValidUserId("01"), false);
    assert.equal(isValidUserId("-1"), false);
    assert.equal(isValidUserId("abc"), false);
    assert.equal(isValidUserId("123abc"), false);
    assert.equal(isValidUserId("123456789012345678901"), false);
    assert.equal(isValidUserId(""), false);
});

test("isAllowedThumbnailUrl allows only HTTPS rbxcdn URLs", () => {
    assert.equal(isAllowedThumbnailUrl("https://tr.rbxcdn.com/180x180/a.png"), true);
    assert.equal(isAllowedThumbnailUrl("https://c0.rbxcdn.com/a.png"), true);
    assert.equal(isAllowedThumbnailUrl("https://rbxcdn.com/a.png"), true);
    assert.equal(isAllowedThumbnailUrl("http://tr.rbxcdn.com/a.png"), false);
    assert.equal(isAllowedThumbnailUrl("https://evil.example.com/a.png"), false);
    assert.equal(isAllowedThumbnailUrl("https://evilrbxcdn.com/a.png"), false);
    assert.equal(isAllowedThumbnailUrl("https://rbxcdn.com.evil.test/a.png"), false);
    assert.equal(isAllowedThumbnailUrl("https://tr.rbxcdn.com:8443/a.png"), false);
    assert.equal(isAllowedThumbnailUrl("https://user:pass@tr.rbxcdn.com/a.png"), false);
    assert.equal(isAllowedThumbnailUrl(""), false);
    assert.equal(isAllowedThumbnailUrl(null), false);
});

test("GET /api/roblox/profile/:userId rejects invalid IDs with 400 contract shape", async () => {
    const { fetchWithTimeout, calls } = profileRoutes();

    await withProfileRoute(async ({ base }) => {
        for (const id of ["0", "abc", "-1", "123abc", "123456789012345678901"]) {
            const response = await fetch(`${base}/api/roblox/profile/${id}`);
            assert.equal(response.status, 400, `${id} should be 400`);
            const body = await response.json();
            assert.deepEqual(Object.keys(body).sort(), ["message", "success"]);
            assert.equal(body.success, false);
            assert.equal(body.message, "Invalid user ID.");
        }

        const localized = await fetch(`${base}/api/roblox/profile/0`, {
            headers: { "accept-language": "id-ID" }
        });
        assert.equal(localized.status, 400);
        assert.equal((await localized.json()).message, "User ID tidak valid.");
    }, { fetchWithTimeout });

    assert.equal(calls.length, 0);
});

test("GET /api/roblox/profile/:userId maps core 404/500/network/timeout failures", async () => {
    let coreMode = "404";
    const fetchWithTimeout = async (url) => {
        if (coreMode === "404") return jsonResponse(404, { errors: [{ code: 3 }] });
        if (coreMode === "500") return jsonResponse(500, { errors: [{ code: 0 }] });
        if (coreMode === "network") throw new Error("socket hang up");
        if (coreMode === "timeout") throw timeoutError();
        return jsonResponse(200, {
            id: 156,
            name: "builderman",
            displayName: "Builderman",
            description: "",
            created: "2006-09-01T00:00:00.000Z",
            isBanned: false,
            hasVerifiedBadge: false
        });
    };

    await withProfileRoute(async ({ base }) => {
        coreMode = "404";
        let response = await fetch(`${base}/api/roblox/profile/156`);
        assert.equal(response.status, 404);
        let body = await response.json();
        assert.equal(body.success, false);
        assert.equal(body.message, "Roblox account not found.");

        coreMode = "500";
        response = await fetch(`${base}/api/roblox/profile/156`);
        assert.equal(response.status, 502);
        body = await response.json();
        assert.equal(body.success, false);
        assert.equal(body.message, "Failed to contact Roblox service.");

        coreMode = "network";
        response = await fetch(`${base}/api/roblox/profile/156`);
        assert.equal(response.status, 502);
        body = await response.json();
        assert.equal(body.success, false);

        coreMode = "timeout";
        response = await fetch(`${base}/api/roblox/profile/156`);
        assert.equal(response.status, 504);
        body = await response.json();
        assert.equal(body.success, false);
        assert.equal(body.message, "Request to Roblox timed out.");
    }, { fetchWithTimeout });
});

test("GET /api/roblox/profile/:userId merges core user, counts, headshot, and groups", async () => {
    const { fetchWithTimeout, calls } = profileRoutes();

    await withProfileRoute(async ({ base }) => {
        const response = await fetch(`${base}/api/roblox/profile/156`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.success, true);
        assert.deepEqual(body.profile, {
            id: 156,
            name: "builderman",
            displayName: "Builderman",
            description: "Hello Roblox",
            created: "2006-09-01T00:00:00.000Z",
            isBanned: false,
            hasVerifiedBadge: true,
            headshotUrl: "https://tr.rbxcdn.com/180x180/headshot.png",
            avatarType: "R15",
            counts: { friends: 10, followers: 20, following: 30 },
            equipped: [
                {
                    id: 301811432,
                    name: "Oakley Pants",
                    assetType: { id: 12, name: "Pants" },
                    thumbnailUrl: "https://tr.rbxcdn.com/150x150/pants.png"
                },
                {
                    id: 607702162,
                    name: "Roblox Baseball Cap",
                    assetType: { id: 8, name: "Hat" },
                    thumbnailUrl: "https://tr.rbxcdn.com/150x150/hat.png"
                }
            ],
            groups: [
                {
                    id: 123,
                    name: "Example Group",
                    memberCount: 456,
                    isVerifiedBadge: true,
                    role: { name: "Owner", rank: 255 }
                }
            ],
            partialFailures: []
        });
    }, { fetchWithTimeout });

    assert.equal(calls.length, 8);
    const urls = calls.map((call) => call.url);
    assert.ok(urls.some((url) => url === "https://users.roblox.com/v1/users/156"));
    assert.ok(urls.some((url) => url.endsWith("/v1/users/156/friends/count")));
    assert.ok(urls.some((url) => url.endsWith("/v1/users/156/followers/count")));
    assert.ok(urls.some((url) => url.endsWith("/v1/users/156/followings/count")));
    assert.ok(urls.some((url) => url.includes("avatar-headshot?userIds=156&size=180x180&format=Png&isCircular=false")));
    assert.ok(urls.some((url) => url === "https://groups.roblox.com/v2/users/156/groups/roles"));
    assert.ok(urls.some((url) => url === "https://avatar.roblox.com/v1/users/156/avatar"));
    assert.ok(urls.some((url) => url === "https://thumbnails.roblox.com/v1/assets?assetIds=301811432,607702162&returnPolicy=PlaceHolder&size=150x150&format=Png&isCircular=false"));
    assert.ok(calls.every((call) => typeof call.timeoutMs === "number" && call.timeoutMs > 0));
});

test("secondary failures stay 200 with null values and partialFailures", async () => {
    const { fetchWithTimeout } = profileRoutes({
        responses: {
            friends: () => jsonResponse(200, { count: 7 }),
            followers: () => jsonResponse(429, { errors: [{ code: 0 }] }),
            following: () => jsonResponse(200, { count: 9 }),
            headshot: () => jsonResponse(200, {
                data: [{ imageUrl: "https://tr.rbxcdn.com/180x180/ok.png" }]
            }),
            groups: () => { throw new Error("groups network down"); }
        }
    });

    await withProfileRoute(async ({ base }) => {
        const response = await fetch(`${base}/api/roblox/profile/156`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.success, true);
        assert.equal(body.profile.counts.friends, 7);
        assert.equal(body.profile.counts.followers, null);
        assert.equal(body.profile.counts.following, 9);
        assert.equal(body.profile.headshotUrl, "https://tr.rbxcdn.com/180x180/ok.png");
        assert.equal(body.profile.groups, null);
        assert.deepEqual(body.profile.partialFailures, ["followers", "groups"]);
    }, { fetchWithTimeout });
});

test("thumbnail URLs from non-rbxcdn hosts or plain HTTP are rejected", async () => {
    for (const badUrl of [
        "http://tr.rbxcdn.com/180x180/bad.png",
        "https://evil.example.com/180x180/bad.png",
        "https://evilrbxcdn.com/180x180/bad.png"
    ]) {
        const { fetchWithTimeout } = profileRoutes({
            responses: {
                headshot: () => jsonResponse(200, { data: [{ imageUrl: badUrl }] })
            }
        });

        await withProfileRoute(async ({ base }) => {
            const response = await fetch(`${base}/api/roblox/profile/156`);
            assert.equal(response.status, 200);
            const body = await response.json();
            assert.equal(body.profile.headshotUrl, null);
            assert.deepEqual(body.profile.partialFailures, ["headshot"]);
        }, { fetchWithTimeout });
    }
});

test("asset thumbnail URLs are validated and non-completed/missing thumbnails fall back to null", async () => {
    const scenarios = [
        {
            name: "non-rbxcdn host",
            response: () => jsonResponse(200, {
                data: [{ targetId: 301811432, state: "Completed", imageUrl: "https://evil.example.com/a.png" }]
            })
        },
        {
            name: "plain HTTP",
            response: () => jsonResponse(200, {
                data: [{ targetId: 301811432, state: "Completed", imageUrl: "http://tr.rbxcdn.com/a.png" }]
            })
        },
        {
            name: "non-completed state",
            response: () => jsonResponse(200, {
                data: [{ targetId: 301811432, state: "Pending", imageUrl: "https://tr.rbxcdn.com/a.png" }]
            })
        },
        {
            name: "error state",
            response: () => jsonResponse(200, {
                data: [{ targetId: 301811432, state: "Error", imageUrl: "https://tr.rbxcdn.com/a.png" }]
            })
        },
        {
            name: "missing target entry",
            response: () => jsonResponse(200, { data: [] })
        }
    ];

    for (const scenario of scenarios) {
        const { fetchWithTimeout } = profileRoutes({
            responses: {
                avatar: () => jsonResponse(200, {
                    playerAvatarType: "R15",
                    assets: [{ id: 301811432, name: "Oakley Pants", assetType: { id: 12, name: "Pants" } }]
                }),
                equippedThumbnails: scenario.response
            }
        });

        await withProfileRoute(async ({ base }) => {
            const response = await fetch(`${base}/api/roblox/profile/156`);
            assert.equal(response.status, 200, scenario.name);
            const body = await response.json();
            assert.equal(body.profile.equipped.length, 1, scenario.name);
            assert.equal(body.profile.equipped[0].thumbnailUrl, null, scenario.name);
            assert.deepEqual(body.profile.partialFailures, ["equippedThumbnails"], scenario.name);
        }, { fetchWithTimeout });
    }
});

test("invalid equipped asset IDs are dropped and valid items normalize names/asset types", async () => {
    const { fetchWithTimeout, calls } = profileRoutes({
        responses: {
            avatar: () => jsonResponse(200, {
                playerAvatarType: "R6",
                assets: [
                    { id: "abc", name: "Bad", assetType: { id: 8, name: "Hat" } },
                    { id: 0, name: "Zero", assetType: { id: 8, name: "Hat" } },
                    { id: -5, name: "Negative", assetType: { id: 8, name: "Hat" } },
                    { id: "01", name: "Leading Zero", assetType: { id: 8, name: "Hat" } },
                    { id: 1.5, name: "Float", assetType: { id: 8, name: "Hat" } },
                    { id: null, name: "Null", assetType: { id: 8, name: "Hat" } },
                    { name: "Missing ID", assetType: { id: 8, name: "Hat" } },
                    { id: 301811432, name: "Valid Shirt", assetType: { id: 11, name: "Shirt" } },
                    { id: "607702162", name: "String ID Pants", assetType: "Pants" },
                    { id: 607785314, name: 12345, assetType: null }
                ]
            }),
            equippedThumbnails: () => jsonResponse(200, {
                data: [
                    { targetId: 301811432, state: "Completed", imageUrl: "https://tr.rbxcdn.com/a.png" },
                    { targetId: 607702162, state: "Completed", imageUrl: "https://tr.rbxcdn.com/b.png" },
                    { targetId: 607785314, state: "Completed", imageUrl: "https://tr.rbxcdn.com/c.png" }
                ]
            })
        }
    });

    await withProfileRoute(async ({ base }) => {
        const response = await fetch(`${base}/api/roblox/profile/156`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.profile.avatarType, "R6");
        assert.deepEqual(body.profile.equipped, [
            {
                id: 301811432,
                name: "Valid Shirt",
                assetType: { id: 11, name: "Shirt" },
                thumbnailUrl: "https://tr.rbxcdn.com/a.png"
            },
            {
                id: 607702162,
                name: "String ID Pants",
                assetType: { id: null, name: "Pants" },
                thumbnailUrl: "https://tr.rbxcdn.com/b.png"
            },
            {
                id: 607785314,
                name: "",
                assetType: { id: null, name: "" },
                thumbnailUrl: "https://tr.rbxcdn.com/c.png"
            }
        ]);
        assert.deepEqual(body.profile.partialFailures, []);
    }, { fetchWithTimeout });

    const thumbnailCall = calls.find((call) => call.url.includes("thumbnails.roblox.com/v1/assets?"));
    assert.ok(thumbnailCall.url.includes("assetIds=301811432,607702162,607785314&"));
});

test("equipped items are capped at 100 and thumbnails are fetched in chunks of 50", async () => {
    const assets = Array.from({ length: 140 }, (_, index) => ({
        id: 100000000 + index,
        name: `Item ${index}`,
        assetType: { id: 8, name: "Hat" }
    }));
    const thumbnailRequests = [];
    const { fetchWithTimeout } = profileRoutes({
        responses: {
            avatar: () => jsonResponse(200, { playerAvatarType: "R15", assets }),
            equippedThumbnails: (url) => {
                const ids = new URL(url).searchParams.get("assetIds").split(",");
                thumbnailRequests.push(ids);
                return jsonResponse(200, {
                    data: ids.map((id) => ({
                        targetId: Number(id),
                        state: "Completed",
                        imageUrl: `https://tr.rbxcdn.com/${id}.png`
                    }))
                });
            }
        }
    });

    await withProfileRoute(async ({ base }) => {
        const response = await fetch(`${base}/api/roblox/profile/156`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.profile.equipped.length, 100);
        assert.equal(body.profile.equipped[0].id, 100000000);
        assert.equal(body.profile.equipped[99].id, 100000099);
        assert.equal(body.profile.equipped[99].thumbnailUrl, "https://tr.rbxcdn.com/100000099.png");
        assert.deepEqual(body.profile.partialFailures, []);
    }, { fetchWithTimeout });

    assert.equal(thumbnailRequests.length, 2);
    assert.equal(thumbnailRequests[0].length, 50);
    assert.equal(thumbnailRequests[1].length, 50);
    assert.equal(thumbnailRequests[0][0], "100000000");
    assert.equal(thumbnailRequests[1][49], "100000099");
});

test("avatar endpoint failure keeps 200 with null equipped/avatarType and equipped partial failure", async () => {
    const { fetchWithTimeout, calls } = profileRoutes({
        responses: {
            avatar: () => { throw new Error("avatar endpoint down"); },
            equippedThumbnails: () => { throw new Error("thumbnails should not be requested"); }
        }
    });

    await withProfileRoute(async ({ base }) => {
        const response = await fetch(`${base}/api/roblox/profile/156`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.success, true);
        assert.equal(body.profile.equipped, null);
        assert.equal(body.profile.avatarType, null);
        assert.deepEqual(body.profile.partialFailures, ["equipped"]);
        assert.equal(body.profile.headshotUrl, "https://tr.rbxcdn.com/180x180/headshot.png");
        assert.equal(body.profile.groups.length, 1);
    }, { fetchWithTimeout });

    assert.equal(calls.some((call) => call.url.includes("thumbnails.roblox.com/v1/assets?")), false);
});

test("equipped thumbnail endpoint failure keeps items with null thumbnails and equippedThumbnails partial failure", async () => {
    const { fetchWithTimeout } = profileRoutes({
        responses: {
            equippedThumbnails: () => jsonResponse(500, { errors: [{ code: 0 }] })
        }
    });

    await withProfileRoute(async ({ base }) => {
        const response = await fetch(`${base}/api/roblox/profile/156`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.success, true);
        assert.equal(body.profile.avatarType, "R15");
        assert.equal(body.profile.equipped.length, 2);
        assert.equal(body.profile.equipped[0].id, 301811432);
        assert.equal(body.profile.equipped[0].thumbnailUrl, null);
        assert.equal(body.profile.equipped[1].id, 607702162);
        assert.equal(body.profile.equipped[1].thumbnailUrl, null);
        assert.deepEqual(body.profile.partialFailures, ["equippedThumbnails"]);
    }, { fetchWithTimeout });
});

test("equipped thumbnail requests are skipped when there are no valid equipped items", async () => {
    const { fetchWithTimeout, calls } = profileRoutes({
        responses: {
            avatar: () => jsonResponse(200, {
                playerAvatarType: "R6",
                assets: [
                    { id: "invalid", name: "Bad", assetType: { id: 8, name: "Hat" } },
                    { id: 0, name: "Zero", assetType: { id: 8, name: "Hat" } }
                ]
            }),
            equippedThumbnails: () => { throw new Error("thumbnails should not be requested"); }
        }
    });

    await withProfileRoute(async ({ base }) => {
        const response = await fetch(`${base}/api/roblox/profile/156`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.profile.avatarType, "R6");
        assert.deepEqual(body.profile.equipped, []);
        assert.deepEqual(body.profile.partialFailures, []);
    }, { fetchWithTimeout });

    assert.equal(calls.some((call) => call.url.includes("thumbnails.roblox.com/v1/assets?")), false);
});

test("profile cache serves hits, respects TTL and oldest-entry eviction", async () => {
    const { fetchWithTimeout, calls } = successFetchForAnyUser();
    let currentTime = 1_000_000;
    const service = createProfileService({
        fetchWithTimeout,
        cacheTtlMs: 50,
        maxCacheEntries: 2,
        now: () => currentTime
    });

    const first = await service.getProfile("1");
    assert.equal(first.status, 200);
    assert.equal(calls.length, 7);

    const cached = await service.getProfile("1");
    assert.equal(cached.status, 200);
    assert.equal(calls.length, 7, "second lookup should be served from cache");

    currentTime += 51;
    const expired = await service.getProfile("1");
    assert.equal(expired.status, 200);
    assert.equal(calls.length, 14, "expired entry should be refetched");

    // Fill the two-entry cache with 1 and 2, then add 3 (evicts oldest 1).
    currentTime += 1;
    await service.getProfile("2");
    await service.getProfile("3");
    assert.equal(service.cacheSize(), 2);

    const afterEviction = await service.getProfile("1");
    assert.equal(afterEviction.status, 200);
    assert.equal(calls.filter((call) => call.url === "https://users.roblox.com/v1/users/1").length, 3);

    const stillCached = await service.getProfile("3");
    assert.equal(stillCached.status, 200);
    assert.equal(calls.filter((call) => call.url === "https://users.roblox.com/v1/users/3").length, 1);
});

test("profile cache does not cache 5xx or network failures", async () => {
    let coreAttempt = 0;
    const baseFetch = successFetchForAnyUser().fetchWithTimeout;
    const fetchWithTimeout = async (url, options, timeoutMs) => {
        if (url === "https://users.roblox.com/v1/users/156") {
            coreAttempt += 1;
            if (coreAttempt === 1) return jsonResponse(500, {});
            if (coreAttempt === 2) throw new Error("network down");
        }
        return await baseFetch(url, options, timeoutMs);
    };

    const service = createProfileService({ fetchWithTimeout, cacheTtlMs: 1000 });
    const first = await service.getProfile("156");
    assert.equal(first.status, 502);
    const second = await service.getProfile("156");
    assert.equal(second.status, 502);
    assert.equal(coreAttempt, 2);

    const third = await service.getProfile("156");
    assert.equal(third.status, 200);
    assert.equal(coreAttempt, 3);

    const fourth = await service.getProfile("156");
    assert.equal(fourth.status, 200);
    assert.equal(coreAttempt, 3, "successful response should now be cached");
});

test("PROFILE_CACHE_TTL_MS configures TTL and invalid values fall back", () => {
    const previous = process.env.PROFILE_CACHE_TTL_MS;

    try {
        delete process.env.PROFILE_CACHE_TTL_MS;
        const defaultService = createProfileService({ fetchWithTimeout: async () => jsonResponse(500, {}) });
        assert.equal(defaultService.cacheTtlMs, DEFAULT_CACHE_TTL_MS);

        process.env.PROFILE_CACHE_TTL_MS = "1234";
        const customService = createProfileService({ fetchWithTimeout: async () => jsonResponse(500, {}) });
        assert.equal(customService.cacheTtlMs, 1234);

        process.env.PROFILE_CACHE_TTL_MS = "-5";
        const invalidService = createProfileService({ fetchWithTimeout: async () => jsonResponse(500, {}) });
        assert.equal(invalidService.cacheTtlMs, DEFAULT_CACHE_TTL_MS);
    } finally {
        if (previous === undefined) {
            delete process.env.PROFILE_CACHE_TTL_MS;
        } else {
            process.env.PROFILE_CACHE_TTL_MS = previous;
        }
    }
});

test("worker/IP guard covers /api/roblox/profile/:userId", async () => {
    const port = await getFreePort();
    const child = spawn(process.execPath, ["server.js"], {
        cwd: BACKEND,
        env: {
            NODE_ENV: "production",
            HOST: "127.0.0.1",
            PORT: String(port),
            CORS_ORIGINS: "http://localhost:3001",
            LOG_REQUESTS: "false",
            AAE_LOG_FILE: "false",
            TRUST_PROXY: "false",
            BLOCK_CF_WORKERS: "1",
            BLOCKED_IPS: "127.0.0.1",
            TRACE_BLOCKED_REQUESTS: "false"
        },
        stdio: ["ignore", "pipe", "pipe"]
    });

    try {
        assert.ok(await waitForHealth(port), "server did not become healthy");

        const workerResponse = await fetch(`http://127.0.0.1:${port}/api/roblox/profile/156`, {
            headers: { "cf-worker": "1" }
        });
        assert.equal(workerResponse.status, 403);
        let body = await workerResponse.json();
        assert.equal(body.success, false);
        assert.equal(body.message, "Automated or Worker requests are not permitted.");

        const ipResponse = await fetch(`http://127.0.0.1:${port}/api/roblox/profile/156`);
        assert.equal(ipResponse.status, 403);
        body = await ipResponse.json();
        assert.equal(body.success, false);
        assert.equal(body.message, "Automated or Worker requests are not permitted.");
    } finally {
        try {
            child.kill("SIGTERM");
        } catch {
            // already exited
        }
        child.unref();
    }
});
