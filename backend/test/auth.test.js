"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const net = require("net");
const path = require("path");
const express = require("express");
const { once } = require("events");

const {
    hashPassword,
    verifyPassword,
    hashSessionToken,
    createAuthRouter,
    createAccountRouter,
    createPublicUserHandler
} = require("../auth");
const { buildWorkerEnv, WORKER_ENV_ALLOWLIST } = require("../worker/conversion-pool");

const BACKEND = path.join(__dirname, "..");
const ALLOWED_ORIGIN = "https://rblx.harrycore.web.id";

// ---------------------------------------------------------------------------
// In-memory repository stub (same interface as backend/db/repository.js)
// ---------------------------------------------------------------------------

function createMemoryRepository() {
    let nextUserId = 1;
    const users = new Map();
    const sessions = new Map();
    const auditLogs = [];

    const findBy = (predicate) => {
        for (const user of users.values()) {
            if (predicate(user)) {
                return { ...user };
            }
        }
        return null;
    };

    return {
        users,
        sessions,
        auditLogs,

        async findUserByUsername(username) {
            return findBy((user) => user.username === username);
        },
        async findUserByEmail(email) {
            return findBy((user) => user.email === email);
        },
        async findUserById(id) {
            const user = users.get(id);
            return user ? { ...user } : null;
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
            const record = { ...user, id: nextUserId++ };
            users.set(record.id, record);
            return { ...record };
        },
        async updateLastLogin(userId, when) {
            const user = users.get(userId);
            if (user) {
                user.lastLoginAt = when;
            }
        },
        async updateUserProfile(userId, profile, when) {
            const user = users.get(userId);
            if (!user) {
                return null;
            }
            user.displayName = profile.displayName;
            user.bio = profile.bio || "";
            user.robloxUserId = profile.robloxUserId ?? null;
            user.updatedAt = when || new Date();
            return { ...user };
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
            if (!user) {
                return null;
            }
            user.prefsJson = prefsJson === undefined ? null : JSON.parse(JSON.stringify(prefsJson));
            user.updatedAt = when || new Date();
            return { ...user };
        },
        async createSession(session) {
            sessions.set(session.id, { ...session });
            return session;
        },
        async findSessionWithUser(sessionId) {
            const session = sessions.get(sessionId);
            if (!session) {
                return null;
            }
            const user = users.get(session.userId);
            if (!user) {
                return null;
            }
            return { session: { ...session }, user: { ...user } };
        },
        async touchSession(sessionId, when) {
            const session = sessions.get(sessionId);
            if (session) {
                session.lastUsedAt = when;
            }
        },
        async deleteSession(sessionId) {
            sessions.delete(sessionId);
        },
        async listSessionsByUserId(userId, now) {
            const threshold = new Date(now || new Date()).getTime();
            return [...sessions.values()]
                .filter((session) => session.userId === userId)
                .filter((session) => new Date(session.expiresAt).getTime() > threshold)
                .map((session) => ({ ...session }));
        },
        async deleteSessionForUser(sessionId, userId) {
            const session = sessions.get(sessionId);
            if (!session || session.userId !== userId) {
                return false;
            }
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
            auditLogs.push({ ...entry });
        },
        async findAuditLogsByActor(actorUserId) {
            return auditLogs
                .filter((entry) => entry.actorUserId === actorUserId)
                .map((entry) => ({ ...entry }));
        }
    };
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
        webauthnRpId: "rblx.harrycore.web.id",
        webauthnOrigin: ALLOWED_ORIGIN,
        ...overrides
    };
}

async function startTestServer(options = {}) {
    const repo = options.repo || createMemoryRepository();
    const config = options.config || makeAuthConfig();
    const corsOrigins = options.corsOrigins || [ALLOWED_ORIGIN];
    const production = options.production !== false;

    const app = express();
    app.use(express.json());
    app.get("/api/health", (req, res) => res.json({ status: "online" }));
    app.use(
        "/api/auth",
        createAuthRouter({
            repository: repo,
            config,
            corsOrigins,
            production,
            getClientIp: () => "203.0.113.42",
            clientIdentityMode: "none"
        })
    );
    app.use(
        "/api/account",
        createAccountRouter({
            repository: repo,
            config,
            corsOrigins,
            production,
            now: options.now
        })
    );
    app.get(
        "/api/users/:username",
        createPublicUserHandler({ repository: repo, config })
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

async function postJson(base, pathName, body, headers = {}) {
    return fetch(`${base}${pathName}`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            ...headers
        },
        body: JSON.stringify(body)
    });
}

function getSetCookie(res) {
    if (typeof res.headers.getSetCookie === "function") {
        return res.headers.getSetCookie();
    }
    const single = res.headers.get("set-cookie");
    return single ? [single] : [];
}

function sessionCookieFrom(res, name = "aae_session") {
    const cookie = getSetCookie(res).find((value) => value.startsWith(`${name}=`));
    assert.ok(cookie, `expected ${name} Set-Cookie header`);
    return {
        header: cookie,
        pair: cookie.split(";")[0],
        value: cookie.split(";")[0].slice(name.length + 1)
    };
}

const VALID_REGISTRATION = {
    username: "demo_user",
    email: "demo@example.com",
    password: "correct-horse-battery",
    displayName: "Demo User"
};

// ---------------------------------------------------------------------------
// Password hashing
// ---------------------------------------------------------------------------

