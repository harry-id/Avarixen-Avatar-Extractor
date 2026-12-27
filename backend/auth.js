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
        createdAt: user.createdAt ?? null,
        lastLoginAt: user.lastLoginAt ?? null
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
        robloxUserId: user.robloxUserId ?? null,
        createdAt: user.createdAt ?? null,
        role: user.role || "user"
    };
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

    router.post("/register", async (req, res) => {
        const lang = getLang(req);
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
    createAuthRouter,
    createPublicUserHandler
};
