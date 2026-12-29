"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { once } = require("events");
const crypto = require("crypto");

const {
    createAuthRouter,
    createAccountRouter,
    createPublicUserHandler,
    hashSessionToken
} = require("../auth");
const { createAdminRouter } = require("../admin");
const {
    createApiKeyAuth,
    generateApiKeyMaterial,
    hashApiKey,
    API_KEY_PREFIX
} = require("../api-keys");
const { createWorkerGuard } = require("../worker-guard");
const { createFixedWindowLimiter, isStrictAuthRequest } = require("../rate-limit");
const { buildWorkerEnv, WORKER_ENV_ALLOWLIST } = require("../worker/conversion-pool");

const ALLOWED_ORIGIN = "https://rblx.harrycore.web.id";

function clone(value) {
    if (value === undefined || value === null) {
        return value;
    }
    if (value instanceof Date) {
        return new Date(value.getTime());
    }
    return JSON.parse(JSON.stringify(value));
}

function createMemoryRepository() {
    let nextUserId = 1;
    let nextKeyId = 1;
    let nextAuditId = 1;
    const users = new Map();
    const sessions = new Map();
    const apiKeys = new Map();
    const auditLogs = [];

    const findBy = (predicate) => {
        for (const user of users.values()) {
            if (predicate(user)) {
                return clone(user);
            }
        }
        return null;
    };

    const repo = {
        users,
        sessions,
        apiKeys,
        auditLogs,

        async findUserByUsername(username) {
            return findBy((user) => user.username === username);
        },
        async findUserByEmail(email) {
            return findBy((user) => user.email === email);
        },
        async findUserById(id) {
            return users.has(id) ? clone(users.get(id)) : null;
        },
        async findUserByPublicId(publicId) {
            return findBy((user) => user.publicId === publicId);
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
        async updateLastLogin(userId, when) {
            const user = users.get(userId);
            if (user) user.lastLoginAt = when;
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
        async updatePasswordHash(userId, passwordHash, when) {
            const user = users.get(userId);
            if (user) {
                user.passwordHash = passwordHash;
                user.updatedAt = when || new Date();
            }
        },
        async updatePrefsJson(userId, prefsJson, when) {
            const user = users.get(userId);
            if (!user) return null;
            user.prefsJson = clone(prefsJson);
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
        async listSessionsByUserId(userId, now) {
            const threshold = new Date(now || new Date()).getTime();
            return [...sessions.values()]
                .filter((session) => session.userId === userId)
                .filter((session) => new Date(session.expiresAt).getTime() > threshold)
                .map(clone);
        },
        async deleteSessionForUser(sessionId, userId) {
            const session = sessions.get(sessionId);
            if (!session || session.userId !== userId) return false;
            sessions.delete(sessionId);
            return true;
        },
        async deleteOtherSessions(userId, keepSessionId) {
            let revoked = 0;
            for (const [id, session] of [...sessions.entries()]) {
                if (session.userId === userId && id !== keepSessionId) {
                    sessions.delete(id);
                    revoked += 1;
                }
            }
            return revoked;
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
                .map(clone);
        },
        async updateUserAdmin(userId, changes, when) {
            const user = users.get(userId);
            if (!user) return null;
            user.role = changes.role;
            user.status = changes.status;
            user.updatedAt = when || new Date();
            return clone(user);
        },
        async deleteAllSessionsForUser(userId) {
            let removed = 0;
            for (const [id, session] of [...sessions.entries()]) {
                if (session.userId === userId) {
                    sessions.delete(id);
                    removed += 1;
                }
            }
            return removed;
        },
        async createApiKey(key) {
            const record = { ...clone(key), id: nextKeyId++ };
            apiKeys.set(record.id, record);
            return clone(record);
        },
        async findApiKeyById(id) {
            return apiKeys.has(id) ? clone(apiKeys.get(id)) : null;
        },
        async findApiKeyByPublicId(publicId) {
            for (const key of apiKeys.values()) {
                if (key.publicId === publicId) return clone(key);
            }
            return null;
        },
        async findApiKeyByPublicIdForUser(publicId, userId) {
            for (const key of apiKeys.values()) {
                if (key.publicId === publicId && key.userId === userId) return clone(key);
            }
            return null;
        },
        async findApiKeyByHash(keyHash) {
            for (const key of apiKeys.values()) {
                if (key.keyHash === keyHash) return clone(key);
            }
            return null;
        },
        async listApiKeysByUserId(userId) {
            return [...apiKeys.values()]
                .filter((key) => key.userId === userId)
                .sort((a, b) => b.id - a.id)
                .map(clone);
        },
        async countActiveApiKeys(userId, now) {
            const threshold = new Date(now || new Date()).getTime();
            return [...apiKeys.values()].filter((key) => {
                if (key.userId !== userId || key.revokedAt) return false;
                if (key.expiresAt && new Date(key.expiresAt).getTime() <= threshold) return false;
                return true;
            }).length;
        },
        async revokeApiKeyForUser(publicId, userId, now) {
            for (const key of apiKeys.values()) {
                if (key.publicId === publicId && key.userId === userId && !key.revokedAt) {
                    key.revokedAt = now || new Date();
                    return true;
                }
            }
            return false;
        },
        async revokeApiKeyByPublicId(publicId, now) {
            for (const key of apiKeys.values()) {
                if (key.publicId === publicId && !key.revokedAt) {
                    key.revokedAt = now || new Date();
                    return true;
                }
            }
            return false;
        },
        async recordApiKeyUsage(keyId, when) {
            const key = apiKeys.get(keyId);
            if (key) {
                key.requestCount = (Number(key.requestCount) || 0) + 1;
                key.lastUsedAt = when || new Date();
            }
        },
        async listAdminUsers({ q = "", role = "", status = "", limit = 20, offset = 0, now = new Date() } = {}) {
            const term = q.toLowerCase();
            const threshold = new Date(now).getTime();
            const matched = [...users.values()].filter((user) => {
                if (role && user.role !== role) return false;
                if (status && user.status !== status) return false;
                if (term) {
                    const haystack = [user.username, user.displayName, user.email, user.publicId]
                        .filter(Boolean)
                        .join(" ")
                        .toLowerCase();
                    if (!haystack.includes(term)) return false;
                }
                return true;
            }).sort((a, b) => b.id - a.id);
            const pageRows = matched.slice(offset, offset + limit).map((user) => {
                const activeKeyCount = [...apiKeys.values()].filter((key) => {
                    if (key.userId !== user.id || key.revokedAt) return false;
                    if (key.expiresAt && new Date(key.expiresAt).getTime() <= threshold) return false;
                    return true;
                }).length;
                const activeSessionCount = [...sessions.values()].filter((session) => {
                    return session.userId === user.id && new Date(session.expiresAt).getTime() > threshold;
                }).length;
                return {
                    ...clone(user),
                    activeKeyCount,
                    activeSessionCount
                };
            });
            return { users: pageRows, total: matched.length };
        },
        async listAdminApiKeys({ q = "", status = "", limit = 20, offset = 0, now = new Date() } = {}) {
            const term = q.toLowerCase();
            const threshold = new Date(now).getTime();
            const matched = [...apiKeys.values()].filter((key) => {
                const owner = users.get(key.userId);
                const ownerName = owner ? owner.username : "";
                if (status === "active") {
                    if (key.revokedAt) return false;
                    if (key.expiresAt && new Date(key.expiresAt).getTime() <= threshold) return false;
                } else if (status === "revoked") {
                    if (!key.revokedAt) return false;
                } else if (status === "expired") {
                    if (key.revokedAt) return false;
                    if (!key.expiresAt || new Date(key.expiresAt).getTime() > threshold) return false;
                }
                if (term) {
                    const haystack = [key.name, key.keyPrefix, key.publicId, ownerName]
                        .filter(Boolean)
                        .join(" ")
                        .toLowerCase();
                    if (!haystack.includes(term)) return false;
                }
                return true;
            }).sort((a, b) => b.id - a.id);
            const rows = matched.slice(offset, offset + limit).map((key) => {
                const owner = users.get(key.userId);
                return {
                    ...clone(key),
                    ownerUsername: owner ? owner.username : null,
                    ownerPublicId: owner ? owner.publicId : null
                };
            });
            return { keys: rows, total: matched.length };
        },
        async listAuditLogs({ action = "", limit = 20, offset = 0 } = {}) {
            const matched = auditLogs
                .filter((entry) => !action || entry.action === action)
                .sort((a, b) => b.id - a.id);
            const rows = matched.slice(offset, offset + limit).map((entry) => {
                const actor = entry.actorUserId ? users.get(entry.actorUserId) : null;
                return {
                    ...clone(entry),
                    actorUsername: actor ? actor.username : null,
                    actorPublicId: actor ? actor.publicId : null
                };
            });
            return { logs: rows, total: matched.length };
        },
        async ping() {
            return { ok: true, latencyMs: 2 };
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
        accountRateLimitMax: 60,
        accountRateLimitWindowMs: 60000,
        webauthnRpId: "rblx.harrycore.web.id",
        webauthnOrigin: ALLOWED_ORIGIN,
        ...overrides
    };
}

async function createUser(repo, overrides = {}) {
    const username = overrides.username || `user${repo.users.size + 1}`;
    return repo.createUser({
        publicId: overrides.publicId || crypto.randomBytes(8).toString("base64url"),
        username,
        displayName: overrides.displayName || username,
        email: overrides.email || `${username}@example.test`,
        emailVerifiedAt: null,
        passwordHash: overrides.passwordHash || "scrypt$16384$8$1$c2FsdA$aGFzaA",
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

async function createSessionCookie(repo, user, rawToken = crypto.randomBytes(24).toString("base64url")) {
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
    return {
        header: `aae_session=${rawToken}`,
        pair: `aae_session=${rawToken}`,
        rawToken,
        sessionId
    };
}

async function createKeyForUser(repo, user, overrides = {}) {
    const material = generateApiKeyMaterial();
    const key = await repo.createApiKey({
        publicId: material.publicId,
        userId: user.id,
        name: overrides.name || "Test key",
        keyPrefix: material.keyPrefix,
        keyHash: material.keyHash,
        scopes: overrides.scopes || ["roblox:read"],
        rateLimitMax: overrides.rateLimitMax || 60,
        requestCount: 0,
        lastUsedAt: null,
        expiresAt: overrides.expiresAt ?? null,
        revokedAt: overrides.revokedAt ?? null,
        createdAt: new Date()
    });
    return { raw: material.raw, key };
}

async function startIntegratedServer(options = {}) {
    const repo = options.repo || createMemoryRepository();
    const config = options.config || makeAuthConfig();
    const corsOrigins = options.corsOrigins || [ALLOWED_ORIGIN];
    const production = options.production !== false;
    const getClientIp = options.getClientIp || (() => "203.0.113.42");

    const app = express();
    app.use(express.json());

    if (options.strictLimiter) {
        app.use(options.strictLimiter);
    }

    const apiKeyAuth = createApiKeyAuth({
        repository: repo,
        config,
        now: options.now
    });
    app.use("/api/roblox", (req, res, next) => {
        if (req.method === "OPTIONS") return next();
        return apiKeyAuth.resolve(req, res, next);
    });
    app.use("/api/roblox", apiKeyAuth.reject);

    if (options.guard) {
        app.use("/api/roblox", createWorkerGuard({
            blockCfWorkers: options.guard.blockCfWorkers,
            blockedIps: options.guard.blockedIps,
            traceBlockedRequests: false,
            getClientIp: options.guard.getClientIp
        }));
    }

    app.get("/api/roblox/profile/:userId", (req, res) => {
        res.json({ success: true, profile: { id: Number(req.params.userId) } });
    });
    app.post("/api/roblox/user", (req, res) => {
        res.json({ success: true, user: { id: 1 } });
    });
    app.get("/api/roblox/convert/:id/glb", (req, res) => {
        res.json({ success: true, format: "glb" });
    });

    app.use(
        "/api/auth",
        createAuthRouter({
            repository: repo,
            config,
            corsOrigins,
            production,
            getClientIp,
            clientIdentityMode: "none",
            log: () => {}
        })
    );
    app.use(
        "/api/account",
        createAccountRouter({
            repository: repo,
            config,
            corsOrigins,
            production,
            getClientIp,
            clientIdentityMode: "none",
            accountRateLimitMax: options.accountRateLimitMax,
            accountRateLimitWindowMs: options.accountRateLimitWindowMs,
            now: options.now,
            log: () => {}
        })
    );
    app.get(
        "/api/users/:username",
        createPublicUserHandler({ repository: repo, config, log: () => {} })
    );

    const runtime = options.runtime || {
        profileService: { stats: () => ({ entries: 4, ttlMs: 90000, maxEntries: 200 }) },
        conversionPool: { stats: () => ({ size: 2, workers: 2, idle: 1, active: 1, queued: 0, closed: false }) },
        queues: () => ({
            conversion: { active: 0, queued: 0, maxConcurrent: 2 },
            parts: { active: 0, queued: 0, maxConcurrent: 2 },
            downloads: { active: 0, queued: 0, maxConcurrent: 2 }
        })
    };

    app.use(
        "/api/admin",
        createAdminRouter({
            repository: repo,
            config,
            corsOrigins,
            production,
            now: options.now,
            log: () => {},
            runtime
        })
    );

    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    return {
        base,
        repo,
        server,
        close: () => new Promise((resolve) => server.close(resolve))
    };
}

async function sendJson(base, method, pathName, body, { cookie, origin = ALLOWED_ORIGIN, headers = {} } = {}) {
    const requestHeaders = { "content-type": "application/json", ...headers };
    if (cookie) requestHeaders.cookie = cookie;
    if (origin !== undefined) requestHeaders.origin = origin;
    return fetch(`${base}${pathName}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
}

function getSetCookie(res) {
    if (typeof res.headers.getSetCookie === "function") {
        return res.headers.getSetCookie();
    }
    const single = res.headers.get("set-cookie");
    return single ? [single] : [];
}

function cookieFrom(res, name = "aae_session") {
    const header = getSetCookie(res).find((value) => value.startsWith(`${name}=`));
    assert.ok(header, "expected session cookie");
    return {
        header,
        pair: header.split(";")[0],
        rawToken: header.split(";")[0].slice(name.length + 1)
    };
}

// ---------------------------------------------------------------------------
// Rate limit split
// ---------------------------------------------------------------------------

test("rate limit split: generous account prefs limiter while login/register/password stay strict", async (t) => {
    const makeStrictLimiter = () => createFixedWindowLimiter({
        max: 10,
        windowMs: 60000,
        keyFn: () => "203.0.113.42",
        skip: (req) => !isStrictAuthRequest(req),
        onLimit: () => ({
            status: 429,
            body: { success: false, code: "auth_rate_limited", message: "Too many auth attempts." }
        })
    });

    const srv = await startIntegratedServer({ strictLimiter: makeStrictLimiter() });
    t.after(() => srv.close());

    // Register counts as one strict request.
    const reg = await sendJson(srv.base, "POST", "/api/auth/register", {
        username: "ratelimit_user",
        email: "ratelimit@example.test",
        password: "correct-horse-battery",
        displayName: "Rate User"
    });
    assert.equal(reg.status, 201);
    const cookie = cookieFrom(reg);

    // 11 sequential authenticated prefs writes must all succeed (generous limiter).
    for (let i = 0; i < 11; i += 1) {
        const res = await sendJson(srv.base, "PUT", "/api/account/prefs", {
            theme: i % 2 === 0 ? "dark" : "light"
        }, { cookie: cookie.pair });
        assert.equal(res.status, 200, `prefs write ${i + 1} should not be rate limited`);
    }

    // Strict limiter still caps login at 10 total strict requests (1 used by register).
    for (let i = 0; i < 9; i += 1) {
        const res = await sendJson(srv.base, "POST", "/api/auth/login", {
            identifier: "ratelimit_user",
            password: "wrong-password"
        });
        assert.equal(res.status, 401);
    }
    const over = await sendJson(srv.base, "POST", "/api/auth/login", {
        identifier: "ratelimit_user",
        password: "wrong-password"
    });
    assert.equal(over.status, 429);
    const overBody = await over.json();
    assert.equal(overBody.code, "auth_rate_limited");

    // Fresh app: password change is covered by the strict limiter.
    const pwdSrv = await startIntegratedServer({ strictLimiter: makeStrictLimiter() });
    t.after(() => pwdSrv.close());
    const pwdReg = await sendJson(pwdSrv.base, "POST", "/api/auth/register", {
        username: "pwd_user",
        email: "pwd@example.test",
        password: "correct-horse-battery"
    });
    assert.equal(pwdReg.status, 201);
    const pwdCookie = cookieFrom(pwdReg);
    for (let i = 0; i < 9; i += 1) {
        const res = await sendJson(pwdSrv.base, "POST", "/api/account/password", {
            currentPassword: "wrong-password",
            newPassword: "new-password-123"
        }, { cookie: pwdCookie.pair });
        assert.notEqual(res.status, 429);
    }
    const pwdOver = await sendJson(pwdSrv.base, "POST", "/api/account/password", {
        currentPassword: "wrong-password",
        newPassword: "new-password-123"
    }, { cookie: pwdCookie.pair });
    assert.equal(pwdOver.status, 429);

    // Fresh app: register itself caps at 10.
    const regSrv = await startIntegratedServer({ strictLimiter: makeStrictLimiter() });
    t.after(() => regSrv.close());
    for (let i = 0; i < 10; i += 1) {
        const res = await sendJson(regSrv.base, "POST", "/api/auth/register", {
            username: "x",
            email: "bad",
            password: "short"
        });
        assert.equal(res.status, 400);
    }
    const regOver = await sendJson(regSrv.base, "POST", "/api/auth/register", {
        username: "x",
        email: "bad",
        password: "short"
    });
    assert.equal(regOver.status, 429);
});

// ---------------------------------------------------------------------------
// API key lifecycle
// ---------------------------------------------------------------------------

test("API keys: raw returned once, hash-only storage, validation, cap, cross-user revoke, audit", async (t) => {
    const srv = await startIntegratedServer();
    t.after(() => srv.close());

    const user1 = await createUser(srv.repo, { username: "key_owner" });
    const user2 = await createUser(srv.repo, { username: "other_user" });
    const cookie1 = await createSessionCookie(srv.repo, user1);
    const cookie2 = await createSessionCookie(srv.repo, user2);

    const created = await sendJson(srv.base, "POST", "/api/account/api-keys", {
        name: "CI key",
        expiresInDays: 30
    }, { cookie: cookie1.pair });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    assert.equal(createdBody.success, true);
    assert.match(createdBody.apiKey, /^aae_live_[A-Za-z0-9_-]+$/);
    assert.ok(createdBody.apiKey.startsWith(API_KEY_PREFIX));
    assert.equal(createdBody.key.keyHash, undefined);
    assert.equal(createdBody.key.publicId, createdBody.key.publicId);
    assert.equal(JSON.stringify(createdBody).includes("keyHash"), false);
    assert.equal(createdBody.key.scopes.includes("roblox:read"), true);
    assert.equal(createdBody.key.rateLimitMax, 60);
    assert.ok(createdBody.key.expiresAt);

    // Stored record has only hash + prefix, never the raw key.
    const stored = [...srv.repo.apiKeys.values()].find((key) => key.publicId === createdBody.key.publicId);
    assert.equal(stored.keyHash, hashApiKey(createdBody.apiKey));
    assert.notEqual(stored.keyHash, createdBody.apiKey);
    assert.equal(stored.keyPrefix, createdBody.apiKey.slice(0, 13));
    assert.equal(JSON.stringify(stored).includes(createdBody.apiKey), false);

    const listed = await fetch(`${srv.base}/api/account/api-keys`, {
        headers: { cookie: cookie1.pair }
    });
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.equal(listedBody.success, true);
    assert.equal(listedBody.keys.length, 1);
    assert.equal(listedBody.keys[0].keyHash, undefined);
    assert.equal(listedBody.keys[0].publicId, createdBody.key.publicId);

    // Validation.
    for (const payload of [
        { name: "" },
        { name: "x".repeat(65) },
        { name: "ok", expiresInDays: 0 },
        { name: "ok", expiresInDays: 366 },
        { name: "ok", expiresInDays: 1.5 }
    ]) {
        const res = await sendJson(srv.base, "POST", "/api/account/api-keys", payload, {
            cookie: cookie1.pair
        });
        assert.equal(res.status, 400);
    }

    // Cap at 10 active keys.
    for (let i = 0; i < 9; i += 1) {
        const res = await sendJson(srv.base, "POST", "/api/account/api-keys", {
            name: `Key ${i + 2}`
        }, { cookie: cookie1.pair });
        assert.equal(res.status, 201);
    }
    const overCap = await sendJson(srv.base, "POST", "/api/account/api-keys", {
        name: "Key 11"
    }, { cookie: cookie1.pair });
    assert.equal(overCap.status, 409);
    assert.equal((await overCap.json()).code, "api_key_limit");

    // Cross-user revoke is 404 and leaves the key active.
    const cross = await fetch(
        `${srv.base}/api/account/api-keys/${encodeURIComponent(createdBody.key.publicId)}`,
        { method: "DELETE", headers: { cookie: cookie2.pair, origin: ALLOWED_ORIGIN } }
    );
    assert.equal(cross.status, 404);
    assert.equal(stored.revokedAt, null);

    // Owner revoke succeeds and writes audit logs.
    const revoke = await fetch(
        `${srv.base}/api/account/api-keys/${encodeURIComponent(createdBody.key.publicId)}`,
        { method: "DELETE", headers: { cookie: cookie1.pair, origin: ALLOWED_ORIGIN } }
    );
    assert.equal(revoke.status, 200);
    assert.ok(stored.revokedAt);

    const createdAudits = srv.repo.auditLogs.filter((entry) => entry.action === "api_key_created");
    assert.equal(createdAudits.length, 10);
    const revokedAudits = srv.repo.auditLogs.filter((entry) => entry.action === "api_key_revoked");
    assert.equal(revokedAudits.length, 1);
    assert.equal(revokedAudits[0].targetId, createdBody.key.publicId);
});

// ---------------------------------------------------------------------------
// API keys on /api/roblox/* and route separation
// ---------------------------------------------------------------------------

test("API keys on /api/roblox/*: guest open, invalid/revoked/expired/suspended/scopeless 401, usage and per-key limit", async (t) => {
    const srv = await startIntegratedServer();
    t.after(() => srv.close());

    const owner = await createUser(srv.repo, { username: "api_owner" });
    const { raw: validRaw } = await createKeyForUser(srv.repo, owner, { name: "valid" });
    const { raw: xKeyRaw } = await createKeyForUser(srv.repo, owner, { name: "xkey" });
    const { raw: revokedRaw } = await createKeyForUser(srv.repo, owner, {
        name: "revoked",
        revokedAt: new Date()
    });
    const { raw: expiredRaw } = await createKeyForUser(srv.repo, owner, {
        name: "expired",
        expiresAt: new Date(Date.now() - 60000)
    });
    const { raw: wrongScopeRaw } = await createKeyForUser(srv.repo, owner, {
        name: "scope",
        scopes: ["other:scope"]
    });
    const suspended = await createUser(srv.repo, { username: "suspended_owner", status: "suspended" });
    const { raw: suspendedRaw } = await createKeyForUser(srv.repo, suspended, { name: "suspended" });
    const limited = await createUser(srv.repo, { username: "limited_owner" });
    const { raw: limitedRaw } = await createKeyForUser(srv.repo, limited, {
        name: "limited",
        rateLimitMax: 2
    });
    const { raw: otherLimitedRaw } = await createKeyForUser(srv.repo, limited, {
        name: "other",
        rateLimitMax: 5
    });

    // Guest access stays open with no key.
    const guest = await fetch(`${srv.base}/api/roblox/profile/156`);
    assert.equal(guest.status, 200);

    // Invalid keys fail closed with 401, never guest fallback.
    for (const headers of [
        { authorization: "Bearer aae_live_not_a_real_key" },
        { "x-api-key": "aae_live_not_a_real_key" },
        { authorization: "Bearer not-even-a-key" }
    ]) {
        const res = await fetch(`${srv.base}/api/roblox/profile/156`, { headers });
        assert.equal(res.status, 401);
        assert.equal((await res.json()).code, "invalid_api_key");
    }

    // Valid key works via both header styles and updates usage best-effort.
    const viaBearer = await fetch(`${srv.base}/api/roblox/profile/156`, {
        headers: { authorization: `Bearer ${validRaw}` }
    });
    assert.equal(viaBearer.status, 200);
    const viaX = await fetch(`${srv.base}/api/roblox/user`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-api-key": xKeyRaw
        },
        body: JSON.stringify({ username: "builderman" })
    });
    assert.equal(viaX.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const usedValid = [...srv.repo.apiKeys.values()].find(
        (key) => key.keyHash === hashApiKey(validRaw)
    );
    assert.equal(usedValid.requestCount, 1);
    assert.ok(usedValid.lastUsedAt);

    // Revoked, expired, suspended owner, and wrong scope all 401.
    for (const raw of [revokedRaw, expiredRaw, suspendedRaw, wrongScopeRaw]) {
        const res = await fetch(`${srv.base}/api/roblox/profile/156`, {
            headers: { authorization: `Bearer ${raw}` }
        });
        assert.equal(res.status, 401, "key should be rejected");
        assert.equal((await res.json()).code, "invalid_api_key");
    }

    // Per-key rate limit: 2 allowed, third 429; another key is unaffected.
    for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${srv.base}/api/roblox/profile/156`, {
            headers: { authorization: `Bearer ${limitedRaw}` }
        });
        assert.equal(res.status, 200);
    }
    const limitedOut = await fetch(`${srv.base}/api/roblox/profile/156`, {
        headers: { authorization: `Bearer ${limitedRaw}` }
    });
    assert.equal(limitedOut.status, 429);
    assert.equal((await limitedOut.json()).code, "api_key_rate_limited");
    assert.ok(limitedOut.headers.get("retry-after"));

    const otherStillOk = await fetch(`${srv.base}/api/roblox/profile/156`, {
        headers: { authorization: `Bearer ${otherLimitedRaw}` }
    });
    assert.equal(otherStillOk.status, 200);

    // API keys never authenticate account/admin/auth session routes.
    const accountWithKey = await fetch(`${srv.base}/api/account/prefs`, {
        headers: { authorization: `Bearer ${validRaw}` }
    });
    assert.equal(accountWithKey.status, 401);
    const adminWithKey = await fetch(`${srv.base}/api/admin/users`, {
        headers: { authorization: `Bearer ${validRaw}` }
    });
    assert.equal(adminWithKey.status, 401);
    const meWithKey = await fetch(`${srv.base}/api/auth/me`, {
        headers: { authorization: `Bearer ${validRaw}` }
    });
    assert.equal(meWithKey.status, 200);
    assert.equal((await meWithKey.json()).authenticated, false);

    // A valid key on admin with a normal session is still 403 (session role rules).
    const normalCookie = await createSessionCookie(srv.repo, owner);
    const adminAsUser = await fetch(`${srv.base}/api/admin/users`, {
        headers: {
            cookie: normalCookie.pair,
            authorization: `Bearer ${validRaw}`
        }
    });
    assert.equal(adminAsUser.status, 403);
});

test("worker guard: valid API key bypasses BLOCK_CF_WORKERS but never BLOCKED_IPS; invalid key cannot bypass", async (t) => {
    const srv = await startIntegratedServer({
        guard: {
            blockCfWorkers: true,
            blockedIps: "198.51.100.7",
            getClientIp: (req) => req.headers["x-test-ip"] || "203.0.113.9"
        }
    });
    t.after(() => srv.close());

    const owner = await createUser(srv.repo, { username: "guard_owner" });
    const { raw: validRaw } = await createKeyForUser(srv.repo, owner);

    const guestWorker = await fetch(`${srv.base}/api/roblox/profile/156`, {
        headers: { "cf-worker": "1" }
    });
    assert.equal(guestWorker.status, 403);

    const validWorker = await fetch(`${srv.base}/api/roblox/profile/156`, {
        headers: { "cf-worker": "1", authorization: `Bearer ${validRaw}` }
    });
    assert.equal(validWorker.status, 200);

    const invalidWorker = await fetch(`${srv.base}/api/roblox/profile/156`, {
        headers: { "cf-worker": "1", authorization: "Bearer aae_live_invalid" }
    });
    assert.equal(invalidWorker.status, 401);

    const blockedWithValidKey = await fetch(`${srv.base}/api/roblox/profile/156`, {
        headers: {
            "cf-worker": "1",
            "x-test-ip": "198.51.100.7",
            authorization: `Bearer ${validRaw}`
        }
    });
    assert.equal(blockedWithValidKey.status, 403);

    const blockedWithoutWorker = await fetch(`${srv.base}/api/roblox/profile/156`, {
        headers: {
            "x-test-ip": "198.51.100.7",
            authorization: `Bearer ${validRaw}`
        }
    });
    assert.equal(blockedWithoutWorker.status, 403);
});

// ---------------------------------------------------------------------------
// Admin API
// ---------------------------------------------------------------------------

test("Admin RBAC, users, sessions, API keys, audit logs, health, and CSRF", async (t) => {
    const srv = await startIntegratedServer();
    t.after(() => srv.close());

    const admin = await createUser(srv.repo, { username: "admin_user", role: "admin" });
    const normal = await createUser(srv.repo, { username: "normal_user", role: "user" });
    const target = await createUser(srv.repo, { username: "target_user", role: "user" });
    const adminCookie = await createSessionCookie(srv.repo, admin);
    const normalCookie = await createSessionCookie(srv.repo, normal);
    const targetCookie = await createSessionCookie(srv.repo, target);

    // Guest 401, normal user 403, admin 200.
    assert.equal((await fetch(`${srv.base}/api/admin/users`)).status, 401);
    const forbidden = await fetch(`${srv.base}/api/admin/users`, {
        headers: { cookie: normalCookie.pair }
    });
    assert.equal(forbidden.status, 403);
    assert.equal((await forbidden.json()).code, "admin_forbidden");

    const list = await fetch(`${srv.base}/api/admin/users?q=target`, {
        headers: { cookie: adminCookie.pair }
    });
    assert.equal(list.status, 200);
    const listBody = await list.json();
    assert.equal(listBody.success, true);
    assert.equal(listBody.users.length, 1);
    const listedUser = listBody.users[0];
    assert.equal(listedUser.username, "target_user");
    assert.equal(listedUser.passwordHash, undefined);
    assert.equal(listedUser.password_hash, undefined);
    assert.equal(listedUser.activeKeyCount, 0);
    assert.equal(listedUser.activeSessionCount, 1);
    assert.equal("email" in listedUser, true);

    // Self-demote and self-suspend blocked.
    const selfDemote = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/users/${encodeURIComponent(admin.publicId)}`,
        { role: "user" },
        { cookie: adminCookie.pair }
    );
    assert.equal(selfDemote.status, 409);
    assert.equal((await selfDemote.json()).code, "self_action_forbidden");

    const selfSuspend = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/users/${encodeURIComponent(admin.publicId)}`,
        { status: "suspended" },
        { cookie: adminCookie.pair }
    );
    assert.equal(selfSuspend.status, 409);

    // CSRF and content-type guards on mutations.
    const badOrigin = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/users/${encodeURIComponent(target.publicId)}`,
        { role: "admin" },
        { cookie: adminCookie.pair, origin: "https://evil.example" }
    );
    assert.equal(badOrigin.status, 403);
    assert.equal((await badOrigin.json()).code, "csrf_failed");

    const noJson = await fetch(
        `${srv.base}/api/admin/users/${encodeURIComponent(target.publicId)}`,
        {
            method: "PATCH",
            headers: { cookie: adminCookie.pair, origin: ALLOWED_ORIGIN }
        }
    );
    assert.equal(noJson.status, 415);

    // Promote + suspend target; suspension kills target sessions.
    const promote = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/users/${encodeURIComponent(target.publicId)}`,
        { role: "admin" },
        { cookie: adminCookie.pair }
    );
    assert.equal(promote.status, 200);
    assert.equal((await promote.json()).user.role, "admin");

    const suspend = await sendJson(
        srv.base,
        "PATCH",
        `/api/admin/users/${encodeURIComponent(target.publicId)}`,
        { status: "suspended" },
        { cookie: adminCookie.pair }
    );
    assert.equal(suspend.status, 200);
    assert.equal((await suspend.json()).user.status, "suspended");
    assert.equal(
        [...srv.repo.sessions.values()].some((session) => session.userId === target.id),
        false,
        "suspending a user revokes all target sessions"
    );
    const targetAfter = await fetch(`${srv.base}/api/account/prefs`, {
        headers: { cookie: targetCookie.pair }
    });
    assert.equal(targetAfter.status, 401);

    // Force logout writes audit log.
    const revokeSessions = await sendJson(
        srv.base,
        "POST",
        `/api/admin/users/${encodeURIComponent(target.publicId)}/revoke-sessions`,
        {},
        { cookie: adminCookie.pair }
    );
    assert.equal(revokeSessions.status, 200);

    // Global API key list/revoke (never exposes keyHash) + audit.
    const targetKey = await createKeyForUser(srv.repo, target, { name: "target key" });
    const keysRes = await fetch(`${srv.base}/api/admin/api-keys`, {
        headers: { cookie: adminCookie.pair }
    });
    assert.equal(keysRes.status, 200);
    const keysBody = await keysRes.json();
    assert.equal(keysBody.keys.length, 1);
    assert.equal(keysBody.keys[0].ownerUsername, "target_user");
    assert.equal(keysBody.keys[0].keyHash, undefined);
    assert.equal(JSON.stringify(keysBody).includes(targetKey.raw), false);

    const revokeKey = await fetch(
        `${srv.base}/api/admin/api-keys/${encodeURIComponent(targetKey.key.publicId)}`,
        { method: "DELETE", headers: { cookie: adminCookie.pair, origin: ALLOWED_ORIGIN } }
    );
    assert.equal(revokeKey.status, 200);
    assert.ok(
        [...srv.repo.apiKeys.values()].find((key) => key.publicId === targetKey.key.publicId).revokedAt
    );

    // Audit logs: newest-first, actor username, parsed metadata, action filter.
    const logsRes = await fetch(`${srv.base}/api/admin/audit-logs?action=admin_user_updated`, {
        headers: { cookie: adminCookie.pair }
    });
    assert.equal(logsRes.status, 200);
    const logsBody = await logsRes.json();
    assert.ok(logsBody.logs.length >= 2);
    assert.ok(logsBody.logs.every((entry) => entry.action === "admin_user_updated"));
    assert.equal(logsBody.logs[0].actorUsername, "admin_user");
    assert.equal(typeof logsBody.logs[0].metadata, "object");
    assert.equal(logsBody.logs[0].metadata.username, "target_user");
    assert.ok(logsBody.logs[0].id > logsBody.logs[1].id, "newest-first order");

    const actions = srv.repo.auditLogs.map((entry) => entry.action);
    assert.ok(actions.includes("admin_user_updated"));
    assert.ok(actions.includes("admin_sessions_revoked"));
    assert.ok(actions.includes("admin_api_key_revoked"));

    // Health snapshot is non-secret and includes runtime stats.
    const healthRes = await fetch(`${srv.base}/api/admin/health`, {
        headers: { cookie: adminCookie.pair }
    });
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.success, true);
    const health = healthBody.health;
    assert.equal(health.status, "online");
    assert.match(health.version, /^\d+\.\d+\.\d+/);
    assert.equal(health.authEnabled, true);
    assert.equal(health.db.status, "ok");
    assert.equal(health.db.latencyMs, 2);
    assert.ok(health.memory.rssBytes > 0);
    assert.equal(health.workerPool.size, 2);
    assert.equal(health.queues.conversion.maxConcurrent, 2);
    assert.equal(health.profileCache.entries, 4);
    assert.equal(health.profileCache.ttlMs, 90000);
    assert.equal(JSON.stringify(health).includes("password"), false);
    assert.equal(JSON.stringify(health).includes("keyHash"), false);
});

test("worker env allowlist excludes auth, DB, API key, and profile cache env vars", () => {
    for (const key of WORKER_ENV_ALLOWLIST) {
        assert.doesNotMatch(
            key,
            /^(DB_|AUTH_|SESSION_|WEBAUTHN_|API_KEY|PROFILE_|ACCOUNT_RATE_|ROBLOX_API_KEY)/i
        );
    }
    const env = buildWorkerEnv({
        NODE_ENV: "production",
        DB_PASSWORD: "secret",
        AUTH_RATE_LIMIT_MAX: "10",
        ACCOUNT_RATE_LIMIT_MAX: "60",
        PROFILE_CACHE_TTL_MS: "90000",
        ROBLOX_API_KEY: "secret",
        SESSION_COOKIE_NAME: "aae_session"
    });
    assert.deepEqual(env, { NODE_ENV: "production" });
});