test("scrypt hash/verify round-trip, wrong password, and unique salts", async () => {
    const first = await hashPassword("correct-horse-battery");
    const second = await hashPassword("correct-horse-battery");

    assert.match(first, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    assert.equal(first.split("$").length, 6);
    assert.notEqual(first, second, "each hash uses a fresh random salt");
    assert.notEqual(first.split("$")[4], second.split("$")[4]);

    assert.equal(await verifyPassword("correct-horse-battery", first), true);
    assert.equal(await verifyPassword("wrong-password", first), false);
    assert.equal(await verifyPassword("correct-horse-battery", "not-a-hash"), false);
    assert.equal(await verifyPassword("correct-horse-battery", "scrypt$bad$8$1$a$b"), false);
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

test("register validates username, email, and password", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const invalidPayloads = [
        { ...VALID_REGISTRATION, username: "ab" },
        { ...VALID_REGISTRATION, username: "Bad Name" },
        { ...VALID_REGISTRATION, username: "UPPER!" },
        { ...VALID_REGISTRATION, email: "not-an-email" },
        { ...VALID_REGISTRATION, email: "a@b" },
        { ...VALID_REGISTRATION, password: "short" },
        { ...VALID_REGISTRATION, password: "x".repeat(129) }
    ];

    for (const payload of invalidPayloads) {
        const res = await postJson(srv.base, "/api/auth/register", payload);
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(payload)}`);
        const body = await res.json();
        assert.equal(body.success, false);
        assert.equal(typeof body.message, "string");
    }

    assert.equal(srv.repo.users.size, 0, "no invalid registration creates a user");
});

test("register creates a user + session + audit log and omits password_hash", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const res = await postJson(srv.base, "/api/auth/register", VALID_REGISTRATION);
    assert.equal(res.status, 201);
    const body = await res.json();

    assert.equal(body.success, true);
    assert.equal(body.user.username, "demo_user");
    assert.equal(body.user.displayName, "Demo User");
    assert.equal(body.user.email, "demo@example.com");
    assert.equal(body.user.role, "user");
    assert.equal(body.user.status, "active");
    assert.equal(body.user.passwordHash, undefined);
    assert.equal(body.user.password_hash, undefined);
    assert.equal(body.user.id, undefined);
    assert.ok(!JSON.stringify(body).includes("scrypt$"));
    assert.ok(!JSON.stringify(body).includes("password_hash"));

    const cookie = sessionCookieFrom(res);
    assert.match(cookie.header, /HttpOnly/i);
    assert.match(cookie.header, /SameSite=Lax/i);
    assert.match(cookie.header, /Path=\//i);
    assert.doesNotMatch(cookie.header, /Domain=/i, "session cookie must be host-only");
    assert.doesNotMatch(cookie.header, /;\s*Secure/i, "Secure omitted when COOKIE_SECURE=false");

    // Stored password is a scrypt hash, never the plaintext.
    const stored = [...srv.repo.users.values()][0];
    assert.match(stored.passwordHash, /^scrypt\$/);
    assert.notEqual(stored.passwordHash, VALID_REGISTRATION.password);
    assert.match(stored.publicId, /^[A-Za-z0-9_-]{16}$/);

    // Session row is keyed by the SHA-256 hash of the raw cookie token.
    assert.equal(srv.repo.sessions.size, 1);
    const sessionId = [...srv.repo.sessions.keys()][0];
    assert.match(sessionId, /^[a-f0-9]{64}$/);
    assert.equal(sessionId, hashSessionToken(cookie.value));
    assert.notEqual(sessionId, cookie.value);
    assert.equal(stored.id, [...srv.repo.sessions.values()][0].userId);

    assert.equal(srv.repo.auditLogs.length, 1);
    assert.equal(srv.repo.auditLogs[0].action, "auth.register");
    assert.equal(srv.repo.auditLogs[0].targetType, "user");
});

test("register rejects duplicate username/email with 409 and handles ER_DUP_ENTRY race", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const first = await postJson(srv.base, "/api/auth/register", VALID_REGISTRATION);
    assert.equal(first.status, 201);

    const dupUsername = await postJson(srv.base, "/api/auth/register", {
        ...VALID_REGISTRATION,
        email: "other@example.com"
    });
    assert.equal(dupUsername.status, 409);

    const dupEmail = await postJson(srv.base, "/api/auth/register", {
        ...VALID_REGISTRATION,
        username: "other_user"
    });
    assert.equal(dupEmail.status, 409);

    // Simulate a race: pre-checks miss, INSERT hits the unique constraint.
    const raceRepo = createMemoryRepository();
    const baseCreateUser = raceRepo.createUser.bind(raceRepo);
    raceRepo.createUser = async () => {
        const error = new Error("Duplicate entry");
        error.code = "ER_DUP_ENTRY";
        throw error;
    };
    const raceSrv = await startTestServer({ repo: raceRepo });
    t.after(() => raceSrv.close());
    const raceRes = await postJson(raceSrv.base, "/api/auth/register", VALID_REGISTRATION);
    assert.equal(raceRes.status, 409);
    assert.equal((await raceRes.json()).success, false);
    assert.equal(typeof baseCreateUser, "function");
});

test("COOKIE_SECURE=true adds Secure while keeping host-only attributes", async (t) => {
    const srv = await startTestServer({
        config: makeAuthConfig({ cookieSecure: true })
    });
    t.after(() => srv.close());

    const res = await postJson(srv.base, "/api/auth/register", VALID_REGISTRATION);
    assert.equal(res.status, 201);
    const cookie = sessionCookieFrom(res);
    assert.match(cookie.header, /;\s*Secure/i);
    assert.match(cookie.header, /HttpOnly/i);
    assert.match(cookie.header, /SameSite=Lax/i);
    assert.doesNotMatch(cookie.header, /Domain=/i);
});

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

test("login works via username or email, rejects generic 401 and suspended 403", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const reg = await postJson(srv.base, "/api/auth/register", VALID_REGISTRATION);
    assert.equal(reg.status, 201);

    const byUsername = await postJson(srv.base, "/api/auth/login", {
        identifier: "demo_user",
        password: VALID_REGISTRATION.password
    });
    assert.equal(byUsername.status, 200);
    const usernameBody = await byUsername.json();
    assert.equal(usernameBody.success, true);
    assert.equal(usernameBody.user.username, "demo_user");
    assert.ok(sessionCookieFrom(byUsername));

    const byEmail = await postJson(srv.base, "/api/auth/login", {
        identifier: "DEMO@example.com",
        password: VALID_REGISTRATION.password
    });
    assert.equal(byEmail.status, 200);
    assert.equal((await byEmail.json()).user.username, "demo_user");
    assert.ok(sessionCookieFrom(byEmail));

    const stored = [...srv.repo.users.values()][0];
    assert.ok(stored.lastLoginAt instanceof Date, "last_login_at is updated");

    const unknown = await postJson(srv.base, "/api/auth/login", {
        identifier: "nobody",
        password: "whatever-password"
    });
    assert.equal(unknown.status, 401);
    const unknownBody = await unknown.json();

    const wrongPassword = await postJson(srv.base, "/api/auth/login", {
        identifier: "demo_user",
        password: "definitely-wrong"
    });
    assert.equal(wrongPassword.status, 401);
    const wrongBody = await wrongPassword.json();

    assert.equal(unknownBody.message, wrongBody.message, "generic message for both failures");
    assert.equal(unknownBody.success, false);

    const missing = await postJson(srv.base, "/api/auth/login", {
        identifier: "",
        password: ""
    });
    assert.equal(missing.status, 400);

    stored.status = "suspended";
    const suspended = await postJson(srv.base, "/api/auth/login", {
        identifier: "demo_user",
        password: VALID_REGISTRATION.password
    });
    assert.equal(suspended.status, 403);
    assert.equal((await suspended.json()).success, false);

    // Suspended user cannot log in, but existing session state is invalidated by /me.
    const meSuspended = await fetch(`${srv.base}/api/auth/me`, {
        headers: { cookie: sessionCookieFrom(byUsername).pair }
    });
    assert.equal(meSuspended.status, 200);
    assert.equal((await meSuspended.json()).authenticated, false);
});

// ---------------------------------------------------------------------------
// Sessions: me / logout
// ---------------------------------------------------------------------------

test("me returns authenticated user, logout deletes session and clears cookie", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const anonymous = await fetch(`${srv.base}/api/auth/me`);
    assert.equal(anonymous.status, 200);
    assert.deepEqual(
        { authenticated: (await anonymous.json()).authenticated, user: null },
        { authenticated: false, user: null }
    );

    const reg = await postJson(srv.base, "/api/auth/register", VALID_REGISTRATION);
    const cookie = sessionCookieFrom(reg);
    const sessionId = [...srv.repo.sessions.keys()][0];

    const me = await fetch(`${srv.base}/api/auth/me`, {
        headers: { cookie: cookie.pair }
    });
    assert.equal(me.status, 200);
    const meBody = await me.json();
    assert.equal(meBody.success, true);
    assert.equal(meBody.authenticated, true);
    assert.equal(meBody.user.username, "demo_user");
    assert.equal(meBody.user.passwordHash, undefined);
    assert.equal(meBody.user.password_hash, undefined);

    const logout = await postJson(
        srv.base,
        "/api/auth/logout",
        {},
        { cookie: cookie.pair }
    );
    assert.equal(logout.status, 200);
    assert.equal((await logout.json()).success, true);
    const cleared = sessionCookieFrom(logout);
    assert.match(cleared.header, /Max-Age=0/i);
    assert.match(cleared.header, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/i);
    assert.equal(srv.repo.sessions.size, 0, "session row deleted");
    assert.equal(srv.repo.sessions.has(sessionId), false);

    const afterLogout = await fetch(`${srv.base}/api/auth/me`, {
        headers: { cookie: cookie.pair }
    });
    assert.equal(afterLogout.status, 200);
    assert.equal((await afterLogout.json()).authenticated, false);

    // Expired sessions are rejected and deleted.
    const reg2 = await postJson(srv.base, "/api/auth/register", {
        ...VALID_REGISTRATION,
        username: "expired_user",
        email: "expired@example.com"
    });
    assert.equal(reg2.status, 201);
    const cookie2 = sessionCookieFrom(reg2);
    const session2 = [...srv.repo.sessions.values()].find(
        (s) => s.id === hashSessionToken(cookie2.value)
    );
    session2.expiresAt = new Date(Date.now() - 1000);
    const expiredMe = await fetch(`${srv.base}/api/auth/me`, {
        headers: { cookie: cookie2.pair }
    });
    assert.equal((await expiredMe.json()).authenticated, false);
    assert.equal(srv.repo.sessions.has(session2.id), false);
});

// ---------------------------------------------------------------------------
// Public profile
// ---------------------------------------------------------------------------

test("GET /api/users/:username exposes only strictly public fields", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const reg = await postJson(srv.base, "/api/auth/register", VALID_REGISTRATION);
    assert.equal(reg.status, 201);

    const res = await fetch(`${srv.base}/api/users/demo_user`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.deepEqual(
        Object.keys(body.user).sort(),
        ["avatarUrl", "bio", "createdAt", "displayName", "publicId", "robloxUserId", "role", "username"].sort()
    );
    assert.equal(body.user.avatarUrl, null);
    assert.equal(body.user.username, "demo_user");
    assert.equal(body.user.displayName, "Demo User");
    assert.equal(body.user.email, undefined);
    assert.equal(body.user.passwordHash, undefined);
    assert.equal(body.user.sessions, undefined);
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes("demo@example.com"));
    assert.ok(!raw.includes("scrypt$"));

    const missing = await fetch(`${srv.base}/api/users/no_such_user`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).success, false);
});

// ---------------------------------------------------------------------------
// Disabled auth / CSRF / CORS / worker env
// ---------------------------------------------------------------------------

test("AUTH_ENABLED=false returns 503 on auth routes without affecting /api/health", async (t) => {
    const srv = await startTestServer({
        config: makeAuthConfig({ enabled: false, available: false })
    });
    t.after(() => srv.close());

    const register = await postJson(srv.base, "/api/auth/register", VALID_REGISTRATION);
    assert.equal(register.status, 503);
    const registerBody = await register.json();
    assert.equal(registerBody.success, false);
    assert.equal(registerBody.code, "auth_unavailable");

    const me = await fetch(`${srv.base}/api/auth/me`);
    assert.equal(me.status, 503);

    const login = await postJson(srv.base, "/api/auth/login", {
        identifier: "demo_user",
        password: "whatever-password"
    });
    assert.equal(login.status, 503);

    const publicProfile = await fetch(`${srv.base}/api/users/demo_user`);
    assert.equal(publicProfile.status, 503);

    const health = await fetch(`${srv.base}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "online");
});

test("CSRF guard rejects disallowed Origin on state-changing auth routes", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const blocked = await postJson(
        srv.base,
        "/api/auth/register",
        VALID_REGISTRATION,
        { origin: "https://evil.example" }
    );
    assert.equal(blocked.status, 403);
    assert.equal((await blocked.json()).code, "csrf_failed");

    const allowed = await postJson(
        srv.base,
        "/api/auth/register",
        VALID_REGISTRATION,
        { origin: ALLOWED_ORIGIN }
    );
    assert.equal(allowed.status, 201);
});

