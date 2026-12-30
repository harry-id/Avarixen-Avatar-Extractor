"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const crypto = require("crypto");
const { once } = require("events");

const {
    createAuthRouter,
    createAccountRouter,
    createPublicUserHandler,
    createProvidersHandler,
    hashSessionToken
} = require("../auth");
const { isStrictAuthRequest } = require("../rate-limit");
const { buildWorkerEnv, WORKER_ENV_ALLOWLIST } = require("../worker/conversion-pool");

const ALLOWED_ORIGIN = "https://rblx.harrycore.web.id";

function clone(value) {
    if (value === undefined || value === null) {
        return value;
    }
    if (Buffer.isBuffer(value)) {
        return Buffer.from(value);
    }
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value);
    }
    if (value instanceof Date) {
        return new Date(value.getTime());
    }
    if (Array.isArray(value)) {
        return value.map(clone);
    }
    if (typeof value === "object") {
        const out = {};
        for (const [key, val] of Object.entries(value)) {
            out[key] = clone(val);
        }
        return out;
    }
    return value;
}

function createMemoryRepository() {
    let nextUserId = 1;
    let nextPasskeyId = 1;
    let nextOauthId = 1;
    let nextAuditId = 1;
    const users = new Map();
    const sessions = new Map();
    const auditLogs = [];
    const passkeys = new Map();
    const oauthAccounts = new Map();
    const challenges = new Map();

    const findBy = (predicate) => {
        for (const user of users.values()) {
            if (predicate(user)) return clone(user);
        }
        return null;
    };
    const findPasskeyBy = (predicate) => {
        for (const passkey of passkeys.values()) {
            if (predicate(passkey)) return clone(passkey);
        }
        return null;
    };
    const findOauthBy = (predicate) => {
        for (const account of oauthAccounts.values()) {
            if (predicate(account)) return clone(account);
        }
        return null;
    };

    const repo = {
        users,
        sessions,
        auditLogs,
        passkeys,
        oauthAccounts,
        challenges,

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
        async createPasskey(passkey) {
            for (const existing of passkeys.values()) {
                if (
                    existing.credentialId === passkey.credentialId ||
                    existing.publicId === passkey.publicId
                ) {
                    const error = new Error("Duplicate entry");
                    error.code = "ER_DUP_ENTRY";
                    throw error;
                }
            }
            const record = { ...clone(passkey), id: nextPasskeyId++ };
            passkeys.set(record.id, record);
            return clone(record);
        },
        async findPasskeyById(id) {
            return passkeys.has(id) ? clone(passkeys.get(id)) : null;
        },
        async findPasskeyByPublicId(publicId) {
            return findPasskeyBy((passkey) => passkey.publicId === publicId);
        },
        async findPasskeyByPublicIdForUser(publicId, userId) {
            return findPasskeyBy(
                (passkey) => passkey.publicId === publicId && passkey.userId === userId
            );
        },
        async findPasskeyByCredentialId(credentialId) {
            return findPasskeyBy((passkey) => passkey.credentialId === credentialId);
        },
        async listPasskeysByUserId(userId) {
            return [...passkeys.values()]
                .filter((passkey) => passkey.userId === userId)
                .sort((a, b) => b.id - a.id)
                .map(clone);
        },
        async countPasskeysByUserId(userId) {
            return [...passkeys.values()].filter((passkey) => passkey.userId === userId).length;
        },
        async updatePasskeyCounter(id, counter, when) {
            const passkey = passkeys.get(id);
            if (passkey) {
                passkey.counter = Number(counter) || 0;
                passkey.lastUsedAt = when || new Date();
            }
        },
        async updatePasskeyLabel(publicId, userId, label) {
            for (const passkey of passkeys.values()) {
                if (passkey.publicId === publicId && passkey.userId === userId) {
                    passkey.label = label;
                    return clone(passkey);
                }
            }
            return null;
        },
        async deletePasskeyForUser(publicId, userId) {
            for (const [id, passkey] of passkeys.entries()) {
                if (passkey.publicId === publicId && passkey.userId === userId) {
                    passkeys.delete(id);
                    return true;
                }
            }
            return false;
        },
        async createOauthAccount(account) {
            for (const existing of oauthAccounts.values()) {
                if (
                    (existing.provider === account.provider &&
                        existing.providerUserId === account.providerUserId) ||
                    (existing.userId === account.userId &&
                        existing.provider === account.provider)
                ) {
                    const error = new Error("Duplicate entry");
                    error.code = "ER_DUP_ENTRY";
                    throw error;
                }
            }
            const record = { ...clone(account), id: nextOauthId++ };
            oauthAccounts.set(record.id, record);
            return clone(record);
        },
        async findOauthAccountByProvider(provider, providerUserId) {
            return findOauthBy(
                (account) => account.provider === provider && account.providerUserId === providerUserId
            );
        },
        async findOauthAccountByUserAndProvider(userId, provider) {
            return findOauthBy(
                (account) => account.userId === userId && account.provider === provider
            );
        },
        async listOauthAccountsByUserId(userId) {
            return [...oauthAccounts.values()]
                .filter((account) => account.userId === userId)
                .sort((a, b) => b.id - a.id)
                .map(clone);
        },
        async countOauthAccountsByUserId(userId) {
            return [...oauthAccounts.values()].filter((account) => account.userId === userId).length;
        },
        async deleteOauthAccountForUser(userId, provider) {
            for (const [id, account] of oauthAccounts.entries()) {
                if (account.userId === userId && account.provider === provider) {
                    oauthAccounts.delete(id);
                    return true;
                }
            }
            return false;
        },
        async createChallenge(challenge) {
            const record = {
                id: challenge.id,
                userId: challenge.userId ?? null,
                kind: challenge.kind,
                payload: clone(challenge.payload ?? null),
                expiresAt: challenge.expiresAt,
                createdAt: challenge.createdAt || new Date()
            };
            challenges.set(record.id, record);
            return clone(record);
        },
        async consumeChallenge(id, kind, now) {
            const challenge = challenges.get(id);
            if (!challenge) return null;
            if (challenge.kind !== kind) return null;
            if (new Date(challenge.expiresAt).getTime() <= new Date(now || new Date()).getTime()) {
                challenges.delete(id);
                return null;
            }
            challenges.delete(id);
            return clone(challenge);
        },
        async deleteExpiredChallenges(now) {
            let removed = 0;
            const threshold = new Date(now || new Date()).getTime();
            for (const [id, challenge] of challenges.entries()) {
                if (new Date(challenge.expiresAt).getTime() <= threshold) {
                    challenges.delete(id);
                    removed += 1;
                }
            }
            return removed;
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
        webauthnEnabled: true,
        webauthnRpName: "Avarixen Avatar Extractor",
        webauthnRpId: "rblx.harrycore.web.id",
        webauthnOrigin: ALLOWED_ORIGIN,
        discordEnabled: false,
        discordClientId: "",
        discordClientSecret: "",
        discordRedirectUri: "",
        ...overrides
    };
}

function makeDiscordConfig(overrides = {}) {
    return makeAuthConfig({
        discordEnabled: true,
        discordClientId: "discord-client-id",
        discordClientSecret: "discord-client-secret",
        discordRedirectUri: "https://api.harrycore.web.id/api/auth/discord/callback",
        ...overrides
    });
}

async function createUser(repo, overrides = {}) {
    const username = overrides.username || `user${repo.users.size + 1}`;
    return repo.createUser({
        publicId: overrides.publicId || crypto.randomBytes(8).toString("base64url"),
        username,
        displayName: overrides.displayName || username,
        email: overrides.email || `${username}@example.test`,
        emailVerifiedAt: null,
        passwordHash: overrides.passwordHash === undefined ? "scrypt$16384$8$1$c2FsdA$aGFzaA" : overrides.passwordHash,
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

async function createSessionCookie(repo, user) {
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
    return {
        header: `aae_session=${rawToken}`,
        pair: `aae_session=${rawToken}`,
        rawToken,
        sessionId
    };
}

function createWebAuthnStub() {
    let challengeCounter = 0;
    const calls = {
        registrationOptions: [],
        registrationVerify: [],
        authenticationOptions: [],
        authenticationVerify: []
    };
    const state = {
        failRegistration: false,
        failAuthentication: false,
        registrationResult: null,
        authenticationResult: null,
        nextCredential: {
            id: "cred-1",
            publicKey: new Uint8Array([1, 2, 3, 4]),
            counter: 0,
            transports: ["internal"]
        },
        nextCounter: 1
    };

    const lib = {
        async generateRegistrationOptions(options) {
            calls.registrationOptions.push(clone({ ...options, userID: Buffer.from(options.userID) }));
            challengeCounter += 1;
            return {
                challenge: `regChallenge${challengeCounter}`,
                rp: { name: options.rpName, id: options.rpID },
                user: {
                    id: Buffer.from(options.userID).toString("base64url"),
                    name: options.userName,
                    displayName: options.userDisplayName
                },
                pubKeyCredParams: [{ alg: -7, type: "public-key" }],
                excludeCredentials: options.excludeCredentials || []
            };
        },
        async verifyRegistrationResponse(options) {
            calls.registrationVerify.push(options);
            if (state.failRegistration) {
                throw new Error("wrong origin or RP");
            }
            if (state.registrationResult) {
                return state.registrationResult;
            }
            return {
                verified: true,
                registrationInfo: {
                    credential: clone(state.nextCredential),
                    credentialDeviceType: "multiDevice",
                    credentialBackedUp: true
                }
            };
        },
        async generateAuthenticationOptions(options) {
            calls.authenticationOptions.push(options);
            challengeCounter += 1;
            return {
                challenge: `authChallenge${challengeCounter}`,
                rpId: options.rpID,
                ...(options.allowCredentials ? { allowCredentials: options.allowCredentials } : {})
            };
        },
        async verifyAuthenticationResponse(options) {
            calls.authenticationVerify.push(options);
            if (state.failAuthentication) {
                throw new Error("wrong origin or RP");
            }
            if (state.authenticationResult) {
                return state.authenticationResult;
            }
            return {
                verified: true,
                authenticationInfo: {
                    newCounter: state.nextCounter,
                    credentialDeviceType: "multiDevice",
                    credentialBackedUp: true,
                    credentialID: options.credential.id
                }
            };
        }
    };

    return { lib, calls, state };
}

function webauthnResponse({
    challenge,
    type = "webauthn.create",
    credentialId = "cred-1",
    assertion = false
}) {
    const clientDataJSON = Buffer.from(JSON.stringify({
        type,
        challenge,
        origin: ALLOWED_ORIGIN
    })).toString("base64url");
    if (assertion) {
        return {
            id: credentialId,
            rawId: credentialId,
            type: "public-key",
            clientExtensionResults: {},
            response: {
                clientDataJSON,
                authenticatorData: "AA",
                signature: "sig",
                userHandle: "dXNlcg"
            }
        };
    }
    return {
        id: credentialId,
        rawId: credentialId,
        type: "public-key",
        clientExtensionResults: {},
        response: {
            clientDataJSON,
            attestationObject: "att",
            transports: ["internal"]
        }
    };
}

async function startTestServer(options = {}) {
    const repo = options.repo || createMemoryRepository();
    const config = options.config || makeAuthConfig();
    const corsOrigins = [ALLOWED_ORIGIN];
    const getClientIp = () => "203.0.113.42";
    const webauthn = options.webauthn;
    const fetchImpl = options.fetch;
    const frontendOrigin = options.frontendOrigin || ALLOWED_ORIGIN;

    const app = express();
    app.use(express.json());
    app.get("/api/auth/providers", createProvidersHandler({ config }));
    app.use(
        "/api/auth",
        createAuthRouter({
            repository: repo,
            config,
            corsOrigins,
            production: true,
            getClientIp,
            clientIdentityMode: "none",
            webauthn,
            fetch: fetchImpl,
            frontendOrigin,
            log: () => {}
        })
    );
    app.use(
        "/api/account",
        createAccountRouter({
            repository: repo,
            config,
            corsOrigins,
            production: true,
            getClientIp,
            clientIdentityMode: "none",
            webauthn,
            fetch: fetchImpl,
            frontendOrigin,
            log: () => {}
        })
    );
    app.get(
        "/api/users/:username",
        createPublicUserHandler({ repository: repo, config, log: () => {} })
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

function redirectLocation(res) {
    const location = res.headers.get("location");
    assert.ok(location, "expected Location header");
    return location;
}

// ---------------------------------------------------------------------------
// Provider discovery
// ---------------------------------------------------------------------------

test("GET /api/auth/providers reflects configured passkeys and Discord flags", async (t) => {
    const configured = await startTestServer({
        config: makeDiscordConfig()
    });
    t.after(() => configured.close());
    const configuredRes = await fetch(`${configured.base}/api/auth/providers`);
    assert.equal(configuredRes.status, 200);
    const configuredBody = await configuredRes.json();
    assert.equal(configuredBody.authEnabled, true);
    assert.equal(configuredBody.passkeys, true);
    assert.equal(configuredBody.discord, true);

    const unconfigured = await startTestServer({
        config: makeAuthConfig({ webauthnEnabled: false, discordEnabled: false })
    });
    t.after(() => unconfigured.close());
    const unconfiguredBody = await (await fetch(`${unconfigured.base}/api/auth/providers`)).json();
    assert.equal(unconfiguredBody.passkeys, false);
    assert.equal(unconfiguredBody.discord, false);

    const unavailable = await startTestServer({
        config: makeDiscordConfig({ available: false })
    });
    t.after(() => unavailable.close());
    const unavailableBody = await (await fetch(`${unavailable.base}/api/auth/providers`)).json();
    assert.equal(unavailableBody.authEnabled, true);
    assert.equal(unavailableBody.passkeys, false);
    assert.equal(unavailableBody.discord, false);
});

// ---------------------------------------------------------------------------
// Passkeys: registration + management
// ---------------------------------------------------------------------------

test("passkey registration: options/challenge, verify, replay rejection, list privacy, rename/delete, last-login guard", async (t) => {
    const repo = createMemoryRepository();
    const webauthn = createWebAuthnStub();
    const srv = await startTestServer({ repo, webauthn: webauthn.lib });
    t.after(() => srv.close());

    const owner = await createUser(repo, {
        username: "pk_owner",
        passwordHash: null
    });
    const other = await createUser(repo, { username: "pk_other" });
    const ownerCookie = await createSessionCookie(repo, owner);
    const otherCookie = await createSessionCookie(repo, other);

    const optionsRes = await sendJson(
        srv.base,
        "POST",
        "/api/account/passkeys/options",
        {},
        { cookie: ownerCookie.pair }
    );
    assert.equal(optionsRes.status, 200);
    const optionsBody = await optionsRes.json();
    assert.equal(optionsBody.success, true);
    assert.ok(optionsBody.options.challenge);
    const regOptions = webauthn.calls.registrationOptions[0];
    assert.equal(regOptions.rpID, "rblx.harrycore.web.id");
    assert.equal(regOptions.rpName, "Avarixen Avatar Extractor");
    assert.equal(
        Buffer.from(regOptions.userID).toString("base64url"),
        Buffer.from(owner.publicId).toString("base64url"),
        "userID bytes are opaque public_id"
    );
    assert.deepEqual(regOptions.excludeCredentials, []);
    assert.equal(regOptions.authenticatorSelection.userVerification, "preferred");
    assert.equal(regOptions.authenticatorSelection.residentKey, "preferred");

    const regChallenge = [...repo.challenges.values()].find((entry) => entry.kind === "webauthn_reg");
    assert.ok(regChallenge);
    assert.equal(
        regChallenge.id,
        crypto.createHash("sha256").update(optionsBody.options.challenge).digest("hex")
    );
    assert.equal(regChallenge.userId, owner.id);
    const ttl = new Date(regChallenge.expiresAt).getTime() - new Date(regChallenge.createdAt).getTime();
    assert.ok(ttl >= 4 * 60 * 1000 && ttl <= 6 * 60 * 1000, "5 minute challenge TTL");

    const verifyRes = await sendJson(
        srv.base,
        "POST",
        "/api/account/passkeys/verify",
        {
            response: webauthnResponse({ challenge: optionsBody.options.challenge }),
            label: "Laptop"
        },
        { cookie: ownerCookie.pair }
    );
    assert.equal(verifyRes.status, 201);
    const verifyBody = await verifyRes.json();
    assert.equal(verifyBody.success, true);
    assert.equal(verifyBody.passkey.label, "Laptop");
    assert.equal(verifyBody.passkey.deviceType, "multiDevice");
    assert.equal(verifyBody.passkey.backedUp, true);
    assert.deepEqual(verifyBody.passkey.transports, ["internal"]);
    assert.equal(verifyBody.passkey.publicKey, undefined);
    assert.equal(verifyBody.passkey.credentialId, undefined);
    assert.equal(repo.challenges.size, 0, "challenge deleted on verify");
    const regVerifyCall = webauthn.calls.registrationVerify.at(-1);
    assert.equal(regVerifyCall.requireUserVerification, false, "preferred UV must not require UV");

    const stored = [...repo.passkeys.values()][0];
    assert.equal(stored.userId, owner.id);
    assert.equal(stored.credentialId, "cred-1");
    assert.deepEqual([...stored.publicKey], [1, 2, 3, 4]);
    assert.equal(stored.counter, 0);
    assert.equal(
        repo.auditLogs.filter((entry) => entry.action === "passkey_added").length,
        1
    );

    // Replay of the same verification response is rejected (challenge consumed).
    const replayRes = await sendJson(
        srv.base,
        "POST",
        "/api/account/passkeys/verify",
        {
            response: webauthnResponse({ challenge: optionsBody.options.challenge }),
            label: "Replay"
        },
        { cookie: ownerCookie.pair }
    );
    assert.equal(replayRes.status, 400);
    assert.equal((await replayRes.json()).code, "passkey_challenge_expired");

    // List never exposes public_key or credential_id.
    const listRes = await fetch(`${srv.base}/api/account/passkeys`, {
        headers: { cookie: ownerCookie.pair }
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.passkeys.length, 1);
    assert.equal(listBody.passkeys[0].publicId, verifyBody.passkey.publicId);
    assert.equal(listBody.passkeys[0].label, "Laptop");
    assert.equal("publicKey" in listBody.passkeys[0], false);
    assert.equal("credentialId" in listBody.passkeys[0], false);
    assert.equal(JSON.stringify(listBody).includes("cred-1"), false);

    // Second registration options exclude existing credential IDs.
    const options2 = await sendJson(
        srv.base,
        "POST",
        "/api/account/passkeys/options",
        {},
        { cookie: ownerCookie.pair }
    );
    assert.equal(options2.status, 200);
    assert.deepEqual(webauthn.calls.registrationOptions[1].excludeCredentials, [
        { id: "cred-1", transports: ["internal"] }
    ]);

    // Rename own key; reject invalid label; cross-user 404.
    const publicId = verifyBody.passkey.publicId;
    const renameRes = await sendJson(
        srv.base,
        "PATCH",
        `/api/account/passkeys/${encodeURIComponent(publicId)}`,
        { label: "Work Laptop" },
        { cookie: ownerCookie.pair }
    );
    assert.equal(renameRes.status, 200);
    assert.equal((await renameRes.json()).passkey.label, "Work Laptop");

    for (const badLabel of ["", "x".repeat(65), 42]) {
        const badRes = await sendJson(
            srv.base,
            "PATCH",
            `/api/account/passkeys/${encodeURIComponent(publicId)}`,
            { label: badLabel },
            { cookie: ownerCookie.pair }
        );
        assert.equal(badRes.status, 400);
    }

    const crossRename = await sendJson(
        srv.base,
        "PATCH",
        `/api/account/passkeys/${encodeURIComponent(publicId)}`,
        { label: "Hijack" },
        { cookie: otherCookie.pair }
    );
    assert.equal(crossRename.status, 404);
    const crossDelete = await fetch(
        `${srv.base}/api/account/passkeys/${encodeURIComponent(publicId)}`,
        { method: "DELETE", headers: { cookie: otherCookie.pair, origin: ALLOWED_ORIGIN } }
    );
    assert.equal(crossDelete.status, 404);

    // Owner has no password and only one passkey -> deleting last login method blocked.
    const lastMethodDelete = await fetch(
        `${srv.base}/api/account/passkeys/${encodeURIComponent(publicId)}`,
        { method: "DELETE", headers: { cookie: ownerCookie.pair, origin: ALLOWED_ORIGIN } }
    );
    assert.equal(lastMethodDelete.status, 409);
    assert.equal((await lastMethodDelete.json()).code, "last_login_method");
    assert.equal(repo.passkeys.size, 1);

    // Adding a linked OAuth account permits removal.
    await repo.createOauthAccount({
        userId: owner.id,
        provider: "discord",
        providerUserId: "discord-owner",
        providerUsername: "owner_discord",
        createdAt: new Date()
    });
    const deleteRes = await fetch(
        `${srv.base}/api/account/passkeys/${encodeURIComponent(publicId)}`,
        { method: "DELETE", headers: { cookie: ownerCookie.pair, origin: ALLOWED_ORIGIN } }
    );
    assert.equal(deleteRes.status, 200);
    assert.equal(repo.passkeys.size, 0);
    assert.equal(
        repo.auditLogs.filter((entry) => entry.action === "passkey_removed").length,
        1
    );

    // A user with a password may delete their last passkey.
    const pwdUser = await createUser(repo, {
        username: "pk_password",
        passwordHash: "scrypt$16384$8$1$c2FsdA$aGFzaA"
    });
    const pwdCookie = await createSessionCookie(repo, pwdUser);
    await repo.createPasskey({
        publicId: "pkpwd00000000001",
        userId: pwdUser.id,
        credentialId: "cred-pwd",
        publicKey: Buffer.from([9, 9]),
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
        transports: ["internal"],
        label: "Phone",
        lastUsedAt: null,
        createdAt: new Date()
    });
    const pwdDelete = await fetch(
        `${srv.base}/api/account/passkeys/pkpwd00000000001`,
        { method: "DELETE", headers: { cookie: pwdCookie.pair, origin: ALLOWED_ORIGIN } }
    );
    assert.equal(pwdDelete.status, 200);
});

test("passkey registration rejects wrong-origin/RP verification failures and disabled config", async (t) => {
    const repo = createMemoryRepository();
    const webauthn = createWebAuthnStub();
    const srv = await startTestServer({ repo, webauthn: webauthn.lib });
    t.after(() => srv.close());
    const user = await createUser(repo, { username: "wrong_origin_user" });
    const cookie = await createSessionCookie(repo, user);

    const options = await sendJson(
        srv.base,
        "POST",
        "/api/account/passkeys/options",
        {},
        { cookie: cookie.pair }
    );
    const challenge = (await options.json()).options.challenge;
    webauthn.state.failRegistration = true;
    const verify = await sendJson(
        srv.base,
        "POST",
        "/api/account/passkeys/verify",
        { response: webauthnResponse({ challenge }) },
        { cookie: cookie.pair }
    );
    assert.equal(verify.status, 400);
    assert.equal((await verify.json()).code, "passkey_verification_failed");
    const verifyCall = webauthn.calls.registrationVerify.at(-1);
    assert.equal(verifyCall.expectedOrigin, ALLOWED_ORIGIN);
    assert.equal(verifyCall.expectedRPID, "rblx.harrycore.web.id");
    assert.equal(verifyCall.expectedChallenge, challenge);

    webauthn.state.failRegistration = false;
    webauthn.state.registrationResult = { verified: false };
    const options2 = await sendJson(
        srv.base,
        "POST",
        "/api/account/passkeys/options",
        {},
        { cookie: cookie.pair }
    );
    const challenge2 = (await options2.json()).options.challenge;
    const verify2 = await sendJson(
        srv.base,
        "POST",
        "/api/account/passkeys/verify",
        { response: webauthnResponse({ challenge: challenge2 }) },
        { cookie: cookie.pair }
    );
    assert.equal(verify2.status, 400);

    const disabled = await startTestServer({
        repo: createMemoryRepository(),
        config: makeAuthConfig({ webauthnEnabled: false }),
        webauthn: webauthn.lib
    });
    t.after(() => disabled.close());
    const disabledRes = await fetch(`${disabled.base}/api/auth/passkey/options`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN },
        body: "{}"
    });
    assert.equal(disabledRes.status, 503);
    assert.equal((await disabledRes.json()).code, "passkeys_unavailable");
});

// ---------------------------------------------------------------------------
// Passkeys: sign-in
// ---------------------------------------------------------------------------

test("passkey sign-in: discoverable + identifier options, verify/counter/session, replay, suspended 403, wrong-origin rejection", async (t) => {
    const repo = createMemoryRepository();
    const webauthn = createWebAuthnStub();
    const srv = await startTestServer({ repo, webauthn: webauthn.lib });
    t.after(() => srv.close());

    const user = await createUser(repo, {
        username: "passkey_login_user",
        email: "passkey@example.test",
        passwordHash: null
    });
    await repo.createPasskey({
        publicId: "pklogin000000001",
        userId: user.id,
        credentialId: "cred-login",
        publicKey: Buffer.from([5, 6, 7]),
        counter: 1,
        deviceType: "multiDevice",
        backedUp: true,
        transports: ["internal", "hybrid"],
        label: "Login key",
        lastUsedAt: null,
        createdAt: new Date()
    });

    // Discoverable/usernameless options.
    const optionsRes = await sendJson(srv.base, "POST", "/api/auth/passkey/options", {});
    assert.equal(optionsRes.status, 200);
    const optionsBody = await optionsRes.json();
    assert.ok(optionsBody.options.challenge);
    assert.equal(webauthn.calls.authenticationOptions[0].rpID, "rblx.harrycore.web.id");
    assert.equal(webauthn.calls.authenticationOptions[0].userVerification, "preferred");
    assert.equal("allowCredentials" in webauthn.calls.authenticationOptions[0], false);
    const authChallenge = [...repo.challenges.values()].find((entry) => entry.kind === "webauthn_auth");
    assert.ok(authChallenge);
    assert.equal(authChallenge.userId, null);
    const ttl = new Date(authChallenge.expiresAt).getTime() - new Date(authChallenge.createdAt).getTime();
    assert.ok(ttl >= 4 * 60 * 1000 && ttl <= 6 * 60 * 1000);

    // Identifier narrows allowCredentials.
    const identified = await sendJson(srv.base, "POST", "/api/auth/passkey/options", {
        identifier: "passkey_login_user"
    });
    assert.equal(identified.status, 200);
    assert.deepEqual(webauthn.calls.authenticationOptions[1].allowCredentials, [
        { id: "cred-login", transports: ["internal", "hybrid"] }
    ]);
    const unknownIdentifier = await sendJson(srv.base, "POST", "/api/auth/passkey/options", {
        identifier: "nobody"
    });
    assert.equal(unknownIdentifier.status, 400);
    assert.equal((await unknownIdentifier.json()).code, "passkey_not_found");

    // Verify assertion using a fresh options challenge.
    const freshOptions = await sendJson(srv.base, "POST", "/api/auth/passkey/options", {});
    const freshChallenge = (await freshOptions.json()).options.challenge;
    webauthn.state.nextCounter = 7;
    const verifyRes = await sendJson(srv.base, "POST", "/api/auth/passkey/verify", {
        response: webauthnResponse({
            challenge: freshChallenge,
            type: "webauthn.get",
            credentialId: "cred-login",
            assertion: true
        })
    });
    assert.equal(verifyRes.status, 200);
    const verifyBody = await verifyRes.json();
    assert.equal(verifyBody.success, true);
    assert.equal(verifyBody.user.username, "passkey_login_user");
    assert.equal(verifyBody.user.hasPassword, false);
    const cookie = cookieFrom(verifyRes);
    assert.match(cookie.header, /HttpOnly/i);
    assert.match(cookie.header, /SameSite=Lax/i);
    assert.match(cookie.header, /Path=\//i);
    assert.doesNotMatch(cookie.header, /Domain=/i);

    const verifyCall = webauthn.calls.authenticationVerify.at(-1);
    assert.equal(verifyCall.expectedOrigin, ALLOWED_ORIGIN);
    assert.equal(verifyCall.expectedRPID, "rblx.harrycore.web.id");
    assert.equal(verifyCall.expectedChallenge, freshChallenge);
    assert.equal(verifyCall.requireUserVerification, false, "preferred UV must not require UV");
    assert.equal(verifyCall.credential.id, "cred-login");
    assert.deepEqual([...verifyCall.credential.publicKey], [5, 6, 7]);
    assert.equal(verifyCall.credential.counter, 1);
    assert.equal("authenticator" in verifyCall, false, "must use v14 credential option");

    const storedPasskey = [...repo.passkeys.values()][0];
    assert.equal(storedPasskey.counter, 7);
    assert.ok(storedPasskey.lastUsedAt);
    assert.ok(repo.sessions.size >= 1);
    assert.equal(
        repo.auditLogs.filter((entry) => entry.action === "passkey_login").length,
        1
    );

    // Replay same assertion is rejected because challenge was consumed.
    const replay = await sendJson(srv.base, "POST", "/api/auth/passkey/verify", {
        response: webauthnResponse({
            challenge: freshChallenge,
            type: "webauthn.get",
            credentialId: "cred-login",
            assertion: true
        })
    });
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).code, "passkey_challenge_expired");

    // Wrong origin/RP rejection (library throws) and config values are passed.
    webauthn.state.failAuthentication = true;
    const failOptions = await sendJson(srv.base, "POST", "/api/auth/passkey/options", {});
    const failChallenge = (await failOptions.json()).options.challenge;
    const failVerify = await sendJson(srv.base, "POST", "/api/auth/passkey/verify", {
        response: webauthnResponse({
            challenge: failChallenge,
            type: "webauthn.get",
            credentialId: "cred-login",
            assertion: true
        })
    });
    assert.equal(failVerify.status, 400);
    assert.equal((await failVerify.json()).code, "passkey_verification_failed");
    const failCall = webauthn.calls.authenticationVerify.at(-1);
    assert.equal(failCall.expectedOrigin, ALLOWED_ORIGIN);
    assert.equal(failCall.expectedRPID, "rblx.harrycore.web.id");

    // Suspended accounts are blocked with 403 and get no session.
    webauthn.state.failAuthentication = false;
    const suspendedUser = await createUser(repo, {
        username: "suspended_pk",
        passwordHash: null,
        status: "suspended"
    });
    await repo.createPasskey({
        publicId: "pksusp0000000001",
        userId: suspendedUser.id,
        credentialId: "cred-suspended",
        publicKey: Buffer.from([8, 8]),
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
        transports: [],
        label: "Suspended key",
        lastUsedAt: null,
        createdAt: new Date()
    });
    const suspOptions = await sendJson(srv.base, "POST", "/api/auth/passkey/options", {});
    const suspChallenge = (await suspOptions.json()).options.challenge;
    const sessionsBefore = repo.sessions.size;
    const suspVerify = await sendJson(srv.base, "POST", "/api/auth/passkey/verify", {
        response: webauthnResponse({
            challenge: suspChallenge,
            type: "webauthn.get",
            credentialId: "cred-suspended",
            assertion: true
        })
    });
    assert.equal(suspVerify.status, 403);
    assert.equal((await suspVerify.json()).code, "account_suspended");
    assert.equal(repo.sessions.size, sessionsBefore);
});

test("passkey sign-in routes are covered by the strict auth limiter paths", () => {
    assert.equal(isStrictAuthRequest({ method: "POST", path: "/api/auth/passkey/options" }), true);
    assert.equal(isStrictAuthRequest({ method: "POST", path: "/api/auth/passkey/verify" }), true);
    assert.equal(isStrictAuthRequest({ method: "GET", path: "/api/auth/passkey/options" }), false);
    assert.equal(isStrictAuthRequest({ method: "POST", path: "/api/auth/discord/start" }), false);
});

// ---------------------------------------------------------------------------
// Discord OAuth2
// ---------------------------------------------------------------------------

function createDiscordFetch(profileOrGetter, calls = []) {
    return async (url, init = {}) => {
        calls.push({ url, init });
        if (url.includes("/api/oauth2/token")) {
            assert.equal(init.method, "POST");
            const body = new URLSearchParams(String(init.body || ""));
            assert.equal(body.get("grant_type"), "authorization_code");
            assert.equal(body.get("client_id"), "discord-client-id");
            assert.equal(body.get("client_secret"), "discord-client-secret");
            assert.ok(body.get("code"));
            assert.ok(body.get("code_verifier"));
            assert.ok(init.signal, "token exchange uses a timeout signal");
            return {
                ok: true,
                status: 200,
                async json() {
                    return { access_token: "discord-access-token" };
                }
            };
        }
        if (url.includes("/api/users/@me")) {
            assert.equal(init.headers.Authorization, "Bearer discord-access-token");
            assert.ok(init.signal, "profile fetch uses a timeout signal");
            const profile = typeof profileOrGetter === "function"
                ? profileOrGetter()
                : profileOrGetter;
            return {
                ok: true,
                status: 200,
                async json() {
                    return profile;
                }
            };
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
    };
}

async function startDiscordFlow(base, { mode = "login", cookie } = {}) {
    const headers = cookie ? { cookie } : {};
    const startRes = await fetch(
        `${base}/api/auth/discord/start?mode=${encodeURIComponent(mode)}`,
        { headers, redirect: "manual" }
    );
    const location = redirectLocation(startRes);
    const url = new URL(location);
    return {
        startRes,
        location,
        url,
        state: url.searchParams.get("state")
    };
}

test("Discord OAuth: unconfigured returns 503; state validation/replay, new signup, email safety, existing login, suspended, link, conflicts", async (t) => {
    // Unconfigured server -> 503 on all /api/auth/discord* routes.
    const unconfigured = await startTestServer({ config: makeAuthConfig() });
    t.after(() => unconfigured.close());
    for (const pathName of [
        "/api/auth/discord/start",
        "/api/auth/discord/callback?code=x&state=y"
    ]) {
        const res = await fetch(`${unconfigured.base}${pathName}`, { redirect: "manual" });
        assert.equal(res.status, 503);
        assert.equal((await res.json()).code, "discord_unavailable");
    }

    const repo = createMemoryRepository();
    const fetchCalls = [];
    let discordProfile = {
        id: "discord-new-1",
        username: "Discord User!",
        global_name: "Discord Display",
        email: "brand-new@example.test",
        verified: true
    };
    const srv = await startTestServer({
        repo,
        config: makeDiscordConfig(),
        fetch: createDiscordFetch(() => discordProfile, fetchCalls)
    });
    t.after(() => srv.close());

    // Start -> authorize URL with hashed state challenge.
    const flow = await startDiscordFlow(srv.base);
    assert.equal(flow.startRes.status, 302);
    assert.equal(flow.url.origin, "https://discord.com");
    assert.equal(flow.url.pathname, "/oauth2/authorize");
    assert.equal(flow.url.searchParams.get("response_type"), "code");
    assert.equal(flow.url.searchParams.get("client_id"), "discord-client-id");
    assert.equal(
        flow.url.searchParams.get("redirect_uri"),
        "https://api.harrycore.web.id/api/auth/discord/callback"
    );
    assert.equal(flow.url.searchParams.get("scope"), "identify email");
    assert.equal(flow.url.searchParams.get("code_challenge_method"), "S256");
    assert.ok(flow.url.searchParams.get("code_challenge"));
    assert.ok(flow.state);
    const stateRow = repo.challenges.get(
        crypto.createHash("sha256").update(flow.state).digest("hex")
    );
    assert.ok(stateRow);
    assert.equal(stateRow.kind, "oauth_state");
    assert.equal(stateRow.payload.mode, "login");
    const stateTtl = new Date(stateRow.expiresAt).getTime() - new Date(stateRow.createdAt).getTime();
    assert.ok(stateTtl >= 9 * 60 * 1000 && stateTtl <= 11 * 60 * 1000);

    // Invalid state -> redirect with oauth_error, no fetch.
    const badState = await fetch(
        `${srv.base}/api/auth/discord/callback?code=abc&state=wrong`,
        { redirect: "manual" }
    );
    assert.equal(badState.status, 302);
    assert.match(redirectLocation(badState), /oauth_error=invalid_state/);
    assert.equal(fetchCalls.length, 0);

    // Valid state -> new signup, cookie, sanitized unique username, redirect /u/:username.
    const callbackRes = await fetch(
        `${srv.base}/api/auth/discord/callback?code=code-1&state=${encodeURIComponent(flow.state)}`,
        { redirect: "manual" }
    );
    assert.equal(callbackRes.status, 302);
    const callbackLocation = redirectLocation(callbackRes);
    assert.ok(callbackLocation.startsWith(`${ALLOWED_ORIGIN}/u/`));
    const signupUsername = decodeURIComponent(callbackLocation.split("/u/")[1].split("?")[0]);
    assert.equal(signupUsername, "discord_user");
    const signupCookie = cookieFrom(callbackRes);
    assert.match(signupCookie.header, /HttpOnly/i);
    assert.match(signupCookie.header, /SameSite=Lax/i);

    const newUser = await repo.findUserByUsername("discord_user");
    assert.ok(newUser);
    assert.equal(newUser.passwordHash, null);
    assert.equal(newUser.email, "brand-new@example.test");
    assert.ok(newUser.emailVerifiedAt);
    assert.equal(newUser.displayName, "Discord Display");
    const linked = await repo.findOauthAccountByProvider("discord", "discord-new-1");
    assert.equal(linked.userId, newUser.id);
    assert.equal(linked.providerUsername, "Discord User!");
    assert.equal(
        repo.auditLogs.filter((entry) => entry.action === "auth.register" && entry.metadata.provider === "discord").length,
        1
    );

    // Replay of the same state is rejected.
    const fetchCountAfterSignup = fetchCalls.length;
    const replayState = await fetch(
        `${srv.base}/api/auth/discord/callback?code=code-1&state=${encodeURIComponent(flow.state)}`,
        { redirect: "manual" }
    );
    assert.equal(replayState.status, 302);
    assert.match(redirectLocation(replayState), /oauth_error=invalid_state/);
    assert.equal(fetchCalls.length, fetchCountAfterSignup, "replay never reaches Discord");

    // Username collision gets numeric suffix; unverified email stays unverified.
    discordProfile = {
        id: "discord-new-2",
        username: "Discord User!",
        global_name: "",
        email: "unverified@example.test",
        verified: false
    };
    const flow2 = await startDiscordFlow(srv.base);
    const callback2 = await fetch(
        `${srv.base}/api/auth/discord/callback?code=code-2&state=${encodeURIComponent(flow2.state)}`,
        { redirect: "manual" }
    );
    assert.equal(callback2.status, 302);
    const location2 = redirectLocation(callback2);
    assert.ok(location2.endsWith("/u/discord_user_1"));
    const secondUser = await repo.findUserByUsername("discord_user_1");
    assert.equal(secondUser.emailVerifiedAt, null);

    // Existing linked account login.
    const existingUser = await createUser(repo, {
        username: "discord_existing",
        passwordHash: "scrypt$16384$8$1$c2FsdA$aGFzaA"
    });
    await repo.createOauthAccount({
        userId: existingUser.id,
        provider: "discord",
        providerUserId: "discord-existing",
        providerUsername: "Existing Discord",
        createdAt: new Date()
    });
    discordProfile = {
        id: "discord-existing",
        username: "Existing Discord",
        email: null,
        verified: false
    };
    const flowExisting = await startDiscordFlow(srv.base);
    const loginRes = await fetch(
        `${srv.base}/api/auth/discord/callback?code=code-3&state=${encodeURIComponent(flowExisting.state)}`,
        { redirect: "manual" }
    );
    assert.equal(loginRes.status, 302);
    assert.ok(redirectLocation(loginRes).endsWith("/u/discord_existing"));
    const existingCookie = cookieFrom(loginRes);
    assert.match(existingCookie.header, /HttpOnly/i);
    assert.ok((await repo.findUserById(existingUser.id)).lastLoginAt);

    // Suspended linked account -> 403 and no cookie.
    const suspendedUser = await createUser(repo, {
        username: "discord_suspended",
        status: "suspended"
    });
    await repo.createOauthAccount({
        userId: suspendedUser.id,
        provider: "discord",
        providerUserId: "discord-suspended",
        providerUsername: "Suspended Discord",
        createdAt: new Date()
    });
    discordProfile = {
        id: "discord-suspended",
        username: "Suspended Discord",
        email: null,
        verified: false
    };
    const flowSusp = await startDiscordFlow(srv.base);
    const suspRes = await fetch(
        `${srv.base}/api/auth/discord/callback?code=code-4&state=${encodeURIComponent(flowSusp.state)}`,
        { redirect: "manual" }
    );
    assert.equal(suspRes.status, 403);
    assert.equal((await suspRes.json()).code, "account_suspended");
    assert.equal(getSetCookie(suspRes).length, 0);

    // No auto-linking when Discord email matches an existing password account.
    const emailOwner = await createUser(repo, {
        username: "email_owner",
        email: "shared@example.test",
        passwordHash: "scrypt$16384$8$1$c2FsdA$aGFzaA"
    });
    discordProfile = {
        id: "discord-shared-email",
        username: "New Discord Person",
        email: "shared@example.test",
        verified: true
    };
    const userCountBefore = repo.users.size;
    const flowEmail = await startDiscordFlow(srv.base);
    const emailConflict = await fetch(
        `${srv.base}/api/auth/discord/callback?code=code-5&state=${encodeURIComponent(flowEmail.state)}`,
        { redirect: "manual" }
    );
    assert.equal(emailConflict.status, 302);
    assert.match(redirectLocation(emailConflict), /oauth_error=discord_email_in_use/);
    assert.equal(repo.users.size, userCountBefore);
    assert.equal(await repo.findOauthAccountByProvider("discord", "discord-shared-email"), null);
    assert.equal(await repo.findOauthAccountByUserAndProvider(emailOwner.id, "discord"), null);
    assert.equal(getSetCookie(emailConflict).length, 0);

    // Link mode requires session at start; guest gets 401.
    const guestLinkStart = await fetch(`${srv.base}/api/auth/discord/start?mode=link`, {
        redirect: "manual"
    });
    assert.equal(guestLinkStart.status, 401);

    // Link mode success.
    const linkUser = await createUser(repo, {
        username: "discord_linker",
        passwordHash: "scrypt$16384$8$1$c2FsdA$aGFzaA"
    });
    const linkCookie = await createSessionCookie(repo, linkUser);
    discordProfile = {
        id: "discord-linked-1",
        username: "Linker Discord",
        email: null,
        verified: false
    };
    const linkFlow = await startDiscordFlow(srv.base, { mode: "link", cookie: linkCookie.pair });
    const linkRes = await fetch(
        `${srv.base}/api/auth/discord/callback?code=code-6&state=${encodeURIComponent(linkFlow.state)}`,
        { redirect: "manual", headers: { cookie: linkCookie.pair } }
    );
    assert.equal(linkRes.status, 302);
    assert.ok(redirectLocation(linkRes).endsWith("/u/discord_linker?oauth=linked"));
    const linkedRow = await repo.findOauthAccountByProvider("discord", "discord-linked-1");
    assert.equal(linkedRow.userId, linkUser.id);
    assert.equal(
        repo.auditLogs.filter((entry) => entry.action === "oauth_linked").length,
        1
    );

    // Linking a Discord account already linked to another user -> 409.
    const conflictUser = await createUser(repo, { username: "discord_conflict" });
    const conflictCookie = await createSessionCookie(repo, conflictUser);
    const conflictFlow = await startDiscordFlow(srv.base, {
        mode: "link",
        cookie: conflictCookie.pair
    });
    const conflictRes = await fetch(
        `${srv.base}/api/auth/discord/callback?code=code-7&state=${encodeURIComponent(conflictFlow.state)}`,
        { redirect: "manual", headers: { cookie: conflictCookie.pair } }
    );
    assert.equal(conflictRes.status, 409);
    assert.equal((await conflictRes.json()).code, "oauth_already_linked");
});

test("Discord OAuth account management: list linked providers, unlink last-method guard, audit", async (t) => {
    const repo = createMemoryRepository();
    const srv = await startTestServer({ repo, config: makeDiscordConfig() });
    t.after(() => srv.close());

    const user = await createUser(repo, {
        username: "oauth_owner",
        passwordHash: null
    });
    const cookie = await createSessionCookie(repo, user);
    await repo.createOauthAccount({
        userId: user.id,
        provider: "discord",
        providerUserId: "discord-managed",
        providerUsername: "managed_discord",
        createdAt: new Date("2026-01-02T03:04:05.000Z")
    });

    const listRes = await fetch(`${srv.base}/api/account/oauth`, {
        headers: { cookie: cookie.pair }
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.accounts.length, 1);
    assert.deepEqual(Object.keys(listBody.accounts[0]).sort(), [
        "createdAt",
        "provider",
        "providerUsername"
    ]);
    assert.equal(listBody.accounts[0].provider, "discord");
    assert.equal(listBody.accounts[0].providerUsername, "managed_discord");
    assert.deepEqual(listBody.providers, listBody.accounts);

    // Invalid provider and unlinked provider.
    const invalidProvider = await fetch(`${srv.base}/api/account/oauth/twitch`, {
        method: "DELETE",
        headers: { cookie: cookie.pair, origin: ALLOWED_ORIGIN }
    });
    assert.equal(invalidProvider.status, 400);
    const missingProvider = await fetch(`${srv.base}/api/account/oauth/roblox`, {
        method: "DELETE",
        headers: { cookie: cookie.pair, origin: ALLOWED_ORIGIN }
    });
    assert.equal(missingProvider.status, 404);

    // No password, no passkeys, only linked OAuth -> last login method blocked.
    const blocked = await fetch(`${srv.base}/api/account/oauth/discord`, {
        method: "DELETE",
        headers: { cookie: cookie.pair, origin: ALLOWED_ORIGIN }
    });
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).code, "last_login_method");
    assert.ok(await repo.findOauthAccountByUserAndProvider(user.id, "discord"));

    // Adding a passkey permits unlinking; audit written.
    await repo.createPasskey({
        publicId: "pkoauth000000001",
        userId: user.id,
        credentialId: "cred-oauth",
        publicKey: Buffer.from([1]),
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
        transports: [],
        label: "Key",
        lastUsedAt: null,
        createdAt: new Date()
    });
    const unlinkRes = await fetch(`${srv.base}/api/account/oauth/discord`, {
        method: "DELETE",
        headers: { cookie: cookie.pair, origin: ALLOWED_ORIGIN }
    });
    assert.equal(unlinkRes.status, 200);
    assert.equal(await repo.findOauthAccountByUserAndProvider(user.id, "discord"), null);
    assert.equal(
        repo.auditLogs.filter((entry) => entry.action === "oauth_unlinked").length,
        1
    );

    // A password account can unlink its only OAuth account.
    const pwdUser = await createUser(repo, { username: "oauth_pwd" });
    const pwdCookie = await createSessionCookie(repo, pwdUser);
    await repo.createOauthAccount({
        userId: pwdUser.id,
        provider: "discord",
        providerUserId: "discord-pwd",
        providerUsername: "pwd_discord",
        createdAt: new Date()
    });
    const pwdUnlink = await fetch(`${srv.base}/api/account/oauth/discord`, {
        method: "DELETE",
        headers: { cookie: pwdCookie.pair, origin: ALLOWED_ORIGIN }
    });
    assert.equal(pwdUnlink.status, 200);
});

test("worker env allowlist excludes WEBAUTHN_* and DISCORD_* variables", () => {
    for (const key of WORKER_ENV_ALLOWLIST) {
        assert.doesNotMatch(key, /^(WEBAUTHN_|DISCORD_)/i);
    }
    const env = buildWorkerEnv({
        NODE_ENV: "production",
        WEBAUTHN_RP_ID: "rblx.harrycore.web.id",
        WEBAUTHN_ORIGIN: ALLOWED_ORIGIN,
        WEBAUTHN_ENABLED: "true",
        DISCORD_CLIENT_ID: "id",
        DISCORD_CLIENT_SECRET: "secret",
        DISCORD_REDIRECT_URI: "https://api.example.test/callback"
    });
    assert.deepEqual(env, { NODE_ENV: "production" });
});
