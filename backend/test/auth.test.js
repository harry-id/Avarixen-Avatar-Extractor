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
        async createAuditLog(entry) {
            auditLogs.push({ ...entry });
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
        ["bio", "createdAt", "displayName", "publicId", "robloxUserId", "role", "username"].sort()
    );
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
        t.after(() => pool.end());

        const first = await runMigrations(pool);
        const second = await runMigrations(pool);
        assert.ok(first.newlyApplied.includes("001_init_accounts.sql"));
        assert.deepEqual(second.newlyApplied, []);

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
            prefsJson: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            lastLoginAt: null
        });
        t.after(async () => {
            await pool.execute("DELETE FROM users WHERE username = ?", [username]);
        });

        const foundByUsername = await repo.findUserByUsername(username);
        assert.equal(foundByUsername.publicId, user.publicId);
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
    }
);