test("worker env allowlist excludes DB_*, SESSION_*, and WEBAUTHN_* variables", () => {
    const env = buildWorkerEnv({
        DB_HOST: "db.internal",
        DB_PORT: "3306",
        DB_NAME: "avarixen",
        DB_USER: "avarixen",
        DB_PASSWORD: "super-secret",
        DB_SSL: "true",
        DB_POOL_SIZE: "5",
        SESSION_TTL_DAYS: "30",
        SESSION_COOKIE_NAME: "aae_session",
        WEBAUTHN_RP_ID: "rblx.harrycore.web.id",
        WEBAUTHN_ORIGIN: "https://rblx.harrycore.web.id",
        ROBLOX_API_KEY: "roblox-secret",
        MAX_OBJ_BYTES: "1024"
    });

    for (const key of [
        "DB_HOST",
        "DB_PORT",
        "DB_NAME",
        "DB_USER",
        "DB_PASSWORD",
        "DB_SSL",
        "DB_POOL_SIZE",
        "SESSION_TTL_DAYS",
        "SESSION_COOKIE_NAME",
        "WEBAUTHN_RP_ID",
        "WEBAUTHN_ORIGIN",
        "ROBLOX_API_KEY"
    ]) {
        assert.equal(env[key], undefined, `${key} must not reach conversion workers`);
    }
    assert.equal(env.MAX_OBJ_BYTES, "1024");
    assert.equal(
        WORKER_ENV_ALLOWLIST.some((key) => /^(DB_|SESSION_|WEBAUTHN_)/.test(key)),
        false
    );
});

