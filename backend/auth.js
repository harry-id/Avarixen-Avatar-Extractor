"use strict";

// Core email/password authentication for Avarixen accounts.
//
// - Passwords: Node built-in crypto.scrypt with a random 16-byte salt per user,
//   stored as `scrypt$N$r$p$salt$hash` (salt/hash base64url). Verification uses
//   crypto.timingSafeEqual.
// - Sessions: opaque random token in an HttpOnly, host-only cookie; only the
//   SHA-256 hex hash is stored in the database (`sessions.id`).
// - All database access goes through an injectable repository so tests can use
//   an in-memory stub with zero live MySQL.

const crypto = require("crypto");
const express = require("express");
const { getLang, t } = require("./i18n");
const { parsePositiveNumber } = require("./config");
const { createFixedWindowLimiter } = require("./rate-limit");
const { getRoleLimits, getPublicLimits, scaleAccountRateLimit } = require("./roles");
const {
    createPasskeyService,
    attachPasskeyAuthRoutes,
    attachPasskeyAccountRoutes
} = require("./passkeys");
const {
    createOauthService,
    attachDiscordAuthRoutes,
    attachOauthAccountRoutes
} = require("./oauth");
const { attachAccountAssetRoutes, deriveAvatarUrl } = require("./assets");
const {
    MAX_ACTIVE_KEYS,
    DEFAULT_API_KEY_SCOPES,
    DEFAULT_API_KEY_RATE_LIMIT,
    generateApiKeyMaterial,
    validateNewApiKeyInput,
    toPublicApiKey
} = require("./api-keys");

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;

const USERNAME_RE = /^[a-z0-9_-]{3,24}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

const SESSION_TTL_DAYS_DEFAULT = 30;
const SESSION_REF_LENGTH = 16;
const MAX_ROBLOX_USER_ID = 18446744073709551615n;

const PREF_KEYS = Object.freeze([
    "theme",
    "accent",
    "format",
    "subdivision",
    "rigVersion",
    "bendAllByDefault",
    "autoRigDefault",
    "exportName"
]);
const PREF_ENUMS = Object.freeze({
    theme: ["dark", "light", "blue"],
    accent: ["blue", "violet", "cyan", "emerald", "amber", "rose", "mono"],
    format: ["glb", "obj", "gltf", "fbx"],
    rigVersion: ["classic", "standard"]
});
const PREF_BOOL_KEYS = Object.freeze(["bendAllByDefault", "autoRigDefault"]);
const PREF_SUBDIVISION_VALUES = Object.freeze(["0", "1", "2", "3", "4"]);
const MAX_EXPORT_NAME_LENGTH = 128;

function scryptAsync(password, salt, keylen, options) {
    return new Promise((resolve, reject) => {
        crypto.scrypt(password, salt, keylen, options, (error, derivedKey) => {
            if (error) {
                reject(error);
            } else {
                resolve(derivedKey);
            }
        });
    });
}

function formatPasswordHash({ N, r, p, salt, hash }) {
    return [
        "scrypt",
        String(N),
        String(r),
        String(p),
        Buffer.from(salt).toString("base64url"),
        Buffer.from(hash).toString("base64url")
    ].join("$");
}

function hashPasswordSync(password, options = {}) {
    const N = options.N || SCRYPT_N;
    const r = options.r || SCRYPT_R;
    const p = options.p || SCRYPT_P;
    const keylen = options.keylen || SCRYPT_KEYLEN;
    const salt = options.salt || crypto.randomBytes(16);
    const hash = crypto.scryptSync(String(password), salt, keylen, {
        N,
        r,
        p,
        maxmem: SCRYPT_MAXMEM
    });
    return formatPasswordHash({ N, r, p, salt, hash });
}

async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = await scryptAsync(String(password), salt, SCRYPT_KEYLEN, {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        maxmem: SCRYPT_MAXMEM
    });
    return formatPasswordHash({
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        salt,
        hash
    });
}

function parsePasswordHash(stored) {
    if (typeof stored !== "string") {
        return null;
    }
    const parts = stored.split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") {
        return null;
    }

    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);

    if (
        !Number.isInteger(N) || N < 1024 || N > 1048576 ||
        !Number.isInteger(r) || r < 1 || r > 32 ||
        !Number.isInteger(p) || p < 1 || p > 16
    ) {
        return null;
    }

    try {
        const salt = Buffer.from(parts[4], "base64url");
        const hash = Buffer.from(parts[5], "base64url");
        if (!salt.length || hash.length < 16 || hash.length > 128) {
            return null;
        }
        return { N, r, p, salt, hash };
    } catch {
        return null;
    }
}

async function verifyPassword(password, stored) {
    const parsed = parsePasswordHash(stored);
    if (!parsed) {
        return false;
    }

    try {
        const derived = await scryptAsync(
            String(password),
            parsed.salt,
            parsed.hash.length,
            {
                N: parsed.N,
                r: parsed.r,
                p: parsed.p,
                maxmem: SCRYPT_MAXMEM
            }
        );

        if (derived.length !== parsed.hash.length) {
            return false;
        }
        return crypto.timingSafeEqual(derived, parsed.hash);
    } catch {
        return false;
    }
}

