"use strict";

// Discord OAuth2 (Authorization Code + PKCE) and linked-account management.
//
// One-time state values are stored hashed in auth_challenges (kind
// 'oauth_state', 10 min TTL) and consumed atomically on callback. Discord
// login never auto-links to an existing password account by matching email.

const crypto = require("crypto");
const { getLang, t } = require("./i18n");

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const OAUTH_FETCH_TIMEOUT_MS = 10_000;
const DISCORD_AUTHORIZE_URL = "https://discord.com/oauth2/authorize";
const DISCORD_TOKEN_URL = "https://discord.com/api/oauth2/token";
const DISCORD_USER_URL = "https://discord.com/api/users/@me";
const USERNAME_RE = /^[a-z0-9_-]{3,24}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function hashToken(token) {
    return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function isDiscordConfigured(config = {}) {
    return Boolean(
        config.discordEnabled &&
        config.discordClientId &&
        config.discordClientSecret &&
        config.discordRedirectUri
    );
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

function sanitizeDiscordUsername(raw) {
    let base = String(raw || "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "");
    if (base.length < 3) {
        base = `discord_${base}`.replace(/_+/g, "_").replace(/^_+|_+$/g, "");
    }
    base = base.slice(0, 24);
    while (base.length < 3) {
        base += "0";
    }
    if (!USERNAME_RE.test(base)) {
        base = "discord_user";
    }
    return base;
}

async function generateUniqueUsername(repository, raw) {
    const base = sanitizeDiscordUsername(raw);
    let candidate = base;
    let suffix = 1;
    while (await repository.findUserByUsername(candidate)) {
        const suffixText = `_${suffix++}`;
        candidate = `${base.slice(0, Math.max(1, 24 - suffixText.length))}${suffixText}`;
    }
    return candidate;
}

function resolveSessionHelpers(sessionHelpers) {
    if (sessionHelpers && typeof sessionHelpers.issueSession === "function") {
        return sessionHelpers;
    }
    const auth = require("./auth");
    return {
        issueSession: auth.issueSession,
        setSessionCookie: auth.setSessionCookie,
        toSelfUser: auth.toSelfUser,
        safeAudit: auth.safeAudit
    };
}

function createOauthService(options = {}) {
    const repository = options.repository;
    const config = options.config || {};
    const siteSettings = options.siteSettings || null;
    const now = typeof options.now === "function" ? options.now : () => new Date();
    const log = typeof options.log === "function" ? options.log : () => {};
    const sessionHelpers = resolveSessionHelpers(options.sessionHelpers);
    const fetchImpl = typeof options.fetch === "function"
        ? options.fetch
        : (...args) => fetch(...args);
    const timeoutMs = options.oauthTimeoutMs || OAUTH_FETCH_TIMEOUT_MS;
    const frontendOrigin = String(
        options.frontendOrigin || config.webauthnOrigin || "https://rblx.harrycore.web.id"
    ).replace(/\/+$/, "");

    function fail(res, lang, status, code, key) {
        return res.status(status).json({
            success: false,
            code,
            message: t(lang, key)
        });
    }

    function redirectError(res, code) {
        return res.redirect(
            302,
            `${frontendOrigin}/?oauth_error=${encodeURIComponent(code)}`
        );
    }

    async function fetchWithTimeout(url, init = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            return await fetchImpl(url, { ...init, signal: controller.signal });
        } finally {
            clearTimeout(timer);
        }
    }

    async function resolveSession(req) {
        try {
            const cookies = parseCookies(req.headers.cookie);
            const rawToken = cookies[config.sessionCookieName || "aae_session"];
            if (!rawToken) {
                return null;
            }
            const sessionId = crypto.createHash("sha256").update(String(rawToken)).digest("hex");
            const found = await repository.findSessionWithUser(sessionId);
            if (!found || !found.session || !found.user) {
                return null;
            }
            const nowDate = now();
            const expiresAt = new Date(found.session.expiresAt).getTime();
            if (!Number.isFinite(expiresAt) || expiresAt <= nowDate.getTime()) {
                await repository.deleteSession(sessionId).catch(() => {});
                return null;
            }
            if (found.user.status !== "active") {
                await repository.deleteSession(sessionId).catch(() => {});
                return null;
            }
            await repository.touchSession(sessionId, nowDate).catch(() => {});
            return found;
        } catch (error) {
            log("[oauth] session lookup failed:", error && error.message);
            return null;
        }
    }

    async function audit(entry) {
        try {
            if (typeof sessionHelpers.safeAudit === "function") {
                await sessionHelpers.safeAudit(repository, entry, log);
            } else {
                await repository.createAuditLog(entry);
            }
        } catch (error) {
            log("[oauth] audit log write failed:", error && error.message);
        }
    }

    async function start(req, res) {
        const lang = getLang(req);
        if (!isDiscordConfigured(config)) {
            return fail(res, lang, 503, "discord_unavailable", "oauth.discord_unavailable");
        }

        const modeRaw = req.query.mode === undefined
            ? "login"
            : String(req.query.mode || "").trim().toLowerCase();
        if (modeRaw !== "login" && modeRaw !== "link") {
            return fail(res, lang, 400, "invalid_mode", "oauth.invalid_mode");
        }

        let linkUserId = null;
        if (modeRaw === "link") {
            const session = await resolveSession(req);
            if (!session || !session.user) {
                return fail(res, lang, 401, "auth_required", "auth.required");
            }
            linkUserId = session.user.id;
        }

        try {
            const state = crypto.randomBytes(32).toString("base64url");
            const codeVerifier = crypto.randomBytes(32).toString("base64url");
            const codeChallenge = crypto
                .createHash("sha256")
                .update(codeVerifier)
                .digest("base64url");
            const nowDate = now();
            await repository.createChallenge({
                id: hashToken(state),
                userId: linkUserId,
                kind: "oauth_state",
                payload: {
                    mode: modeRaw,
                    codeVerifier,
                    linkUserId
                },
                expiresAt: new Date(nowDate.getTime() + OAUTH_STATE_TTL_MS),
                createdAt: nowDate
            });

            const url = new URL(DISCORD_AUTHORIZE_URL);
            url.searchParams.set("response_type", "code");
            url.searchParams.set("client_id", config.discordClientId);
            url.searchParams.set("redirect_uri", config.discordRedirectUri);
            url.searchParams.set("scope", "identify email");
            url.searchParams.set("state", state);
            url.searchParams.set("code_challenge", codeChallenge);
            url.searchParams.set("code_challenge_method", "S256");
            return res.redirect(302, url.toString());
        } catch (error) {
            log("[oauth] start failed:", error && error.message);
            return fail(res, lang, 500, "oauth_error", "error.internal");
        }
    }

    async function callback(req, res) {
        const lang = getLang(req);
        if (!isDiscordConfigured(config)) {
            return fail(res, lang, 503, "discord_unavailable", "oauth.discord_unavailable");
        }

        if (req.query.error) {
            const providerError = String(req.query.error || "");
            return redirectError(
                res,
                providerError === "access_denied" ? "discord_denied" : "discord_error"
            );
        }

        const state = typeof req.query.state === "string" ? req.query.state : "";
        const code = typeof req.query.code === "string" ? req.query.code : "";
        if (!state) {
            return redirectError(res, "invalid_state");
        }
        if (!code) {
            return redirectError(res, "missing_code");
        }

        let challenge;
        try {
            challenge = await repository.consumeChallenge(
                hashToken(state),
                "oauth_state",
                now()
            );
        } catch (error) {
            log("[oauth] state consume failed:", error && error.message);
            return redirectError(res, "invalid_state");
        }
        if (!challenge) {
            return redirectError(res, "invalid_state");
        }

        const payload = challenge.payload && typeof challenge.payload === "object"
            ? challenge.payload
            : {};
        const mode = payload.mode === "link" ? "link" : "login";
        const codeVerifier = typeof payload.codeVerifier === "string" ? payload.codeVerifier : "";

        let tokenData;
        try {
            const tokenBody = new URLSearchParams({
                client_id: config.discordClientId,
                client_secret: config.discordClientSecret,
                grant_type: "authorization_code",
                code,
                redirect_uri: config.discordRedirectUri
            });
            if (codeVerifier) {
                tokenBody.set("code_verifier", codeVerifier);
            }
            const tokenResponse = await fetchWithTimeout(DISCORD_TOKEN_URL, {
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                    Accept: "application/json"
                },
                body: tokenBody.toString()
            });
            if (!tokenResponse || !tokenResponse.ok) {
                return redirectError(res, "discord_exchange_failed");
            }
            tokenData = await tokenResponse.json();
        } catch (error) {
            log("[oauth] token exchange failed:", error && error.message);
            return redirectError(res, "discord_exchange_failed");
        }

        const accessToken = tokenData && typeof tokenData.access_token === "string"
            ? tokenData.access_token
            : "";
        if (!accessToken) {
            return redirectError(res, "discord_exchange_failed");
        }

        let discordUser;
        try {
            const userResponse = await fetchWithTimeout(DISCORD_USER_URL, {
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    Accept: "application/json"
                }
            });
            if (!userResponse || !userResponse.ok) {
                return redirectError(res, "discord_profile_failed");
            }
            discordUser = await userResponse.json();
        } catch (error) {
            log("[oauth] profile fetch failed:", error && error.message);
            return redirectError(res, "discord_profile_failed");
        }

        if (
            !discordUser ||
            (typeof discordUser.id !== "string" && typeof discordUser.id !== "number")
        ) {
            return redirectError(res, "discord_profile_failed");
        }
        const providerUserId = String(discordUser.id).trim().slice(0, 64);
        if (!providerUserId) {
            return redirectError(res, "discord_profile_failed");
        }
        const providerUsername = String(discordUser.username || "").trim().slice(0, 64)
            || "discord_user";
        const nowDate = now();

        if (mode === "link") {
            const session = await resolveSession(req);
            if (!session || !session.user) {
                return redirectError(res, "auth_required");
            }
            const user = session.user;
            if (payload.linkUserId !== null && payload.linkUserId !== undefined
                && Number(payload.linkUserId) !== Number(user.id)) {
                return redirectError(res, "invalid_state");
            }

            const existingProvider = await repository.findOauthAccountByProvider(
                "discord",
                providerUserId
            );
            if (existingProvider && Number(existingProvider.userId) !== Number(user.id)) {
                return fail(res, lang, 409, "oauth_already_linked", "oauth.already_linked");
            }
            const existingForUser = await repository.findOauthAccountByUserAndProvider(
                user.id,
                "discord"
            );
            if (existingForUser) {
                if (existingForUser.providerUserId === providerUserId) {
                    return res.redirect(
                        302,
                        `${frontendOrigin}/u/${encodeURIComponent(user.username)}?oauth=linked`
                    );
                }
                return fail(res, lang, 409, "oauth_already_linked", "oauth.already_linked");
            }

            try {
                await repository.createOauthAccount({
                    userId: user.id,
                    provider: "discord",
                    providerUserId,
                    providerUsername,
                    createdAt: nowDate
                });
            } catch (error) {
                if (error && error.code === "ER_DUP_ENTRY") {
                    return fail(res, lang, 409, "oauth_already_linked", "oauth.already_linked");
                }
                throw error;
            }

            await audit({
                actorUserId: user.id,
                targetType: "user",
                targetId: user.publicId,
                action: "oauth_linked",
                metadata: { provider: "discord", providerUsername },
                createdAt: nowDate
            });

            return res.redirect(
                302,
                `${frontendOrigin}/u/${encodeURIComponent(user.username)}?oauth=linked`
            );
        }

        // Login mode.
        const existing = await repository.findOauthAccountByProvider("discord", providerUserId);
        if (existing) {
            const user = await repository.findUserById(existing.userId);
            if (!user) {
                return redirectError(res, "discord_profile_failed");
            }
            if (user.status === "suspended") {
                return fail(res, lang, 403, "account_suspended", "auth.suspended");
            }
            await repository.updateLastLogin(user.id, nowDate).catch(() => {});
            user.lastLoginAt = nowDate;
            const session = await sessionHelpers.issueSession({
                repository,
                config,
                req,
                user,
                nowDate,
                getClientIp: options.getClientIp,
                clientIdentityMode: options.clientIdentityMode
            });
            sessionHelpers.setSessionCookie(res, session.token, config, session.ttlMs);
            await audit({
                actorUserId: user.id,
                targetType: "user",
                targetId: user.publicId,
                action: "auth.login",
                metadata: { provider: "discord", username: user.username },
                createdAt: nowDate
            });
            return res.redirect(
                302,
                `${frontendOrigin}/u/${encodeURIComponent(user.username)}`
            );
        }

        const rawEmail = typeof discordUser.email === "string"
            ? discordUser.email.trim().toLowerCase()
            : "";
        const email = rawEmail && rawEmail.length <= 254 && EMAIL_RE.test(rawEmail)
            ? rawEmail
            : null;

        // Account-takeover safety: never auto-link an unrecognized Discord login
        // to an existing account just because the email matches.
        if (email) {
            const emailOwner = await repository.findUserByEmail(email);
            if (emailOwner) {
                return redirectError(res, "discord_email_in_use");
            }
        }

        // Existing linked users above can still sign in; only NEW account
        // creation is blocked while registrations are paused.
        if (siteSettings && typeof siteSettings.getSnapshot === "function") {
            try {
                const snapshot = await siteSettings.getSnapshot();
                if (snapshot && snapshot.registrationsPaused) {
                    return fail(res, lang, 503, "registrations_paused", "site.registrations_paused");
                }
            } catch {
                // Fail open on cache read errors.
            }
        }

        const username = await generateUniqueUsername(repository, discordUser.username);
        const displayName = String(
            discordUser.global_name || discordUser.username || username
        ).trim().slice(0, 48) || username;

        let user;
        try {
            user = await repository.createUser({
                publicId: crypto.randomBytes(12).toString("base64url"),
                username,
                displayName,
                email,
                emailVerifiedAt: email && discordUser.verified === true ? nowDate : null,
                passwordHash: null,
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
                // Username/email race: try once more with a fresh username.
                const retryUsername = await generateUniqueUsername(
                    repository,
                    `${discordUser.username || "discord"}_${crypto.randomBytes(2).toString("hex")}`
                );
                try {
                    user = await repository.createUser({
                        publicId: crypto.randomBytes(12).toString("base64url"),
                        username: retryUsername,
                        displayName,
                        email,
                        emailVerifiedAt: email && discordUser.verified === true ? nowDate : null,
                        passwordHash: null,
                        role: "user",
                        status: "active",
                        robloxUserId: null,
                        bio: "",
                        prefsJson: null,
                        createdAt: nowDate,
                        updatedAt: nowDate,
                        lastLoginAt: null
                    });
                } catch {
                    return redirectError(res, "discord_signup_failed");
                }
            } else {
                log("[oauth] signup failed:", error && error.message);
                return redirectError(res, "discord_signup_failed");
            }
        }

        await repository.createOauthAccount({
            userId: user.id,
            provider: "discord",
            providerUserId,
            providerUsername,
            createdAt: nowDate
        });

        await audit({
            actorUserId: user.id,
            targetType: "user",
            targetId: user.publicId,
            action: "auth.register",
            metadata: { username: user.username, provider: "discord" },
            createdAt: nowDate
        });

        const session = await sessionHelpers.issueSession({
            repository,
            config,
            req,
            user,
            nowDate,
            getClientIp: options.getClientIp,
            clientIdentityMode: options.clientIdentityMode
        });
        sessionHelpers.setSessionCookie(res, session.token, config, session.ttlMs);
        return res.redirect(
            302,
            `${frontendOrigin}/u/${encodeURIComponent(user.username)}`
        );
    }

    async function listAccounts(req, res) {
        const lang = getLang(req);
        try {
            const accounts = await repository.listOauthAccountsByUserId(req.auth.user.id);
            const list = (accounts || []).map((account) => ({
                provider: account.provider,
                providerUsername: account.providerUsername,
                createdAt: account.createdAt
            }));
            return res.json({
                success: true,
                accounts: list,
                providers: list
            });
        } catch (error) {
            log("[oauth] list accounts failed:", error && error.message);
            return fail(res, lang, 500, "oauth_error", "error.internal");
        }
    }

    async function unlinkAccount(req, res) {
        const lang = getLang(req);
        const provider = typeof req.params.provider === "string"
            ? req.params.provider.trim().toLowerCase()
            : "";
        if (!["discord", "roblox"].includes(provider)) {
            return fail(res, lang, 400, "invalid_provider", "oauth.invalid_provider");
        }
        try {
            const account = await repository.findOauthAccountByUserAndProvider(
                req.auth.user.id,
                provider
            );
            if (!account) {
                return fail(res, lang, 404, "oauth_not_found", "oauth.not_found");
            }

            const user = req.auth.user;
            const passkeyCount = await repository.countPasskeysByUserId(user.id);
            const oauthCount = await repository.countOauthAccountsByUserId(user.id);
            if (!user.passwordHash && passkeyCount === 0 && oauthCount <= 1) {
                return fail(res, lang, 409, "last_login_method", "oauth.last_login_method");
            }

            const deleted = await repository.deleteOauthAccountForUser(user.id, provider);
            if (!deleted) {
                return fail(res, lang, 404, "oauth_not_found", "oauth.not_found");
            }
            await audit({
                actorUserId: user.id,
                targetType: "oauth",
                targetId: `${provider}:${account.providerUserId}`,
                action: "oauth_unlinked",
                metadata: {
                    provider,
                    providerUsername: account.providerUsername
                },
                createdAt: now()
            });
            return res.json({
                success: true,
                message: t(lang, "oauth.unlinked")
            });
        } catch (error) {
            log("[oauth] unlink failed:", error && error.message);
            return fail(res, lang, 500, "oauth_error", "error.internal");
        }
    }

    return {
        start,
        callback,
        listAccounts,
        unlinkAccount
    };
}

function attachDiscordAuthRoutes(router, options = {}) {
    const service = options.service || createOauthService(options);
    router.use("/discord", (req, res, next) => {
        if (!isDiscordConfigured(options.config || {})) {
            return res.status(503).json({
                success: false,
                code: "discord_unavailable",
                message: t(getLang(req), "oauth.discord_unavailable")
            });
        }
        return next();
    });
    router.get("/discord/start", (req, res) => service.start(req, res));
    router.get("/discord/callback", (req, res) => service.callback(req, res));
    return service;
}

function attachOauthAccountRoutes(router, options = {}) {
    const service = options.service || createOauthService(options);
    router.get("/oauth", (req, res) => service.listAccounts(req, res));
    router.delete("/oauth/:provider", (req, res) => service.unlinkAccount(req, res));
    return service;
}

module.exports = {
    OAUTH_STATE_TTL_MS,
    OAUTH_FETCH_TIMEOUT_MS,
    DISCORD_AUTHORIZE_URL,
    DISCORD_TOKEN_URL,
    DISCORD_USER_URL,
    hashToken,
    isDiscordConfigured,
    sanitizeDiscordUsername,
    generateUniqueUsername,
    createOauthService,
    attachDiscordAuthRoutes,
    attachOauthAccountRoutes
};