// ---------------------------------------------------------------------------
// Server integration: real server.js with AUTH_ENABLED=false and CORS credentials
// ---------------------------------------------------------------------------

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
            const res = await fetch(`http://127.0.0.1:${port}/api/health`);
            if (res.status === 200) {
                return true;
            }
        } catch {
            // not ready yet
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
}

test("server.js with AUTH_ENABLED=false serves 503 auth routes, health, and exact credentialed CORS", async (t) => {
    const port = await getFreePort();
    const child = spawn(process.execPath, ["server.js"], {
        cwd: BACKEND,
        env: {
            ...process.env,
            NODE_ENV: "production",
            HOST: "127.0.0.1",
            PORT: String(port),
            CORS_ORIGINS: ALLOWED_ORIGIN,
            TRUST_PROXY: "false",
            AUTH_ENABLED: "false",
            RATE_LIMIT_MAX: "100000",
            AUTH_RATE_LIMIT_MAX: "100000",
            LOG_REQUESTS: "false",
            AAE_LOG_FILE: "false"
        },
        stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    t.after(() => {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
        }
    });

    assert.ok(await waitForHealth(port), `server did not start: ${stderr.slice(-800)}`);
    const base = `http://127.0.0.1:${port}`;

    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);

    const me = await fetch(`${base}/api/auth/me`);
    assert.equal(me.status, 503);
    assert.equal((await me.json()).code, "auth_unavailable");

    const allowed = await fetch(`${base}/api/health`, {
        headers: { origin: ALLOWED_ORIGIN }
    });
    assert.equal(allowed.headers.get("access-control-allow-origin"), ALLOWED_ORIGIN);
    assert.equal(allowed.headers.get("access-control-allow-credentials"), "true");

    const disallowed = await fetch(`${base}/api/health`, {
        headers: { origin: "https://evil.example" }
    });
    assert.notEqual(
        disallowed.headers.get("access-control-allow-origin"),
        "https://evil.example"
    );
    assert.notEqual(disallowed.headers.get("access-control-allow-origin"), "*");
});