// Fixed valid hash used to burn comparable scrypt time when the supplied
// identifier does not exist, minimizing the timing difference between unknown
// users and wrong passwords.
const DUMMY_PASSWORD_HASH = hashPasswordSync("aae-dummy-password-timing-guard", {
    salt: Buffer.alloc(16, 7)
});

function generatePublicId() {
    // 12 random bytes -> 16 base64url characters, non-guessable.
    return crypto.randomBytes(12).toString("base64url");
}

function generateSessionToken() {
    // 32 random bytes -> 43 base64url characters.
    return crypto.randomBytes(32).toString("base64url");
}

function hashSessionToken(token) {
    return crypto.createHash("sha256").update(String(token)).digest("hex");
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

function serializeSessionCookie(name, value, options = {}) {
    const parts = [`${name}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax"];
    if (options.maxAgeSeconds !== undefined) {
        parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
    }
    if (options.expires) {
        parts.push(`Expires=${options.expires}`);
    }
    if (options.secure) {
        parts.push("Secure");
    }
    // Deliberately no Domain= attribute: the cookie is host-only.
    return parts.join("; ");
}

function clearSessionCookie(name, options = {}) {
    return serializeSessionCookie(name, "", {
        maxAgeSeconds: 0,
        expires: "Thu, 01 Jan 1970 00:00:00 GMT",
        secure: Boolean(options.secure)
    });
}

function setSessionCookie(res, token, config, ttlMs) {
    const maxAgeSeconds = Math.floor(ttlMs / 1000);
    res.setHeader(
        "Set-Cookie",
        serializeSessionCookie(config.sessionCookieName, token, {
            maxAgeSeconds,
            secure: Boolean(config.cookieSecure)
        })
    );
}

function clearSessionCookieOnResponse(res, config) {
    res.setHeader(
        "Set-Cookie",
        clearSessionCookie(config.sessionCookieName, {
            secure: Boolean(config.cookieSecure)
        })
    );
}

function getIpPrefix(ip) {
    const raw = String(ip || "").trim().toLowerCase().replace(/^::ffff:/, "");
    if (!raw || raw === "unknown") {
        return "";
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(raw)) {
        const octets = raw.split(".");
        return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
    }
    if (raw.includes(":")) {
        const hextets = raw.split(":").filter(Boolean);
        return `${hextets.slice(0, 4).join(":")}::/64`;
    }
    return raw.slice(0, 64);
}

function toSelfUser(user) {
    if (!user) {
        return null;
    }
    return {
        publicId: user.publicId,
        username: user.username,
        displayName: user.displayName,
        email: user.email ?? null,
        emailVerifiedAt: user.emailVerifiedAt ?? null,
        role: user.role || "user",
        status: user.status || "active",
        robloxUserId: user.robloxUserId ?? null,
        bio: user.bio || "",
        avatarUrl: deriveAvatarUrl(user.avatarKey),
        createdAt: user.createdAt ?? null,
        lastLoginAt: user.lastLoginAt ?? null,
        hasPassword: Boolean(user.passwordHash),
        limits: getPublicLimits(user.role || "user")
    };
}

function toPublicUser(user) {
    if (!user) {
        return null;
    }
    // Strictly public profile fields: never email, password hash, sessions,
    // prefs, or internal numeric ids.
    return {
        publicId: user.publicId,
        username: user.username,
        displayName: user.displayName,
        bio: user.bio || "",
        avatarUrl: deriveAvatarUrl(user.avatarKey),
        robloxUserId: user.robloxUserId ?? null,
        createdAt: user.createdAt ?? null,
        role: user.role || "user"
    };
}

function validatePrefValue(key, value) {
    if (Object.prototype.hasOwnProperty.call(PREF_ENUMS, key)) {
        return typeof value === "string" && PREF_ENUMS[key].includes(value)
            ? { ok: true, value }
            : { ok: false };
    }
    if (key === "subdivision") {
        if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 4) {
            return { ok: true, value: String(value) };
        }
        if (typeof value === "string" && PREF_SUBDIVISION_VALUES.includes(value)) {
            return { ok: true, value };
        }
        return { ok: false };
    }
    if (PREF_BOOL_KEYS.includes(key)) {
        if (typeof value === "boolean") {
            return { ok: true, value };
        }
        if (value === "true") {
            return { ok: true, value: true };
        }
        if (value === "false") {
            return { ok: true, value: false };
        }
        return { ok: false };
    }
    if (key === "exportName") {
        if (typeof value === "string" && value.length <= MAX_EXPORT_NAME_LENGTH) {
            return { ok: true, value };
        }
        return { ok: false };
    }
    return { ok: false };
}

function validatePrefsInput(input, { dropInvalid = false } = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
        return { ok: false, error: "invalid", key: null, prefs: {} };
    }

    const prefs = {};
    for (const [key, value] of Object.entries(input)) {
        if (!PREF_KEYS.includes(key)) {
            if (dropInvalid) {
                continue;
            }
            return { ok: false, error: "unknown", key, prefs };
        }
        const validated = validatePrefValue(key, value);
        if (!validated.ok) {
            if (dropInvalid) {
                continue;
            }
            return { ok: false, error: "invalid", key, prefs };
        }
        prefs[key] = validated.value;
    }
    return { ok: true, prefs };
}

function sanitizeStoredPrefs(raw) {
    let value = raw;
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        } catch {
            value = null;
        }
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return {};
    }
    return validatePrefsInput(value, { dropInvalid: true }).prefs;
}

function getSessionRef(sessionId) {
    // Short opaque handle derived from the SHA-256 session id prefix; never
    // expose the raw token or the full session hash.
    return String(sessionId || "").slice(0, SESSION_REF_LENGTH);
}

function isAllowedOrigin(origin, corsOrigins = [], { production = false } = {}) {
    if (!origin) {
        return true;
    }
    if (Array.isArray(corsOrigins) && corsOrigins.length) {
        return corsOrigins.includes(origin);
    }
    // No allowlist configured: production never allows this (CORS_ORIGINS is
    // required there); development keeps the existing permissive behavior.
    return !production;
}

async function issueSession({
    repository,
    config,
    req,
    user,
    nowDate,
    getClientIp,
    clientIdentityMode
}) {
    const token = generateSessionToken();
    const id = hashSessionToken(token);
    const ttlDays = config.sessionTtlDays || SESSION_TTL_DAYS_DEFAULT;
    const ttlMs = ttlDays * 24 * 60 * 60 * 1000;
    const expiresAt = new Date(nowDate.getTime() + ttlMs);
    const ip = typeof getClientIp === "function"
        ? getClientIp(req, clientIdentityMode)
        : "";

    await repository.createSession({
        id,
        userId: user.id,
        userAgent: String(req.get("user-agent") || "").slice(0, 255),
        ipPrefix: getIpPrefix(ip),
        expiresAt,
        lastUsedAt: nowDate,
        createdAt: nowDate
    });

    return { token, id, ttlMs };
}

async function safeAudit(repository, entry, log) {
    try {
        await repository.createAuditLog(entry);
    } catch (error) {
        if (typeof log === "function") {
            log("[auth] audit log write failed:", error && error.message);
        }
    }
}

function unavailableResponse(res, lang) {
    return res.status(503).json({
        success: false,
        code: "auth_unavailable",
        message: t(lang, "auth.unavailable")
    });
}

function createAuthRouter(options = {}) {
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

    const router = express.Router();

    // Availability gate: stateless runs keep /api/health and /api/roblox/*
    // working while /api/auth/* answers 503.
    router.use((req, res, next) => {
        if (!config.available) {
            return unavailableResponse(res, getLang(req));
        }
        return next();
    });

    // CSRF guard for state-changing auth routes: when an Origin header is
    // present it must exactly match an allowlisted CORS origin.
    router.use((req, res, next) => {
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
    });

    // Passkey sign-in routes (strict auth limiter applied by server.js).
    const passkeyService = options.passkeyService || createPasskeyService({
        repository,
        config,
        now,
        log,
        webauthn: options.webauthn,
        getClientIp,
        clientIdentityMode,
        sessionHelpers: { issueSession, setSessionCookie, toSelfUser, safeAudit }
    });
    attachPasskeyAuthRoutes(router, { service: passkeyService });

    // Discord OAuth2 routes (graceful 503 when unconfigured).
    const oauthService = options.oauthService || createOauthService({
        repository,
        config,
        now,
        log,
        fetch: options.fetch,
        oauthTimeoutMs: options.oauthTimeoutMs,
        frontendOrigin: options.frontendOrigin,
        siteSettings,
        getClientIp,
        clientIdentityMode,
        sessionHelpers: { issueSession, setSessionCookie, toSelfUser, safeAudit }
    });
    attachDiscordAuthRoutes(router, { service: oauthService, config });

    router.post("/register", async (req, res) => {
        const lang = getLang(req);
        if (siteSettings && typeof siteSettings.getSnapshot === "function") {
            try {
                const snapshot = await siteSettings.getSnapshot();
                if (snapshot && snapshot.registrationsPaused) {
                    return res.status(503).json({
                        success: false,
                        code: "registrations_paused",
                        message: t(lang, "site.registrations_paused")
                    });
                }
            } catch {
                // Fail open on cache/read errors; registration still has its
                // own validation and database uniqueness guards.
            }
        }
        const body = req.body && typeof req.body === "object" ? req.body : {};

        const username = typeof body.username === "string"
            ? body.username.trim().toLowerCase()
            : "";
        if (!USERNAME_RE.test(username)) {
            return res.status(400).json({
                success: false,
                message: t(lang, "auth.invalid_username")
            });
        }

        const email = typeof body.email === "string"
            ? body.email.trim().toLowerCase()
            : "";
        if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
            return res.status(400).json({
                success: false,
                message: t(lang, "auth.invalid_email")
            });
        }

        const password = typeof body.password === "string" ? body.password : "";
        if (
            password.length < MIN_PASSWORD_LENGTH ||
            password.length > MAX_PASSWORD_LENGTH
        ) {
            return res.status(400).json({
                success: false,
                message: t(lang, "auth.invalid_password")
            });
        }

        let displayName = username;
        if (body.displayName !== undefined && body.displayName !== null) {
            if (typeof body.displayName !== "string") {
                return res.status(400).json({
                    success: false,
                    message: t(lang, "auth.invalid_display_name")
                });
            }
            const trimmed = body.displayName.trim();
            if (trimmed.length > 48) {
                return res.status(400).json({
                    success: false,
                    message: t(lang, "auth.invalid_display_name")
                });
            }
            if (trimmed) {
                displayName = trimmed;
            }
        }

        try {
            if (await repository.findUserByUsername(username)) {
                return res.status(409).json({
                    success: false,
                    message: t(lang, "auth.username_taken")
                });
            }
            if (await repository.findUserByEmail(email)) {
                return res.status(409).json({
                    success: false,
                    message: t(lang, "auth.email_taken")
                });
            }

            const nowDate = now();
            const passwordHash = await hashPassword(password);

            let user;
            try {
                user = await repository.createUser({
                    publicId: generatePublicId(),
                    username,
                    displayName,
                    email,
                    emailVerifiedAt: null,
                    passwordHash,
                    role: "user",
                    status: "active",
                    robloxUserId: null,
                    bio: "",
                    prefsJson: null,
                    createdAt: nowDate,
                    updatedAt: nowDate,
                    lastLoginAt: null
                });
            } catch (error) {
                if (error && error.code === "ER_DUP_ENTRY") {
                    return res.status(409).json({
                        success: false,
                        message: t(lang, "auth.account_exists")
                    });
                }
                throw error;
            }

            const session = await issueSession({
                repository,
                config,
                req,
                user,
                nowDate,
                getClientIp,
                clientIdentityMode
            });
            setSessionCookie(res, session.token, config, session.ttlMs);

            await safeAudit(repository, {
                actorUserId: user.id,
                targetType: "user",
                targetId: user.publicId,
                action: "auth.register",
                metadata: { username: user.username },
                createdAt: nowDate
            }, log);

            return res.status(201).json({
                success: true,
                message: t(lang, "auth.registered"),
                user: toSelfUser(user)
            });
        } catch (error) {
            log("[auth] register failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.post("/login", async (req, res) => {
        const lang = getLang(req);
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const identifier = typeof body.identifier === "string"
            ? body.identifier.trim().toLowerCase()
            : "";
        const password = typeof body.password === "string" ? body.password : "";

        if (!identifier || !password) {
            return res.status(400).json({
                success: false,
                message: t(lang, "auth.missing_credentials")
            });
        }

        try {
            const user = identifier.includes("@")
                ? await repository.findUserByEmail(identifier)
                : await repository.findUserByUsername(identifier);

            if (!user || !user.passwordHash) {
                // Burn comparable scrypt time for unknown accounts.
                await verifyPassword(password, DUMMY_PASSWORD_HASH);
                return res.status(401).json({
                    success: false,
                    message: t(lang, "auth.invalid_credentials")
                });
            }

            const valid = await verifyPassword(password, user.passwordHash);
            if (!valid) {
                return res.status(401).json({
                    success: false,
                    message: t(lang, "auth.invalid_credentials")
                });
            }

            if (user.status === "suspended") {
                return res.status(403).json({
                    success: false,
                    message: t(lang, "auth.suspended")
                });
            }

            const nowDate = now();
            await repository.updateLastLogin(user.id, nowDate);
            user.lastLoginAt = nowDate;

            const session = await issueSession({
                repository,
                config,
                req,
                user,
                nowDate,
                getClientIp,
                clientIdentityMode
            });
            setSessionCookie(res, session.token, config, session.ttlMs);

            await safeAudit(repository, {
                actorUserId: user.id,
                targetType: "user",
                targetId: user.publicId,
                action: "auth.login",
                metadata: { username: user.username },
                createdAt: nowDate
            }, log);

            return res.json({
                success: true,
                message: t(lang, "auth.logged_in"),
                user: toSelfUser(user)
            });
        } catch (error) {
            log("[auth] login failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.post("/logout", async (req, res) => {
        const lang = getLang(req);
        const cookies = parseCookies(req.headers.cookie);
        const rawToken = cookies[config.sessionCookieName];

        if (rawToken) {
            try {
                await repository.deleteSession(hashSessionToken(rawToken));
            } catch (error) {
                log("[auth] logout delete failed:", error && error.message);
            }
        }

        clearSessionCookieOnResponse(res, config);
        return res.json({
            success: true,
            message: t(lang, "auth.logged_out")
        });
    });

    router.get("/me", async (req, res) => {
        const lang = getLang(req);
        try {
            const cookies = parseCookies(req.headers.cookie);
            const rawToken = cookies[config.sessionCookieName];

            if (!rawToken) {
                return res.json({
                    success: true,
                    authenticated: false,
                    user: null
                });
            }

            const sessionId = hashSessionToken(rawToken);
            const found = await repository.findSessionWithUser(sessionId);
            const nowDate = now();

            if (!found || !found.session || !found.user) {
                if (found) {
                    await repository.deleteSession(sessionId).catch(() => {});
                }
                clearSessionCookieOnResponse(res, config);
                return res.json({
                    success: true,
                    authenticated: false,
                    user: null
                });
            }

            const expiresAt = new Date(found.session.expiresAt).getTime();
            if (!Number.isFinite(expiresAt) || expiresAt <= nowDate.getTime()) {
                await repository.deleteSession(sessionId).catch(() => {});
                clearSessionCookieOnResponse(res, config);
                return res.json({
                    success: true,
                    authenticated: false,
                    user: null
                });
            }

            if (found.user.status !== "active") {
                await repository.deleteSession(sessionId).catch(() => {});
                clearSessionCookieOnResponse(res, config);
                return res.json({
                    success: true,
                    authenticated: false,
                    user: null
                });
            }

            await repository.touchSession(sessionId, nowDate).catch(() => {});

            return res.json({
                success: true,
                authenticated: true,
                user: toSelfUser(found.user)
            });
        } catch (error) {
            log("[auth] me failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    return router;
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeRobloxUserId(raw) {
    if (raw === null || raw === "") {
        return { ok: true, value: null };
    }
    let text;
    if (typeof raw === "number") {
        if (!Number.isInteger(raw) || raw < 0 || !Number.isSafeInteger(raw)) {
            return { ok: false };
        }
        text = String(raw);
    } else if (typeof raw === "string") {
        text = raw.trim();
    } else {
        return { ok: false };
    }
    if (!/^\d{1,20}$/.test(text)) {
        return { ok: false };
    }
    try {
        if (BigInt(text) > MAX_ROBLOX_USER_ID) {
            return { ok: false };
        }
    } catch {
        return { ok: false };
    }
    return { ok: true, value: text };
}

function createSessionMiddleware(options = {}) {
    const {
        repository,
        config = {},
        now = () => new Date(),
        log = () => {},
        label = "account"
    } = options;

    return async function sessionMiddleware(req, res, next) {
        const lang = getLang(req);
        try {
            const cookies = parseCookies(req.headers.cookie);
            const rawToken = cookies[config.sessionCookieName];
            if (!rawToken) {
                return res.status(401).json({
                    success: false,
                    code: "auth_required",
                    message: t(lang, "auth.required")
                });
            }

            const sessionId = hashSessionToken(rawToken);
            const found = await repository.findSessionWithUser(sessionId);
            const nowDate = now();

            if (!found || !found.session || !found.user) {
                if (found) {
                    await repository.deleteSession(sessionId).catch(() => {});
                }
                clearSessionCookieOnResponse(res, config);
                return res.status(401).json({
                    success: false,
                    code: "auth_required",
                    message: t(lang, "auth.required")
                });
            }

            const expiresAt = new Date(found.session.expiresAt).getTime();
            if (!Number.isFinite(expiresAt) || expiresAt <= nowDate.getTime()) {
                await repository.deleteSession(sessionId).catch(() => {});
                clearSessionCookieOnResponse(res, config);
                return res.status(401).json({
                    success: false,
                    code: "auth_required",
                    message: t(lang, "auth.required")
                });
            }

            if (found.user.status !== "active") {
                await repository.deleteSession(sessionId).catch(() => {});
                clearSessionCookieOnResponse(res, config);
                return res.status(401).json({
                    success: false,
                    code: "auth_required",
                    message: t(lang, "auth.required")
                });
            }

            await repository.touchSession(sessionId, nowDate).catch(() => {});
            req.auth = {
                user: found.user,
                session: found.session,
                sessionId,
                nowDate
            };
            return next();
        } catch (error) {
            log(`[${label}] session lookup failed:`, error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    };
}

function createAccountRouter(options = {}) {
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
        skip(req) {
            return req.method === "POST" && req.path === "/password";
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

    // Multipart upload routes (/avatar, /assets/upload) carry their own
    // availability + CSRF + session + upload-rate-limit chain and must be
    // mounted before the JSON content-type guard below.
    if (options.uploadRouter !== false) {
        const uploadRouter = options.uploadRouter || require("./media").createUploadRouter({
            repository,
            config,
            corsOrigins,
            production,
            getClientIp,
            clientIdentityMode,
            now,
            log,
            siteSettings,
            mediaService: options.mediaService,
            storage: options.storage,
            storageConfig: options.storageConfig,
            pool: options.pool
        });
        router.use(uploadRouter);
    }

    // Availability gate: 503 when AUTH_ENABLED=false or DB is unconfigured.
    router.use((req, res, next) => {
        if (!config.available) {
            return unavailableResponse(res, getLang(req));
        }
        return next();
    });

    // CSRF guard for state-changing account routes (when Origin is present).
    router.use((req, res, next) => {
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
    });

    // JSON body/content-type validation on mutations. DELETE may omit a body;
    // if it sends one, it must be JSON.
    router.use((req, res, next) => {
        if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
            return next();
        }
        const lang = getLang(req);
        const hasBodyHeader = Boolean(
            req.headers["content-type"] ||
            req.headers["content-length"] ||
            req.headers["transfer-encoding"]
        );
        if (req.method === "DELETE" && !hasBodyHeader) {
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
    });

    // Require a valid, active session cookie.
    router.use(createSessionMiddleware({
        repository,
        config,
        now,
        log,
        label: "account"
    }));

    // Generous per-account limiter for normal authenticated account endpoints.
    // Keyed by authenticated account ID (IP fallback), separate from the strict
    // per-IP credential limiter on login/register/password-change. The password
    // route is excluded here because the strict limiter covers it.
    router.use(accountRateLimiter);

    // Passkey and OAuth account management routes (session + account limiter).
    const passkeyService = options.passkeyService || createPasskeyService({
        repository,
        config,
        now,
        log,
        webauthn: options.webauthn,
        getClientIp,
        clientIdentityMode,
        sessionHelpers: { issueSession, setSessionCookie, toSelfUser, safeAudit }
    });
    attachPasskeyAccountRoutes(router, { service: passkeyService });

    const oauthService = options.oauthService || createOauthService({
        repository,
        config,
        now,
        log,
        fetch: options.fetch,
        oauthTimeoutMs: options.oauthTimeoutMs,
        frontendOrigin: options.frontendOrigin,
        siteSettings,
        getClientIp,
        clientIdentityMode,
        sessionHelpers: { issueSession, setSessionCookie, toSelfUser, safeAudit }
    });
    attachOauthAccountRoutes(router, { service: oauthService });

    // Published Assets owner routes (session + CSRF + account limiter; no API keys).
    const assetService = options.assetService || require("./assets").createAssetsService({
        repository,
        config,
        now,
        log,
        storage: options.storage,
        mediaService: options.mediaService,
        storageConfig: options.storageConfig
    });
    attachAccountAssetRoutes(router, { service: assetService });

    router.patch("/profile", async (req, res) => {
        const lang = getLang(req);
        const body = isPlainObject(req.body) ? req.body : {};
        const hasOwn = (key) => Object.prototype.hasOwnProperty.call(body, key);

        const hasDisplayName = hasOwn("displayName") || hasOwn("display_name");
        const hasBio = hasOwn("bio");
        const hasRoblox = hasOwn("robloxUserId") || hasOwn("roblox_user_id");

        if (!hasDisplayName && !hasBio && !hasRoblox) {
            return res.status(400).json({
                success: false,
                message: t(lang, "account.no_changes")
            });
        }

        const current = req.auth.user;
        let nextDisplayName = current.displayName || current.username;
        let nextBio = current.bio || "";
        let nextRobloxUserId = current.robloxUserId ?? null;
        const changedFields = [];

        if (hasDisplayName) {
            const raw = hasOwn("displayName") ? body.displayName : body.display_name;
            if (typeof raw !== "string") {
                return res.status(400).json({
                    success: false,
                    message: t(lang, "account.invalid_display_name")
                });
            }
            const trimmed = raw.trim();
            if (trimmed.length < 1 || trimmed.length > 48) {
                return res.status(400).json({
                    success: false,
                    message: t(lang, "account.invalid_display_name")
                });
            }
            nextDisplayName = trimmed;
            changedFields.push("displayName");
        }

        if (hasBio) {
            if (typeof body.bio !== "string") {
                return res.status(400).json({
                    success: false,
                    message: t(lang, "account.invalid_bio")
                });
            }
            const trimmed = body.bio.trim();
            if (trimmed.length > 280) {
                return res.status(400).json({
                    success: false,
                    message: t(lang, "account.invalid_bio")
                });
            }
            nextBio = trimmed;
            changedFields.push("bio");
        }

        if (hasRoblox) {
            const raw = hasOwn("robloxUserId") ? body.robloxUserId : body.roblox_user_id;
            const normalized = normalizeRobloxUserId(raw);
            if (!normalized.ok) {
                return res.status(400).json({
                    success: false,
                    message: t(lang, "account.invalid_roblox_user_id")
                });
            }
            nextRobloxUserId = normalized.value;
            changedFields.push("robloxUserId");
        }

        try {
            const nowDate = now();
            const updated = await repository.updateUserProfile(
                current.id,
                {
                    displayName: nextDisplayName,
                    bio: nextBio,
                    robloxUserId: nextRobloxUserId
                },
                nowDate
            );
            await safeAudit(repository, {
                actorUserId: current.id,
                targetType: "user",
                targetId: current.publicId,
                action: "profile_updated",
                metadata: { fields: changedFields },
                createdAt: nowDate
            }, log);
            return res.json({
                success: true,
                message: t(lang, "account.profile_updated"),
                user: toSelfUser(updated || { ...current, displayName: nextDisplayName, bio: nextBio, robloxUserId: nextRobloxUserId })
            });
        } catch (error) {
            log("[account] profile update failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.post("/password", async (req, res) => {
        const lang = getLang(req);
        const body = isPlainObject(req.body) ? req.body : {};
        const currentPassword = typeof body.currentPassword === "string"
            ? body.currentPassword
            : "";
        const newPassword = typeof body.newPassword === "string"
            ? body.newPassword
            : "";

        if (!currentPassword) {
            return res.status(400).json({
                success: false,
                message: t(lang, "account.current_password_required")
            });
        }
        if (
            newPassword.length < MIN_PASSWORD_LENGTH ||
            newPassword.length > MAX_PASSWORD_LENGTH
        ) {
            return res.status(400).json({
                success: false,
                message: t(lang, "auth.invalid_password")
            });
        }

        const user = req.auth.user;
        try {
            const valid = user.passwordHash
                ? await verifyPassword(currentPassword, user.passwordHash)
                : false;
            if (!valid) {
                return res.status(401).json({
                    success: false,
                    code: "invalid_current_password",
                    message: t(lang, "account.invalid_current_password")
                });
            }

            const nowDate = now();
            const passwordHash = await hashPassword(newPassword);
            await repository.updatePasswordHash(user.id, passwordHash, nowDate);
            const revokedSessions = await repository.deleteOtherSessions(
                user.id,
                req.auth.sessionId
            );
            await safeAudit(repository, {
                actorUserId: user.id,
                targetType: "user",
                targetId: user.publicId,
                action: "password_changed",
                metadata: { revokedSessions },
                createdAt: nowDate
            }, log);
            return res.json({
                success: true,
                message: t(lang, "account.password_changed"),
                revokedSessions
            });
        } catch (error) {
            log("[account] password change failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.get("/sessions", async (req, res) => {
        const lang = getLang(req);
        try {
            const nowDate = now();
            const sessions = await repository.listSessionsByUserId(
                req.auth.user.id,
                nowDate
            );
            const active = (sessions || [])
                .filter((session) => {
                    const expires = new Date(session.expiresAt).getTime();
                    return Number.isFinite(expires) && expires > nowDate.getTime();
                })
                .map((session) => ({
                    ref: getSessionRef(session.id),
                    userAgent: session.userAgent || "",
                    ipPrefix: session.ipPrefix || "",
                    createdAt: session.createdAt,
                    lastUsedAt: session.lastUsedAt,
                    expiresAt: session.expiresAt,
                    isCurrent: session.id === req.auth.sessionId
                }));
            return res.json({
                success: true,
                sessions: active
            });
        } catch (error) {
            log("[account] session list failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.delete("/sessions/:sessionRef", async (req, res) => {
        const lang = getLang(req);
        const ref = typeof req.params.sessionRef === "string"
            ? req.params.sessionRef.trim().toLowerCase()
            : "";
        if (!/^[a-f0-9]{16}$/.test(ref)) {
            return res.status(404).json({
                success: false,
                message: t(lang, "account.session_not_found")
            });
        }

        try {
            const nowDate = now();
            const sessions = await repository.listSessionsByUserId(
                req.auth.user.id,
                nowDate
            );
            const target = (sessions || []).find(
                (session) => getSessionRef(session.id) === ref
            );
            if (!target) {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "account.session_not_found")
                });
            }

            const deleted = await repository.deleteSessionForUser(
                target.id,
                req.auth.user.id
            );
            if (!deleted) {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "account.session_not_found")
                });
            }

            const isCurrent = target.id === req.auth.sessionId;
            if (isCurrent) {
                clearSessionCookieOnResponse(res, config);
            }
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "session",
                targetId: ref,
                action: "session_revoked",
                metadata: { current: isCurrent },
                createdAt: nowDate
            }, log);
            return res.json({
                success: true,
                message: t(lang, "account.session_revoked")
            });
        } catch (error) {
            log("[account] session revoke failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.post("/sessions/revoke-others", async (req, res) => {
        const lang = getLang(req);
        try {
            const nowDate = now();
            const revoked = await repository.deleteOtherSessions(
                req.auth.user.id,
                req.auth.sessionId
            );
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "user",
                targetId: req.auth.user.publicId,
                action: "sessions_revoked_others",
                metadata: { revoked },
                createdAt: nowDate
            }, log);
            return res.json({
                success: true,
                message: t(lang, "account.sessions_revoked_others"),
                revoked
            });
        } catch (error) {
            log("[account] revoke-others failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.get("/prefs", (req, res) => {
        return res.json({
            success: true,
            prefs: sanitizeStoredPrefs(req.auth.user.prefsJson)
        });
    });

    router.put("/prefs", async (req, res) => {
        const lang = getLang(req);
        const body = isPlainObject(req.body) ? req.body : {};
        const input = body.prefs !== undefined ? body.prefs : body;
        if (!isPlainObject(input)) {
            return res.status(400).json({
                success: false,
                message: t(lang, "account.invalid_prefs", { key: "" })
            });
        }

        const validation = validatePrefsInput(input);
        if (!validation.ok) {
            const key = validation.key || "";
            const isUnknown = validation.error === "unknown";
            return res.status(400).json({
                success: false,
                code: isUnknown ? "unknown_pref" : "invalid_pref",
                message: t(
                    lang,
                    isUnknown ? "account.unknown_prefs" : "account.invalid_prefs",
                    { key }
                )
            });
        }

        try {
            const nowDate = now();
            const existing = sanitizeStoredPrefs(req.auth.user.prefsJson);
            const nextPrefs = { ...existing, ...validation.prefs };
            const updated = await repository.updatePrefsJson(
                req.auth.user.id,
                nextPrefs,
                nowDate
            );
            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "user",
                targetId: req.auth.user.publicId,
                action: "prefs_updated",
                metadata: { keys: Object.keys(validation.prefs) },
                createdAt: nowDate
            }, log);
            return res.json({
                success: true,
                message: t(lang, "account.prefs_updated"),
                prefs: sanitizeStoredPrefs(updated ? updated.prefsJson : nextPrefs)
            });
        } catch (error) {
            log("[account] prefs update failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.get("/api-keys", async (req, res) => {
        const lang = getLang(req);
        try {
            const keys = await repository.listApiKeysByUserId(req.auth.user.id);
            const publicKeys = (keys || []).map(toPublicApiKey);
            return res.json({
                success: true,
                keys: publicKeys,
                apiKeys: publicKeys
            });
        } catch (error) {
            log("[account] api key list failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.post("/api-keys", async (req, res) => {
        const lang = getLang(req);
        const body = isPlainObject(req.body) ? req.body : {};
        const validation = validateNewApiKeyInput(body);
        if (!validation.ok) {
            return res.status(400).json({
                success: false,
                message: t(
                    lang,
                    validation.error === "invalid_expiry"
                        ? "account.api_key_invalid_expiry"
                        : "account.api_key_invalid_name"
                )
            });
        }

        try {
            const nowDate = now();
            const roleLimits = getRoleLimits(req.auth.user.role);
            const activeCount = await repository.countActiveApiKeys(
                req.auth.user.id,
                nowDate
            );
            if (activeCount >= roleLimits.maxApiKeys) {
                return res.status(409).json({
                    success: false,
                    code: "api_key_limit",
                    message: t(lang, "account.api_key_limit")
                });
            }

            const material = generateApiKeyMaterial();
            const expiresAt = validation.expiresInDays
                ? new Date(nowDate.getTime() + validation.expiresInDays * 86_400_000)
                : null;
            const created = await repository.createApiKey({
                publicId: material.publicId,
                userId: req.auth.user.id,
                name: validation.name,
                keyPrefix: material.keyPrefix,
                keyHash: material.keyHash,
                scopes: [...DEFAULT_API_KEY_SCOPES],
                rateLimitMax: roleLimits.apiKeyRateLimitMax,
                requestCount: 0,
                lastUsedAt: null,
                expiresAt,
                revokedAt: null,
                createdAt: nowDate
            });

            await safeAudit(repository, {
                actorUserId: req.auth.user.id,
                targetType: "api_key",
                targetId: material.publicId,
                action: "api_key_created",
                metadata: {
                    name: validation.name,
                    keyPrefix: material.keyPrefix,
                    expiresAt
                },
                createdAt: nowDate
            }, log);

            return res.status(201).json({
                success: true,
                message: t(lang, "account.api_key_created"),
                apiKey: material.raw,
                key: toPublicApiKey(created || {
                    publicId: material.publicId,
                    name: validation.name,
                    keyPrefix: material.keyPrefix,
                    scopes: [...DEFAULT_API_KEY_SCOPES],
                    rateLimitMax: roleLimits.apiKeyRateLimitMax,
                    requestCount: 0,
                    lastUsedAt: null,
                    expiresAt,
                    revokedAt: null,
                    createdAt: nowDate
                })
            });
        } catch (error) {
            log("[account] api key create failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    router.delete("/api-keys/:publicId", async (req, res) => {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        if (!publicId) {
            return res.status(404).json({
                success: false,
                message: t(lang, "account.api_key_not_found")
            });
        }

        try {
            const key = await repository.findApiKeyByPublicIdForUser(
                publicId,
                req.auth.user.id
            );
            if (!key) {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "account.api_key_not_found")
                });
            }

            const nowDate = now();
            if (!key.revokedAt) {
                await repository.revokeApiKeyForUser(
                    publicId,
                    req.auth.user.id,
                    nowDate
                );
                await safeAudit(repository, {
                    actorUserId: req.auth.user.id,
                    targetType: "api_key",
                    targetId: publicId,
                    action: "api_key_revoked",
                    metadata: {
                        name: key.name,
                        keyPrefix: key.keyPrefix
                    },
                    createdAt: nowDate
                }, log);
            }

            return res.json({
                success: true,
                message: t(lang, "account.api_key_revoked")
            });
        } catch (error) {
            log("[account] api key revoke failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    });

    return router;
}

function createPublicUserHandler(options = {}) {
    const {
        repository,
        config = {},
        log = () => {}
    } = options;

    return async function publicUserHandler(req, res) {
        const lang = getLang(req);
        if (!config.available) {
            return unavailableResponse(res, lang);
        }

        const username = typeof req.params.username === "string"
            ? req.params.username.trim().toLowerCase()
            : "";
        if (!USERNAME_RE.test(username)) {
            return res.status(404).json({
                success: false,
                message: t(lang, "auth.user_not_found")
            });
        }

        try {
            const user = await repository.findUserByUsername(username);
            if (!user || user.status !== "active") {
                return res.status(404).json({
                    success: false,
                    message: t(lang, "auth.user_not_found")
                });
            }
            return res.json({
                success: true,
                user: toPublicUser(user)
            });
        } catch (error) {
            log("[auth] public profile lookup failed:", error && error.message);
            return res.status(500).json({
                success: false,
                message: t(lang, "error.internal")
            });
        }
    };
}

function createProvidersHandler(options = {}) {
    const config = options.config || {};
    return function providersHandler(req, res) {
        res.json({
            success: true,
            authEnabled: Boolean(config.enabled),
            passkeys: Boolean(config.available && config.webauthnEnabled),
            discord: Boolean(config.available && config.discordEnabled)
        });
    };
}

module.exports = {
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    SCRYPT_KEYLEN,
    USERNAME_RE,
    EMAIL_RE,
    DUMMY_PASSWORD_HASH,
    hashPassword,
    hashPasswordSync,
    verifyPassword,
    generatePublicId,
    generateSessionToken,
    hashSessionToken,
    parseCookies,
    serializeSessionCookie,
    clearSessionCookie,
    getIpPrefix,
    toSelfUser,
    toPublicUser,
    isAllowedOrigin,
    validatePrefsInput,
    sanitizeStoredPrefs,
    getSessionRef,
    issueSession,
    setSessionCookie,
    safeAudit,
    createSessionMiddleware,
    createAuthRouter,
    createAccountRouter,
    createPublicUserHandler,
    createProvidersHandler
};
