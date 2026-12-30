"use strict";

// WebAuthn passkeys: registration, discoverable sign-in, and management.
//
// Uses @simplewebauthn/server v14's `credential` verification API. One-time
// challenges live in auth_challenges keyed by SHA-256(challenge) and are
// consumed/deleted atomically on verification.

const crypto = require("crypto");
const defaultWebAuthn = require("@simplewebauthn/server");
const { getLang, t } = require("./i18n");

const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_LABEL_LENGTH = 64;

function hashToken(token) {
    return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function decodeClientDataJSON(value) {
    try {
        const text = Buffer.from(String(value || ""), "base64url").toString("utf8");
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
        return null;
    }
}

function toPublicPasskey(passkey) {
    if (!passkey) {
        return null;
    }
    return {
        publicId: passkey.publicId,
        label: passkey.label || "",
        deviceType: passkey.deviceType ?? null,
        backedUp: Boolean(passkey.backedUp),
        transports: Array.isArray(passkey.transports) ? [...passkey.transports] : [],
        lastUsedAt: passkey.lastUsedAt ?? null,
        createdAt: passkey.createdAt ?? null
    };
}

function validateLabel(raw, { allowEmpty = true } = {}) {
    if (raw === undefined || raw === null) {
        return allowEmpty ? { ok: true, label: "" } : { ok: false };
    }
    if (typeof raw !== "string") {
        return { ok: false };
    }
    const label = raw.trim();
    if (!label) {
        return allowEmpty ? { ok: true, label: "" } : { ok: false };
    }
    if (label.length < 1 || label.length > MAX_LABEL_LENGTH) {
        return { ok: false };
    }
    return { ok: true, label };
}

function extractCredentialResponse(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return null;
    }
    if (body.response && typeof body.response === "object" && body.response.response && typeof body.response.response === "object") {
        return body.response;
    }
    if (body.credential && typeof body.credential === "object" && body.credential.response) {
        return body.credential;
    }
    if (body.id && body.response && typeof body.response === "object") {
        return body;
    }
    return null;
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

function createPasskeyService(options = {}) {
    const repository = options.repository;
    const config = options.config || {};
    const now = typeof options.now === "function" ? options.now : () => new Date();
    const log = typeof options.log === "function" ? options.log : () => {};
    const webauthn = options.webauthn || defaultWebAuthn;
    const sessionHelpers = resolveSessionHelpers(options.sessionHelpers);

    function enabled() {
        return Boolean(config.available && config.webauthnEnabled);
    }

    function fail(res, lang, status, code, key) {
        return res.status(status).json({
            success: false,
            code,
            message: t(lang, key)
        });
    }

    async function audit(entry) {
        try {
            if (typeof sessionHelpers.safeAudit === "function") {
                await sessionHelpers.safeAudit(repository, entry, log);
            } else {
                await repository.createAuditLog(entry);
            }
        } catch (error) {
            log("[passkeys] audit log write failed:", error && error.message);
        }
    }

    async function registrationOptions(req, res) {
        const lang = getLang(req);
        if (!enabled()) {
            return fail(res, lang, 503, "passkeys_unavailable", "passkey.disabled");
        }
        try {
            const user = req.auth.user;
            const existing = await repository.listPasskeysByUserId(user.id);
            const optionsOut = await webauthn.generateRegistrationOptions({
                rpName: config.webauthnRpName || "Avarixen Avatar Extractor",
                rpID: config.webauthnRpId,
                userName: user.username,
                userID: new TextEncoder().encode(user.publicId),
                userDisplayName: user.displayName || user.username,
                // Keep options and verification aligned: user verification is
                // preferred (requested when available), not mandatory, so
                // authenticators without PIN/biometrics can still register.
                authenticatorSelection: {
                    residentKey: "preferred",
                    userVerification: "preferred"
                },
                excludeCredentials: (existing || [])
                    .filter((passkey) => passkey && passkey.credentialId)
                    .map((passkey) => ({
                        id: passkey.credentialId,
                        ...(Array.isArray(passkey.transports) && passkey.transports.length
                            ? { transports: passkey.transports }
                            : {})
                    }))
            });

            const nowDate = now();
            await repository.createChallenge({
                id: hashToken(optionsOut.challenge),
                userId: user.id,
                kind: "webauthn_reg",
                payload: { challenge: optionsOut.challenge, userId: user.id },
                expiresAt: new Date(nowDate.getTime() + PASSKEY_CHALLENGE_TTL_MS),
                createdAt: nowDate
            });

            return res.json({ success: true, options: optionsOut });
        } catch (error) {
            log("[passkeys] registration options failed:", error && error.message);
            return fail(res, lang, 500, "passkey_error", "error.internal");
        }
    }

    async function registrationVerify(req, res) {
        const lang = getLang(req);
        if (!enabled()) {
            return fail(res, lang, 503, "passkeys_unavailable", "passkey.disabled");
        }
        const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
            ? req.body
            : {};
        const response = extractCredentialResponse(body);
        if (!response || !response.response) {
            return fail(res, lang, 400, "passkey_invalid_response", "passkey.invalid_response");
        }
        const labelResult = validateLabel(body.label, { allowEmpty: true });
        if (!labelResult.ok) {
            return fail(res, lang, 400, "passkey_invalid_label", "passkey.invalid_label");
        }

        const clientData = decodeClientDataJSON(response.response.clientDataJSON);
        if (!clientData || typeof clientData.challenge !== "string") {
            return fail(res, lang, 400, "passkey_invalid_response", "passkey.invalid_response");
        }

        try {
            const nowDate = now();
            const challenge = await repository.consumeChallenge(
                hashToken(clientData.challenge),
                "webauthn_reg",
                nowDate
            );
            if (!challenge) {
                return fail(res, lang, 400, "passkey_challenge_expired", "passkey.challenge_expired");
            }
            const payload = challenge.payload && typeof challenge.payload === "object"
                ? challenge.payload
                : {};
            const userId = req.auth.user.id;
            if (
                payload.challenge !== clientData.challenge ||
                Number(payload.userId) !== Number(userId)
            ) {
                return fail(res, lang, 400, "passkey_invalid_response", "passkey.invalid_response");
            }

            let result;
            try {
                result = await webauthn.verifyRegistrationResponse({
                    response,
                    expectedChallenge: payload.challenge,
                    expectedOrigin: config.webauthnOrigin,
                    expectedRPID: config.webauthnRpId,
                    // Match generateRegistrationOptions' "preferred" UV policy.
                    // SimpleWebAuthn v14 defaults this to true, which rejects
                    // otherwise valid authenticators that do not perform UV.
                    requireUserVerification: false
                });
            } catch (error) {
                log("[passkeys] registration verification failed:", error && error.message);
                return fail(res, lang, 400, "passkey_verification_failed", "passkey.verification_failed");
            }
            if (!result || !result.verified || !result.registrationInfo || !result.registrationInfo.credential) {
                return fail(res, lang, 400, "passkey_verification_failed", "passkey.verification_failed");
            }

            const info = result.registrationInfo;
            const credential = info.credential;
            const credentialId = typeof credential.id === "string"
                ? credential.id
                : response.id;
            if (!credentialId || !credential.publicKey) {
                return fail(res, lang, 400, "passkey_verification_failed", "passkey.verification_failed");
            }

            const existing = await repository.findPasskeyByCredentialId(credentialId);
            if (existing) {
                return fail(res, lang, 409, "passkey_credential_exists", "passkey.credential_exists");
            }

            const transports = Array.isArray(credential.transports)
                ? credential.transports.filter((transport) => typeof transport === "string")
                : Array.isArray(response.response.transports)
                    ? response.response.transports.filter((transport) => typeof transport === "string")
                    : [];

            let passkey;
            try {
                passkey = await repository.createPasskey({
                    publicId: crypto.randomBytes(12).toString("base64url"),
                    userId,
                    credentialId,
                    publicKey: Buffer.from(credential.publicKey),
                    counter: Number(credential.counter) || 0,
                    deviceType: info.credentialDeviceType || credential.deviceType || null,
                    backedUp: Boolean(info.credentialBackedUp ?? credential.backedUp),
                    transports: transports.length ? transports : null,
                    label: labelResult.label,
                    lastUsedAt: null,
                    createdAt: nowDate
                });
            } catch (error) {
                if (error && error.code === "ER_DUP_ENTRY") {
                    return fail(res, lang, 409, "passkey_credential_exists", "passkey.credential_exists");
                }
                throw error;
            }

            await audit({
                actorUserId: userId,
                targetType: "passkey",
                targetId: passkey.publicId,
                action: "passkey_added",
                metadata: {
                    label: passkey.label,
                    deviceType: passkey.deviceType,
                    backedUp: Boolean(passkey.backedUp)
                },
                createdAt: nowDate
            });

            return res.status(201).json({
                success: true,
                message: t(lang, "passkey.added"),
                passkey: toPublicPasskey(passkey)
            });
        } catch (error) {
            log("[passkeys] registration verify failed:", error && error.message);
            return fail(res, lang, 500, "passkey_error", "error.internal");
        }
    }

    async function authenticationOptions(req, res) {
        const lang = getLang(req);
        if (!enabled()) {
            return fail(res, lang, 503, "passkeys_unavailable", "passkey.disabled");
        }
        const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
            ? req.body
            : {};
        const identifier = typeof body.identifier === "string"
            ? body.identifier.trim().toLowerCase()
            : "";

        try {
            let user = null;
            let allowCredentials;
            if (identifier) {
                user = identifier.includes("@")
                    ? await repository.findUserByEmail(identifier)
                    : await repository.findUserByUsername(identifier);
                const passkeys = user ? await repository.listPasskeysByUserId(user.id) : [];
                if (!user || !passkeys.length) {
                    return fail(res, lang, 400, "passkey_not_found", "passkey.not_found");
                }
                allowCredentials = passkeys
                    .filter((passkey) => passkey && passkey.credentialId)
                    .map((passkey) => ({
                        id: passkey.credentialId,
                        ...(Array.isArray(passkey.transports) && passkey.transports.length
                            ? { transports: passkey.transports }
                            : {})
                    }));
            }

            const optionsOut = await webauthn.generateAuthenticationOptions({
                rpID: config.webauthnRpId,
                ...(allowCredentials ? { allowCredentials } : {}),
                userVerification: "preferred"
            });

            const nowDate = now();
            await repository.createChallenge({
                id: hashToken(optionsOut.challenge),
                userId: user ? user.id : null,
                kind: "webauthn_auth",
                payload: {
                    challenge: optionsOut.challenge,
                    userId: user ? user.id : null,
                    identifier: identifier || null
                },
                expiresAt: new Date(nowDate.getTime() + PASSKEY_CHALLENGE_TTL_MS),
                createdAt: nowDate
            });

            return res.json({ success: true, options: optionsOut });
        } catch (error) {
            log("[passkeys] authentication options failed:", error && error.message);
            return fail(res, lang, 500, "passkey_error", "error.internal");
        }
    }

    async function authenticationVerify(req, res) {
        const lang = getLang(req);
        if (!enabled()) {
            return fail(res, lang, 503, "passkeys_unavailable", "passkey.disabled");
        }
        const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
            ? req.body
            : {};
        const response = extractCredentialResponse(body);
        if (!response || !response.response) {
            return fail(res, lang, 400, "passkey_invalid_response", "passkey.invalid_response");
        }
        const clientData = decodeClientDataJSON(response.response.clientDataJSON);
        if (!clientData || typeof clientData.challenge !== "string") {
            return fail(res, lang, 400, "passkey_invalid_response", "passkey.invalid_response");
        }

        try {
            const nowDate = now();
            const challenge = await repository.consumeChallenge(
                hashToken(clientData.challenge),
                "webauthn_auth",
                nowDate
            );
            if (!challenge) {
                return fail(res, lang, 400, "passkey_challenge_expired", "passkey.challenge_expired");
            }
            const payload = challenge.payload && typeof challenge.payload === "object"
                ? challenge.payload
                : {};
            if (payload.challenge !== clientData.challenge) {
                return fail(res, lang, 400, "passkey_invalid_response", "passkey.invalid_response");
            }

            const credentialId = typeof response.id === "string"
                ? response.id
                : typeof response.rawId === "string"
                    ? response.rawId
                    : "";
            const passkey = credentialId
                ? await repository.findPasskeyByCredentialId(credentialId)
                : null;
            if (!passkey) {
                return fail(res, lang, 400, "passkey_verification_failed", "passkey.verification_failed");
            }
            if (payload.userId !== null && payload.userId !== undefined && Number(payload.userId) !== Number(passkey.userId)) {
                return fail(res, lang, 400, "passkey_verification_failed", "passkey.verification_failed");
            }

            const owner = await repository.findUserById(passkey.userId);
            if (!owner) {
                return fail(res, lang, 400, "passkey_verification_failed", "passkey.verification_failed");
            }

            let result;
            try {
                result = await webauthn.verifyAuthenticationResponse({
                    response,
                    expectedChallenge: payload.challenge,
                    expectedOrigin: config.webauthnOrigin,
                    expectedRPID: config.webauthnRpId,
                    // generateAuthenticationOptions asks for "preferred" UV;
                    // keep verification consistent so non-UV authenticators work.
                    requireUserVerification: false,
                    credential: {
                        id: passkey.credentialId,
                        publicKey: new Uint8Array(passkey.publicKey),
                        counter: Number(passkey.counter) || 0,
                        ...(Array.isArray(passkey.transports) && passkey.transports.length
                            ? { transports: passkey.transports }
                            : {})
                    }
                });
            } catch (error) {
                log("[passkeys] authentication verification failed:", error && error.message);
                return fail(res, lang, 400, "passkey_verification_failed", "passkey.verification_failed");
            }
            if (!result || !result.verified) {
                return fail(res, lang, 400, "passkey_verification_failed", "passkey.verification_failed");
            }

            if (owner.status === "suspended") {
                return res.status(403).json({
                    success: false,
                    code: "account_suspended",
                    message: t(lang, "auth.suspended")
                });
            }

            const newCounter = result.authenticationInfo && Number.isFinite(Number(result.authenticationInfo.newCounter))
                ? Number(result.authenticationInfo.newCounter)
                : Number(passkey.counter) || 0;
            await repository.updatePasskeyCounter(passkey.id, newCounter, nowDate);
            await repository.updateLastLogin(owner.id, nowDate).catch(() => {});
            owner.lastLoginAt = nowDate;

            const session = await sessionHelpers.issueSession({
                repository,
                config,
                req,
                user: owner,
                nowDate,
                getClientIp: options.getClientIp,
                clientIdentityMode: options.clientIdentityMode
            });
            sessionHelpers.setSessionCookie(res, session.token, config, session.ttlMs);

            await audit({
                actorUserId: owner.id,
                targetType: "user",
                targetId: owner.publicId,
                action: "passkey_login",
                metadata: {
                    passkeyPublicId: passkey.publicId,
                    label: passkey.label
                },
                createdAt: nowDate
            });

            return res.json({
                success: true,
                message: t(lang, "passkey.login_success"),
                user: sessionHelpers.toSelfUser(owner)
            });
        } catch (error) {
            log("[passkeys] authentication verify failed:", error && error.message);
            return fail(res, lang, 500, "passkey_error", "error.internal");
        }
    }

    async function listPasskeys(req, res) {
        const lang = getLang(req);
        try {
            const passkeys = await repository.listPasskeysByUserId(req.auth.user.id);
            return res.json({
                success: true,
                passkeys: (passkeys || []).map(toPublicPasskey)
            });
        } catch (error) {
            log("[passkeys] list failed:", error && error.message);
            return fail(res, lang, 500, "passkey_error", "error.internal");
        }
    }

    async function renamePasskey(req, res) {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
            ? req.body
            : {};
        const labelResult = validateLabel(body.label, { allowEmpty: false });
        if (!labelResult.ok) {
            return fail(res, lang, 400, "passkey_invalid_label", "passkey.invalid_label");
        }
        try {
            const passkey = await repository.findPasskeyByPublicIdForUser(
                publicId,
                req.auth.user.id
            );
            if (!passkey) {
                return fail(res, lang, 404, "passkey_not_found", "passkey.not_found");
            }
            const updated = await repository.updatePasskeyLabel(
                publicId,
                req.auth.user.id,
                labelResult.label
            );
            return res.json({
                success: true,
                message: t(lang, "passkey.renamed"),
                passkey: toPublicPasskey(updated || { ...passkey, label: labelResult.label })
            });
        } catch (error) {
            log("[passkeys] rename failed:", error && error.message);
            return fail(res, lang, 500, "passkey_error", "error.internal");
        }
    }

    async function removePasskey(req, res) {
        const lang = getLang(req);
        const publicId = typeof req.params.publicId === "string"
            ? req.params.publicId.trim()
            : "";
        try {
            const passkey = await repository.findPasskeyByPublicIdForUser(
                publicId,
                req.auth.user.id
            );
            if (!passkey) {
                return fail(res, lang, 404, "passkey_not_found", "passkey.not_found");
            }

            const user = req.auth.user;
            const passkeyCount = await repository.countPasskeysByUserId(user.id);
            const oauthCount = await repository.countOauthAccountsByUserId(user.id);
            const hasPassword = Boolean(user.passwordHash);
            if (!hasPassword && passkeyCount <= 1 && oauthCount === 0) {
                return fail(res, lang, 409, "last_login_method", "passkey.last_login_method");
            }

            const deleted = await repository.deletePasskeyForUser(publicId, user.id);
            if (!deleted) {
                return fail(res, lang, 404, "passkey_not_found", "passkey.not_found");
            }
            await audit({
                actorUserId: user.id,
                targetType: "passkey",
                targetId: publicId,
                action: "passkey_removed",
                metadata: { label: passkey.label },
                createdAt: now()
            });
            return res.json({
                success: true,
                message: t(lang, "passkey.removed")
            });
        } catch (error) {
            log("[passkeys] remove failed:", error && error.message);
            return fail(res, lang, 500, "passkey_error", "error.internal");
        }
    }

    return {
        registrationOptions,
        registrationVerify,
        authenticationOptions,
        authenticationVerify,
        listPasskeys,
        renamePasskey,
        removePasskey
    };
}

function attachPasskeyAuthRoutes(router, options = {}) {
    const service = options.service || createPasskeyService(options);
    router.post("/passkey/options", (req, res) => service.authenticationOptions(req, res));
    router.post("/passkey/verify", (req, res) => service.authenticationVerify(req, res));
    return service;
}

function attachPasskeyAccountRoutes(router, options = {}) {
    const service = options.service || createPasskeyService(options);
    router.post("/passkeys/options", (req, res) => service.registrationOptions(req, res));
    router.post("/passkeys/verify", (req, res) => service.registrationVerify(req, res));
    router.get("/passkeys", (req, res) => service.listPasskeys(req, res));
    router.patch("/passkeys/:publicId", (req, res) => service.renamePasskey(req, res));
    router.delete("/passkeys/:publicId", (req, res) => service.removePasskey(req, res));
    return service;
}

module.exports = {
    PASSKEY_CHALLENGE_TTL_MS,
    MAX_LABEL_LENGTH,
    hashToken,
    toPublicPasskey,
    createPasskeyService,
    attachPasskeyAuthRoutes,
    attachPasskeyAccountRoutes
};