// ---------------------------------------------------------------------------
// Optional live MySQL integration (skipped unless TEST_DB_URL is set)
// ---------------------------------------------------------------------------

test(
    "live MySQL repository + migrations round-trip",
    { skip: !process.env.TEST_DB_URL && "set TEST_DB_URL to run live MySQL tests" },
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
        let createdPublicId = null;

        // Single cleanup hook: always delete synthetic rows before closing the
        // pool, regardless of where the test fails.
        t.after(async () => {
            try {
                if (createdUserId) {
                    await pool.execute(
                        "DELETE FROM audit_logs WHERE actor_user_id = ? OR target_id = ?",
                        [createdUserId, createdPublicId]
                    );
                    await pool.execute("DELETE FROM users WHERE id = ?", [createdUserId]);
                }
            } finally {
                await pool.end().catch(() => {});
            }
        });

        const first = await runMigrations(pool);
        const second = await runMigrations(pool);
        assert.deepEqual(second.newlyApplied, [], "second migration run is idempotent");
        assert.ok(
            first.newlyApplied.every((name) => /^\d+_.+\.sql$/i.test(name)),
            "first run only reports valid migration filenames"
        );

        const [tables] = await pool.query("SHOW TABLES");
        const tableNames = tables.map((row) => Object.values(row)[0]);
        for (const table of [
            "schema_migrations",
            "users",
            "sessions",
            "audit_logs",
            "user_api_keys",
            "user_passkeys",
            "oauth_accounts",
            "auth_challenges"
        ]) {
            assert.ok(tableNames.includes(table), `expected table ${table}`);
        }

        const repo = createMysqlRepository(pool);
        const username = `test_${Date.now().toString(36)}`;
        const email = `${username}@example.test`;
        const user = await repo.createUser({
            publicId: Math.random().toString(36).slice(2, 18),
            username,
            displayName: "Live Test",
            email,
            emailVerifiedAt: null,
            passwordHash: await hashPassword("correct-horse-battery"),
            role: "user",
            status: "active",
            robloxUserId: null,
            bio: "",
            prefsJson: { theme: "dark", accent: "blue" },
            createdAt: new Date(),
            updatedAt: new Date(),
            lastLoginAt: null
        });
        createdUserId = user.id;
        createdPublicId = user.publicId;

        const foundByUsername = await repo.findUserByUsername(username);
        assert.equal(foundByUsername.publicId, user.publicId);
        assert.deepEqual(foundByUsername.prefsJson, { theme: "dark", accent: "blue" });
        const foundByEmail = await repo.findUserByEmail(email);
        assert.equal(foundByEmail.id, user.id);

        const sessionId = "a".repeat(64);
        await repo.createSession({
            id: sessionId,
            userId: user.id,
            userAgent: "test-agent",
            ipPrefix: "203.0.113.0/24",
            expiresAt: new Date(Date.now() + 60000),
            lastUsedAt: new Date(),
            createdAt: new Date()
        });
        const joined = await repo.findSessionWithUser(sessionId);
        assert.equal(joined.user.username, username);
        await repo.deleteSession(sessionId);
        await repo.createAuditLog({
            actorUserId: user.id,
            targetType: "user",
            targetId: user.publicId,
            action: "test.live",
            metadata: { ok: true },
            createdAt: new Date()
        });
        const logs = await repo.findAuditLogsByActor(user.id);
        assert.equal(logs.length, 1);
        assert.deepEqual(logs[0].metadata, { ok: true });

        // 002_api_keys.sql + API key repository round-trip (cleanup cascades
        // from the synthetic user delete in t.after).
        const rawKey = `aae_live_${"z".repeat(43)}`;
        const keyHash = require("crypto").createHash("sha256").update(rawKey).digest("hex");
        const apiKey = await repo.createApiKey({
            publicId: `livekey_${Date.now().toString(36)}`,
            userId: user.id,
            name: "live test key",
            keyPrefix: rawKey.slice(0, 13),
            keyHash,
            scopes: ["roblox:read"],
            rateLimitMax: 60,
            requestCount: 0,
            lastUsedAt: null,
            expiresAt: null,
            revokedAt: null,
            createdAt: new Date()
        });
        assert.deepEqual(apiKey.scopes, ["roblox:read"]);
        const foundKey = await repo.findApiKeyByHash(keyHash);
        assert.equal(foundKey.publicId, apiKey.publicId);
        assert.equal(foundKey.keyHash, keyHash);
        const revoked = await repo.revokeApiKeyByPublicId(apiKey.publicId, new Date());
        assert.equal(revoked, true);

        // 003_passkeys_oauth.sql repository round-trip (user delete cascades).
        const passkey = await repo.createPasskey({
            publicId: `livepk_${Date.now().toString(36)}`.slice(0, 24),
            userId: user.id,
            credentialId: `livecred_${Date.now().toString(36)}`,
            publicKey: Buffer.from([1, 2, 3]),
            counter: 0,
            deviceType: "singleDevice",
            backedUp: false,
            transports: ["internal"],
            label: "Live key",
            lastUsedAt: null,
            createdAt: new Date()
        });
        assert.equal(passkey.label, "Live key");
        assert.deepEqual(passkey.transports, ["internal"]);
        assert.deepEqual([...passkey.publicKey], [1, 2, 3]);

        const oauth = await repo.createOauthAccount({
            userId: user.id,
            provider: "discord",
            providerUserId: `live-discord-${Date.now().toString(36)}`,
            providerUsername: "live_discord",
            createdAt: new Date()
        });
        assert.equal(oauth.provider, "discord");
        const foundOauth = await repo.findOauthAccountByProvider(
            "discord",
            oauth.providerUserId
        );
        assert.equal(foundOauth.userId, user.id);

        const challengeId = "c".repeat(64);
        await repo.createChallenge({
            id: challengeId,
            userId: user.id,
            kind: "webauthn_auth",
            payload: { challenge: "abc" },
            expiresAt: new Date(Date.now() + 60_000),
            createdAt: new Date()
        });
        const consumed = await repo.consumeChallenge(challengeId, "webauthn_auth", new Date());
        assert.deepEqual(consumed.payload, { challenge: "abc" });
        const consumedAgain = await repo.consumeChallenge(challengeId, "webauthn_auth", new Date());
        assert.equal(consumedAgain, null);
    }
);

// ---------------------------------------------------------------------------
// Account profile, security, sessions, and preferences endpoints
// ---------------------------------------------------------------------------

async function registerAndCookie(base, overrides = {}) {
    const res = await postJson(base, "/api/auth/register", {
        username: "account_user",
        email: "account@example.com",
        password: "correct-horse-battery",
        displayName: "Account User",
        ...overrides
    });
    assert.equal(res.status, 201);
    return sessionCookieFrom(res);
}

async function sendJson(base, method, pathName, body, { cookie, origin = ALLOWED_ORIGIN, headers = {} } = {}) {
    const requestHeaders = {
        "content-type": "application/json",
        ...headers
    };
    if (cookie) requestHeaders.cookie = cookie;
    if (origin !== undefined) requestHeaders.origin = origin;
    return fetch(`${base}${pathName}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
}

test("account routes require a valid session and JSON content-type on mutations", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const unauth = await fetch(`${srv.base}/api/account/prefs`);
    assert.equal(unauth.status, 401);
    assert.equal((await unauth.json()).code, "auth_required");

    const cookie = await registerAndCookie(srv.base);

    const noType = await fetch(`${srv.base}/api/account/profile`, {
        method: "PATCH",
        headers: { cookie: cookie.pair, origin: ALLOWED_ORIGIN }
    });
    assert.equal(noType.status, 415);
    assert.equal((await noType.json()).code, "unsupported_media_type");

    const textType = await fetch(`${srv.base}/api/account/profile`, {
        method: "PATCH",
        headers: {
            cookie: cookie.pair,
            origin: ALLOWED_ORIGIN,
            "content-type": "text/plain"
        },
        body: "{}"
    });
    assert.equal(textType.status, 415);

    const arrayBody = await sendJson(srv.base, "PATCH", "/api/account/profile", [], { cookie: cookie.pair });
    assert.equal(arrayBody.status, 400);

    const badOrigin = await sendJson(
        srv.base,
        "PATCH",
        "/api/account/profile",
        { displayName: "Nope" },
        { cookie: cookie.pair, origin: "https://evil.example" }
    );
    assert.equal(badOrigin.status, 403);
    assert.equal((await badOrigin.json()).code, "csrf_failed");
});

test("PATCH /api/account/profile validates fields, updates user, and writes audit log", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const cookie = await registerAndCookie(srv.base);

    const invalidCases = [
        { displayName: "" },
        { displayName: "   " },
        { displayName: "x".repeat(49) },
        { bio: "x".repeat(281) },
        { robloxUserId: "abc" },
        { robloxUserId: "-123" },
        { robloxUserId: "18446744073709551616" },
        { robloxUserId: 1.5 },
        {}
    ];
    for (const body of invalidCases) {
        const res = await sendJson(srv.base, "PATCH", "/api/account/profile", body, { cookie: cookie.pair });
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    }

    const res = await sendJson(srv.base, "PATCH", "/api/account/profile", {
        displayName: "  New Display  ",
        bio: "  New bio text  ",
        robloxUserId: "4437958744"
    }, { cookie: cookie.pair });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.user.displayName, "New Display");
    assert.equal(body.user.bio, "New bio text");
    assert.equal(body.user.robloxUserId, "4437958744");
    assert.equal(body.user.passwordHash, undefined);

    const stored = [...srv.repo.users.values()][0];
    assert.equal(stored.displayName, "New Display");
    assert.equal(stored.bio, "New bio text");
    assert.equal(stored.robloxUserId, "4437958744");

    const audit = srv.repo.auditLogs.filter((entry) => entry.action === "profile_updated");
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0].metadata.fields.sort(), ["bio", "displayName", "robloxUserId"]);

    const cleared = await sendJson(srv.base, "PATCH", "/api/account/profile", {
        robloxUserId: null
    }, { cookie: cookie.pair });
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).user.robloxUserId, null);

    // snake_case request aliases are accepted too.
    const snake = await sendJson(srv.base, "PATCH", "/api/account/profile", {
        display_name: "Snake Name",
        roblox_user_id: "12345"
    }, { cookie: cookie.pair });
    assert.equal(snake.status, 200);
    const snakeBody = await snake.json();
    assert.equal(snakeBody.user.displayName, "Snake Name");
    assert.equal(snakeBody.user.robloxUserId, "12345");
});

test("POST /api/account/password rejects wrong current password and revokes only other sessions", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const firstCookie = await registerAndCookie(srv.base);
    const login = await postJson(srv.base, "/api/auth/login", {
        identifier: "account_user",
        password: "correct-horse-battery"
    });
    assert.equal(login.status, 200);
    const secondCookie = sessionCookieFrom(login);
    assert.equal(srv.repo.sessions.size, 2);

    const wrong = await sendJson(srv.base, "POST", "/api/account/password", {
        currentPassword: "wrong-password",
        newPassword: "new-horse-battery"
    }, { cookie: firstCookie.pair });
    assert.equal(wrong.status, 401);
    assert.equal((await wrong.json()).code, "invalid_current_password");

    const short = await sendJson(srv.base, "POST", "/api/account/password", {
        currentPassword: "correct-horse-battery",
        newPassword: "short"
    }, { cookie: firstCookie.pair });
    assert.equal(short.status, 400);

    const ok = await sendJson(srv.base, "POST", "/api/account/password", {
        currentPassword: "correct-horse-battery",
        newPassword: "new-horse-battery"
    }, { cookie: firstCookie.pair });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.success, true);
    assert.equal(okBody.revokedSessions, 1);

    assert.equal(srv.repo.sessions.size, 1, "only the current session remains");
    assert.ok(srv.repo.sessions.has(hashSessionToken(firstCookie.value)));

    const meCurrent = await fetch(`${srv.base}/api/auth/me`, {
        headers: { cookie: firstCookie.pair }
    });
    assert.equal((await meCurrent.json()).authenticated, true);

    const meOther = await fetch(`${srv.base}/api/auth/me`, {
        headers: { cookie: secondCookie.pair }
    });
    assert.equal((await meOther.json()).authenticated, false);

    const oldLogin = await postJson(srv.base, "/api/auth/login", {
        identifier: "account_user",
        password: "correct-horse-battery"
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await postJson(srv.base, "/api/auth/login", {
        identifier: "account_user",
        password: "new-horse-battery"
    });
    assert.equal(newLogin.status, 200);

    const audit = srv.repo.auditLogs.filter((entry) => entry.action === "password_changed");
    assert.equal(audit.length, 1);
});

test("GET/DELETE/revoke-others account sessions hide IDs, enforce ownership, and keep current", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const firstCookie = await registerAndCookie(srv.base);
    const login = await fetch(`${srv.base}/api/auth/login`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "user-agent": "second-device-agent"
        },
        body: JSON.stringify({
            identifier: "account_user",
            password: "correct-horse-battery"
        })
    });
    assert.equal(login.status, 200);
    const secondCookie = sessionCookieFrom(login);

    const listRes = await fetch(`${srv.base}/api/account/sessions`, {
        headers: { cookie: firstCookie.pair }
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.success, true);
    assert.equal(listBody.sessions.length, 2);

    for (const session of listBody.sessions) {
        assert.deepEqual(
            Object.keys(session).sort(),
            ["createdAt", "expiresAt", "ipPrefix", "isCurrent", "lastUsedAt", "ref", "userAgent"].sort()
        );
        assert.match(session.ref, /^[a-f0-9]{16}$/);
        assert.equal(session.id, undefined);
    }
    const current = listBody.sessions.find((session) => session.isCurrent);
    const other = listBody.sessions.find((session) => !session.isCurrent);
    assert.ok(current);
    assert.ok(other);
    assert.equal(other.userAgent, "second-device-agent");

    const rawList = JSON.stringify(listBody);
    for (const sessionId of srv.repo.sessions.keys()) {
        assert.ok(!rawList.includes(sessionId), "full session hash must not be exposed");
    }
    assert.ok(!rawList.includes(firstCookie.value));
    assert.ok(!rawList.includes(secondCookie.value));

    // Another user cannot revoke a session ref they do not own.
    const otherUserCookie = await registerAndCookie(srv.base, {
        username: "other_account",
        email: "other@example.com"
    });
    const otherList = await (await fetch(`${srv.base}/api/account/sessions`, {
        headers: { cookie: otherUserCookie.pair }
    })).json();
    const crossRes = await fetch(`${srv.base}/api/account/sessions/${otherList.sessions[0].ref}`, {
        method: "DELETE",
        headers: { cookie: firstCookie.pair, origin: ALLOWED_ORIGIN }
    });
    assert.equal(crossRes.status, 404);
    const otherMe = await fetch(`${srv.base}/api/auth/me`, {
        headers: { cookie: otherUserCookie.pair }
    });
    assert.equal((await otherMe.json()).authenticated, true);

    // Revoke all other sessions: current stays alive, the other dies.
    const revokeOthers = await sendJson(
        srv.base,
        "POST",
        "/api/account/sessions/revoke-others",
        {},
        { cookie: firstCookie.pair }
    );
    assert.equal(revokeOthers.status, 200);
    assert.equal((await revokeOthers.json()).revoked, 1);

    const meCurrent = await fetch(`${srv.base}/api/auth/me`, {
        headers: { cookie: firstCookie.pair }
    });
    assert.equal((await meCurrent.json()).authenticated, true);
    const meOther = await fetch(`${srv.base}/api/auth/me`, {
        headers: { cookie: secondCookie.pair }
    });
    assert.equal((await meOther.json()).authenticated, false);

    // Individual revoke of a newly-created session.
    const login3 = await postJson(srv.base, "/api/auth/login", {
        identifier: "account_user",
        password: "correct-horse-battery"
    });
    assert.equal(login3.status, 200);
    const thirdCookie = sessionCookieFrom(login3);
    const list3 = await (await fetch(`${srv.base}/api/account/sessions`, {
        headers: { cookie: firstCookie.pair }
    })).json();
    const thirdSession = list3.sessions.find((session) => !session.isCurrent);
    assert.ok(thirdSession);

    const deleteRes = await fetch(`${srv.base}/api/account/sessions/${thirdSession.ref}`, {
        method: "DELETE",
        headers: { cookie: firstCookie.pair, origin: ALLOWED_ORIGIN }
    });
    assert.equal(deleteRes.status, 200);
    const meThird = await fetch(`${srv.base}/api/auth/me`, {
        headers: { cookie: thirdCookie.pair }
    });
    assert.equal((await meThird.json()).authenticated, false);

    const unknownDelete = await fetch(`${srv.base}/api/account/sessions/0123456789abcdef`, {
        method: "DELETE",
        headers: { cookie: firstCookie.pair, origin: ALLOWED_ORIGIN }
    });
    assert.equal(unknownDelete.status, 404);
});

test("GET/PUT /api/account/prefs whitelists keys, validates bounds, and strips/rejects unknown keys", async (t) => {
    const srv = await startTestServer();
    t.after(() => srv.close());

    const cookie = await registerAndCookie(srv.base);

    const initial = await fetch(`${srv.base}/api/account/prefs`, {
        headers: { cookie: cookie.pair }
    });
    assert.equal(initial.status, 200);
    assert.deepEqual((await initial.json()).prefs, {});

    const full = {
        theme: "light",
        accent: "violet",
        format: "fbx",
        subdivision: "2",
        rigVersion: "standard",
        bendAllByDefault: true,
        autoRigDefault: false,
        exportName: "{username}_{userId}"
    };
    const putRes = await sendJson(srv.base, "PUT", "/api/account/prefs", full, {
        cookie: cookie.pair
    });
    assert.equal(putRes.status, 200);
    const putBody = await putRes.json();
    assert.equal(putBody.success, true);
    assert.deepEqual(putBody.prefs, full);

    const stored = [...srv.repo.users.values()][0];
    assert.deepEqual(stored.prefsJson, full);

    const partial = await sendJson(srv.base, "PUT", "/api/account/prefs", {
        prefs: {
            theme: "dark",
            subdivision: 3,
            bendAllByDefault: "true",
            autoRigDefault: "false"
        }
    }, { cookie: cookie.pair });
    assert.equal(partial.status, 200);
    const partialBody = await partial.json();
    assert.equal(partialBody.prefs.theme, "dark");
    assert.equal(partialBody.prefs.accent, "violet", "existing valid prefs are preserved");
    assert.equal(partialBody.prefs.subdivision, "3");
    assert.equal(partialBody.prefs.bendAllByDefault, true);
    assert.equal(partialBody.prefs.autoRigDefault, false);

    const unknown = await sendJson(srv.base, "PUT", "/api/account/prefs", {
        theme: "light",
        customApiUrl: "https://evil.example"
    }, { cookie: cookie.pair });
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json()).code, "unknown_pref");

    const localOnly = await sendJson(srv.base, "PUT", "/api/account/prefs", {
        aae_api_base_url: "https://evil.example"
    }, { cookie: cookie.pair });
    assert.equal(localOnly.status, 400);

    const invalidTheme = await sendJson(srv.base, "PUT", "/api/account/prefs", {
        theme: "neon"
    }, { cookie: cookie.pair });
    assert.equal(invalidTheme.status, 400);
    assert.equal((await invalidTheme.json()).code, "invalid_pref");

    const longName = await sendJson(srv.base, "PUT", "/api/account/prefs", {
        exportName: "x".repeat(129)
    }, { cookie: cookie.pair });
    assert.equal(longName.status, 400);

    const noType = await fetch(`${srv.base}/api/account/prefs`, {
        method: "PUT",
        headers: { cookie: cookie.pair, origin: ALLOWED_ORIGIN }
    });
    assert.equal(noType.status, 415);

    // Unknown keys were never persisted.
    const after = await fetch(`${srv.base}/api/account/prefs`, {
        headers: { cookie: cookie.pair }
    });
    const afterBody = await after.json();
    assert.equal(afterBody.prefs.theme, "dark");
    assert.equal(afterBody.prefs.customApiUrl, undefined);
    assert.equal(afterBody.prefs.aae_api_base_url, undefined);

    const audit = srv.repo.auditLogs.filter((entry) => entry.action === "prefs_updated");
    assert.ok(audit.length >= 2);
});
