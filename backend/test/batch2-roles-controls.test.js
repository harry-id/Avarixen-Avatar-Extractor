"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const sharp = require("sharp");
const JSZip = require("jszip");

const {
    createAuthRouter,
    createAccountRouter,
    hashSessionToken,
    hashPassword
} = require("../auth");
const { createAdminRouter } = require("../admin");
const { createMediaService, createMediaRouter } = require("../media");
const { createStorage } = require("../storage");
const { createSiteSettingsService, createMaintenanceMiddleware } = require("../site-settings");
const { runStoragePrune } = require("../storage-prune");
const { createApiKeyAuth, generateApiKeyMaterial } = require("../api-keys");
const { getRoleLimits } = require("../roles");
const { resolveStorageConfig } = require("../config");

const ALLOWED_ORIGIN = "https://rblx.harrycore.web.id";

function clone(value) {
    if (value === undefined || value === null) return value;
    if (value instanceof Date) return new Date(value.getTime());
    if (Buffer.isBuffer(value)) return Buffer.from(value);
    if (Array.isArray(value)) return value.map(clone);
    if (typeof value === "object") {
        const out = {};
        for (const [key, entry] of Object.entries(value)) out[key] = clone(entry);
        return out;
    }
    return value;
}

function createMemoryRepository() {
    let nextUserId = 1;
    let nextAssetId = 1;
    let nextKeyId = 1;
    let nextAuditId = 1;
    const users = new Map();
    const sessions = new Map();
    const apiKeys = new Map();
    const assets = new Map();
    const likes = new Map();
    const auditLogs = [];
    const passkeys = new Map();
    const oauthAccounts = new Map();
    const challenges = new Map();
    const siteSettings = new Map();

    const findUser = (predicate) => {
        for (const user of users.values()) {
            if (predicate(user)) return clone(user);
        }
        return null;
    };
    const assetAuthor = (asset, includeEmail = false) => {
        const user = users.get(asset.userId);
        if (!user) return null;
        return {
            publicId: user.publicId,
            username: user.username,
            displayName: user.displayName,
            avatarKey: user.avatarKey ?? null,
            ...(includeEmail ? { email: user.email ?? null } : {})
        };
    };
    const assetOut = (asset, viewerUserId = null, includeEmail = false) => {
        const likedSet = likes.get(asset.id) || new Set();
        return {
            ...clone(asset),
            robloxUserId: asset.robloxUserId === null || asset.robloxUserId === undefined
                ? null
                : String(asset.robloxUserId),
            tags: Array.isArray(asset.tags) ? [...asset.tags] : [],
            preset: asset.preset && typeof asset.preset === "object" ? clone(asset.preset) : null,
            sourceType: asset.sourceType || "roblox_preset",
            reviewStatus: asset.reviewStatus || "approved",
            category: asset.category || "avatar",
            license: asset.license || "personal_use",
            sourceFormat: asset.sourceFormat || "roblox",
            storageKey: asset.storageKey ?? null,
            thumbKey: asset.thumbKey ?? null,
            fileSha256: asset.fileSha256 ?? null,
            fileSizeBytes: Number(asset.fileSizeBytes) || 0,
            validation: asset.validation ?? null,
            reviewedByUserId: asset.reviewedByUserId ?? null,
            reviewedAt: asset.reviewedAt ?? null,
            reviewNote: asset.reviewNote ?? null,
            moderationStatus: asset.moderationStatus || "active",
            moderationReason: asset.moderationReason ?? null,
            visibility: asset.visibility || "public",
            likeCount: Number(asset.likeCount) || 0,
            likedByMe: viewerUserId !== null && viewerUserId !== undefined
                ? likedSet.has(viewerUserId)
                : false,
            author: assetAuthor(asset, includeEmail)
        };
    };
    const matchesQuery = (asset, q) => {
        if (!q) return true;
        const author = assetAuthor(asset);
        const haystack = [
            asset.title, asset.description, asset.robloxUsername, asset.publicId,
            Array.isArray(asset.tags) ? asset.tags.join(" ") : "",
            author ? author.username : ""
        ].filter(Boolean).join(" ").toLowerCase();
        return haystack.includes(String(q).toLowerCase());
    };

    const repo = {
        users,
        sessions,
        apiKeys,
        assets,
        auditLogs,
        passkeys,
        oauthAccounts,
        challenges,
        siteSettings,

        async findUserByUsername(username) {
            return findUser((u) => u.username === username);
        },
        async findUserByEmail(email) {
            return findUser((u) => u.email === email);
        },
        async findUserById(id) {
            return users.has(id) ? clone(users.get(id)) : null;
        },
        async findUserByPublicId(publicId) {
            return findUser((u) => u.publicId === publicId);
        },
        async createUser(user) {
            for (const existing of users.values()) {
                if (existing.username === user.username || (user.email && existing.email === user.email)) {
                    const error = new Error("Duplicate entry");
                    error.code = "ER_DUP_ENTRY";
                    throw error;
                }
            }
            const record = { avatarKey: null, bio: "", ...clone(user), id: nextUserId++ };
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
        async updateUserAdmin(userId, changes, when) {
            const user = users.get(userId);
            if (!user) return null;
            user.role = changes.role;
            user.status = changes.status;
            user.updatedAt = when || new Date();
            return clone(user);
        },
        async updateUserAvatarKey(userId, avatarKey, when) {
            const user = users.get(userId);
            if (!user) return null;
            user.avatarKey = avatarKey ?? null;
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
        async deleteUserById(userId) {
            if (!users.has(userId)) return false;
            users.delete(userId);
            for (const [id, session] of [...sessions.entries()]) {
                if (session.userId === userId) sessions.delete(id);
            }
            for (const [id, key] of [...apiKeys.entries()]) {
                if (key.userId === userId) apiKeys.delete(id);
            }
            for (const [id, asset] of [...assets.entries()]) {
                if (asset.userId === userId) {
                    assets.delete(id);
                    likes.delete(id);
                }
            }
            for (const [id, passkey] of [...passkeys.entries()]) {
                if (passkey.userId === userId) passkeys.delete(id);
            }
            for (const [id, oauth] of [...oauthAccounts.entries()]) {
                if (oauth.userId === userId) oauthAccounts.delete(id);
            }
            return true;
        },
        async countUsersByRole(role) {
            return [...users.values()].filter((user) => user.role === role).length;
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
                .filter((session) => session.userId === userId && new Date(session.expiresAt).getTime() > threshold)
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
        async purgeExpiredSessions(now) {
            let removed = 0;
            for (const [id, session] of [...sessions.entries()]) {
                if (new Date(session.expiresAt).getTime() < new Date(now).getTime()) {
                    sessions.delete(id);
                    removed += 1;
                }
            }
            return removed;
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
                .sort((a, b) => b.id - a.id)
                .map(clone);
        },
        async listAuditLogs({ action = "", userId = null, userPublicId = null, limit = 20, offset = 0 } = {}) {
            const ownedAssetIds = userId !== null && userId !== undefined
                ? [...assets.values()].filter((a) => a.userId === userId).map((a) => a.publicId)
                : [];
            const matched = auditLogs
                .filter((entry) => {
                    if (action && entry.action !== action) return false;
                    if (userId !== null && userId !== undefined) {
                        const isActor = entry.actorUserId === userId;
                        const isTarget = entry.targetId === (userPublicId || "");
                        const isAsset = entry.targetType === "asset" && ownedAssetIds.includes(entry.targetId);
                        if (!isActor && !isTarget && !isAsset) return false;
                    }
                    return true;
                })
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
        async listAdminUsers({ q = "", role = "", status = "", limit = 20, offset = 0, now = new Date() } = {}) {
            const term = q.toLowerCase();
            const threshold = new Date(now).getTime();
            const matched = [...users.values()].filter((user) => {
                if (role && user.role !== role) return false;
                if (status && user.status !== status) return false;
                if (term) {
                    const haystack = [user.username, user.displayName, user.email, user.publicId]
                        .filter(Boolean).join(" ").toLowerCase();
                    if (!haystack.includes(term)) return false;
                }
                return true;
            }).sort((a, b) => b.id - a.id);
            const rows = matched.slice(offset, offset + limit).map((user) => ({
                ...clone(user),
                activeKeyCount: [...apiKeys.values()].filter((key) => {
                    if (key.userId !== user.id || key.revokedAt) return false;
                    if (key.expiresAt && new Date(key.expiresAt).getTime() <= threshold) return false;
                    return true;
                }).length,
                activeSessionCount: [...sessions.values()].filter((session) =>
                    session.userId === user.id && new Date(session.expiresAt).getTime() > threshold
                ).length
            }));
            return { users: rows, total: matched.length };
        },
        async getAdminUserInspector(userId, now = new Date()) {
            const owned = [...assets.values()].filter((a) => a.userId === userId);
            const uploaded = owned.filter((a) => (a.sourceType || "roblox_preset") === "uploaded_model");
            const keys = [...apiKeys.values()].filter((k) => k.userId === userId);
            const nowMs = new Date(now).getTime();
            const oauth = [...oauthAccounts.values()].filter((o) => o.userId === userId);
            return {
                approvedUploads: uploaded.filter((a) => a.reviewStatus === "approved").length,
                rejectedUploads: uploaded.filter((a) => a.reviewStatus === "rejected").length,
                pendingUploads: uploaded.filter((a) => a.reviewStatus === "pending_review").length,
                hiddenAssets: owned.filter((a) => a.moderationStatus === "hidden").length,
                totalAssets: owned.length,
                activeApiKeys: keys.filter((k) => {
                    if (k.revokedAt) return false;
                    if (k.expiresAt && new Date(k.expiresAt).getTime() <= nowMs) return false;
                    return true;
                }).length,
                revokedApiKeys: keys.filter((k) => Boolean(k.revokedAt)).length,
                passkeyCount: [...passkeys.values()].filter((p) => p.userId === userId).length,
                oauthProviders: [...new Set(oauth.map((o) => o.provider).filter(Boolean))]
            };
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
            return [...apiKeys.values()].filter((key) => key.userId === userId)
                .sort((a, b) => b.id - a.id).map(clone);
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
        async purgeRevokedApiKeys(cutoff) {
            let removed = 0;
            for (const [id, key] of [...apiKeys.entries()]) {
                if (key.revokedAt && new Date(key.revokedAt).getTime() < new Date(cutoff).getTime()) {
                    apiKeys.delete(id);
                    removed += 1;
                }
            }
            return removed;
        },
        async listAdminApiKeys({ q = "", status = "", userId = null, limit = 20, offset = 0, now = new Date() } = {}) {
            const term = q.toLowerCase();
            const threshold = new Date(now).getTime();
            const matched = [...apiKeys.values()].filter((key) => {
                const owner = users.get(key.userId);
                const ownerName = owner ? owner.username : "";
                if (userId !== null && userId !== undefined && key.userId !== userId) return false;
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
                        .filter(Boolean).join(" ").toLowerCase();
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
        async createPasskey(passkey) {
            const record = { ...clone(passkey), id: passkeys.size + 1 };
            passkeys.set(record.id, record);
            return clone(record);
        },
        async findPasskeyByCredentialId(credentialId) {
            for (const passkey of passkeys.values()) {
                if (passkey.credentialId === credentialId) return clone(passkey);
            }
            return null;
        },
        async listPasskeysByUserId(userId) {
            return [...passkeys.values()].filter((p) => p.userId === userId).map(clone);
        },
        async countPasskeysByUserId(userId) {
            return [...passkeys.values()].filter((p) => p.userId === userId).length;
        },
        async updatePasskeyCounter(id, counter, when) {
            const passkey = passkeys.get(id);
            if (passkey) {
                passkey.counter = counter;
                passkey.lastUsedAt = when;
            }
        },
        async createOauthAccount(account) {
            const key = `${account.provider}:${account.providerUserId}`;
            for (const existing of oauthAccounts.values()) {
                if (existing.provider === account.provider && existing.providerUserId === account.providerUserId) {
                    const error = new Error("Duplicate entry");
                    error.code = "ER_DUP_ENTRY";
                    throw error;
                }
            }
            const record = { ...clone(account), id: oauthAccounts.size + 1 };
            oauthAccounts.set(key, record);
            return clone(record);
        },
        async findOauthAccountByProvider(provider, providerUserId) {
            for (const account of oauthAccounts.values()) {
                if (account.provider === provider && account.providerUserId === providerUserId) return clone(account);
            }
            return null;
        },
        async findOauthAccountByUserAndProvider(userId, provider) {
            for (const account of oauthAccounts.values()) {
                if (account.userId === userId && account.provider === provider) return clone(account);
            }
            return null;
        },
        async listOauthAccountsByUserId(userId) {
            return [...oauthAccounts.values()].filter((a) => a.userId === userId).map(clone);
        },
        async countOauthAccountsByUserId(userId) {
            return [...oauthAccounts.values()].filter((a) => a.userId === userId).length;
        },
        async deleteOauthAccountForUser(userId, provider) {
            for (const [key, account] of [...oauthAccounts.entries()]) {
                if (account.userId === userId && account.provider === provider) {
                    oauthAccounts.delete(key);
                    return true;
                }
            }
            return false;
        },
        async createChallenge(challenge) {
            challenges.set(challenge.id, clone(challenge));
            return clone(challenge);
        },
        async consumeChallenge(id, kind, now) {
            const challenge = challenges.get(id);
            if (!challenge || challenge.kind !== kind || new Date(challenge.expiresAt).getTime() <= new Date(now).getTime()) {
                return null;
            }
            challenges.delete(id);
            return clone(challenge);
        },
        async deleteExpiredChallenges(now) {
            let removed = 0;
            for (const [id, challenge] of [...challenges.entries()]) {
                if (new Date(challenge.expiresAt).getTime() <= new Date(now).getTime()) {
                    challenges.delete(id);
                    removed += 1;
                }
            }
            return removed;
        },
        async listSiteSettings() {
            return [...siteSettings.values()].map(clone);
        },
        async upsertSiteSetting(settingKey, value, updatedByUserId, when) {
            siteSettings.set(settingKey, {
                settingKey,
                value: clone(value),
                updatedByUserId: updatedByUserId ?? null,
                updatedAt: when || new Date()
            });
        },
        async createPublishedAsset(asset) {
            const record = {
                ...clone(asset),
                id: nextAssetId++,
                sourceType: asset.sourceType || "roblox_preset",
                reviewStatus: asset.reviewStatus || "approved",
                category: asset.category || "avatar",
                license: asset.license || "personal_use",
                sourceFormat: asset.sourceFormat || "roblox",
                storageKey: asset.storageKey ?? null,
                thumbKey: asset.thumbKey ?? null,
                fileSha256: asset.fileSha256 ?? null,
                fileSizeBytes: Number(asset.fileSizeBytes) || 0,
                validation: asset.validation ?? null,
                reviewedByUserId: asset.reviewedByUserId ?? null,
                reviewedAt: asset.reviewedAt ?? null,
                reviewNote: asset.reviewNote ?? null,
                moderationStatus: asset.moderationStatus || "active",
                moderationReason: asset.moderationReason ?? null,
                visibility: asset.visibility || "public",
                likeCount: Number(asset.likeCount) || 0
            };
            assets.set(record.id, record);
            likes.set(record.id, new Set());
            return assetOut(record, null, true);
        },
        async findPublishedAssetById(id) {
            return assets.has(id) ? assetOut(assets.get(id), null, true) : null;
        },
        async findPublishedAssetByPublicId(publicId, viewerUserId = null) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId) return assetOut(asset, viewerUserId, true);
            }
            return null;
        },
        async findPublicPublishedAssetByPublicId(publicId, viewerUserId = null) {
            for (const asset of assets.values()) {
                const author = users.get(asset.userId);
                if (asset.publicId === publicId && author && author.status === "active"
                    && asset.visibility === "public" && asset.moderationStatus === "active"
                    && asset.reviewStatus === "approved") {
                    return assetOut(asset, viewerUserId, false);
                }
            }
            return null;
        },
        async findPublishedAssetByPublicIdForUser(publicId, userId) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId && asset.userId === userId) return assetOut(asset, userId, true);
            }
            return null;
        },
        async listPublishedAssetsByUserId(userId) {
            return [...assets.values()].filter((a) => a.userId === userId)
                .sort((a, b) => b.id - a.id).map((a) => assetOut(a, userId, true));
        },
        async countPublishedAssetsByUserId(userId) {
            return [...assets.values()].filter((a) => a.userId === userId).length;
        },
        async updatePublishedAsset(publicId, userId, changes, when) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId && asset.userId === userId) {
                    for (const [key, value] of Object.entries(changes)) {
                        if (key === "tags") asset.tags = clone(value);
                        else if (key === "preset") asset.preset = clone(value);
                        else if (key === "thumbnailUrl") asset.thumbnailUrl = value;
                        else asset[key] = value;
                    }
                    asset.updatedAt = when || new Date();
                    return assetOut(asset, userId, true);
                }
            }
            return null;
        },
        async updatePublishedAssetAdmin(publicId, changes, when) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId) {
                    for (const [key, value] of Object.entries(changes)) {
                        if (key === "tags") asset.tags = clone(value);
                        else asset[key] = value;
                    }
                    asset.updatedAt = when || new Date();
                    return assetOut(asset, null, true);
                }
            }
            return null;
        },
        async transferPublishedAsset(publicId, targetUserId, when) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId) {
                    asset.userId = targetUserId;
                    asset.updatedAt = when || new Date();
                    return assetOut(asset, null, true);
                }
            }
            return null;
        },
        async moderatePublishedAsset(publicId, changes, when) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId) {
                    asset.moderationStatus = changes.moderationStatus;
                    asset.moderationReason = changes.moderationReason ?? null;
                    asset.updatedAt = when || new Date();
                    return assetOut(asset, null, true);
                }
            }
            return null;
        },
        async deletePublishedAssetForUser(publicId, userId) {
            for (const [id, asset] of assets.entries()) {
                if (asset.publicId === publicId && asset.userId === userId) {
                    assets.delete(id);
                    likes.delete(id);
                    return true;
                }
            }
            return false;
        },
        async deletePublishedAssetByPublicId(publicId) {
            for (const [id, asset] of assets.entries()) {
                if (asset.publicId === publicId) {
                    assets.delete(id);
                    likes.delete(id);
                    return true;
                }
            }
            return false;
        },
        async findPublishedAssetByFileSha256(fileSha256, excludePublicId = null) {
            for (const asset of assets.values()) {
                if (asset.fileSha256 === fileSha256 && asset.publicId !== excludePublicId) {
                    return assetOut(asset, null, true);
                }
            }
            return null;
        },
        async listAdminAssets({ q = "", status = "", userId = null, limit = 20, offset = 0 } = {}) {
            const matched = [...assets.values()].filter((asset) => {
                if (userId !== null && userId !== undefined && asset.userId !== userId) return false;
                if (status && (asset.moderationStatus || "active") !== status) return false;
                return matchesQuery(asset, q);
            }).sort((a, b) => b.id - a.id);
            return {
                assets: matched.slice(offset, offset + limit).map((asset) => assetOut(asset, null, true)),
                total: matched.length
            };
        },
        async listReviewQueue({ status = "pending_review", q = "", limit = 20, offset = 0 } = {}) {
            const matched = [...assets.values()].filter((asset) => {
                const review = asset.reviewStatus || "approved";
                if (status === "pending_review" && review !== "pending_review") return false;
                if (status === "approved" && !(review === "approved" && asset.moderationStatus === "active")) return false;
                if (status === "rejected" && review !== "rejected") return false;
                if (status === "hidden" && asset.moderationStatus !== "hidden") return false;
                return matchesQuery(asset, q);
            }).sort((a, b) => b.id - a.id);
            const pendingCount = [...assets.values()].filter((a) => (a.reviewStatus || "approved") === "pending_review").length;
            return {
                assets: matched.slice(offset, offset + limit).map((asset) => assetOut(asset, null, true)),
                total: matched.length,
                pendingCount
            };
        },
        async approvePublishedAsset(publicId, { reviewedByUserId, reviewedAt, reviewNote = null } = {}, when) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId && asset.sourceType === "uploaded_model" && asset.reviewStatus === "pending_review") {
                    asset.reviewStatus = "approved";
                    asset.moderationStatus = "active";
                    asset.moderationReason = null;
                    asset.reviewedByUserId = reviewedByUserId ?? null;
                    asset.reviewedAt = reviewedAt || when || new Date();
                    asset.reviewNote = reviewNote ?? null;
                    asset.updatedAt = when || new Date();
                    return assetOut(asset, null, true);
                }
            }
            return null;
        },
        async rejectPublishedAsset(publicId, { reviewedByUserId, reviewedAt, reviewNote = null } = {}, when) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId && asset.sourceType === "uploaded_model" && asset.reviewStatus === "pending_review") {
                    asset.reviewStatus = "rejected";
                    asset.reviewedByUserId = reviewedByUserId ?? null;
                    asset.reviewedAt = reviewedAt || when || new Date();
                    asset.reviewNote = reviewNote ?? null;
                    asset.updatedAt = when || new Date();
                    return assetOut(asset, null, true);
                }
            }
            return null;
        },
        async clearPublishedAssetStorage(publicId, when) {
            for (const asset of assets.values()) {
                if (asset.publicId === publicId) {
                    asset.storageKey = null;
                    asset.thumbKey = null;
                    asset.updatedAt = when || new Date();
                }
            }
        },
        async listRejectedAssetsOlderThan(cutoff) {
            return [...assets.values()].filter((asset) =>
                asset.reviewStatus === "rejected" &&
                new Date(asset.reviewedAt || asset.updatedAt).getTime() <= new Date(cutoff).getTime()
            ).map((asset) => assetOut(asset, null, true));
        },
        async ping() {
            return { ok: true, latencyMs: 1 };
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
        rateLimitMax: 1000,
        rateLimitWindowMs: 900000,
        accountRateLimitMax: 1000,
        accountRateLimitWindowMs: 60000,
        webauthnRpId: "rblx.harrycore.web.id",
        webauthnOrigin: ALLOWED_ORIGIN,
        ...overrides
    };
}

async function seedUser(repo, overrides = {}) {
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
        createdAt: overrides.createdAt || new Date(),
        updatedAt: overrides.updatedAt || new Date(),
        lastLoginAt: null,
        avatarKey: null,
        ...overrides
    });
}

async function sessionCookieFor(repo, user) {
    const rawToken = crypto.randomBytes(24).toString("base64url");
    await repo.createSession({
        id: hashSessionToken(rawToken),
        userId: user.id,
        userAgent: "test-agent",
        ipPrefix: "203.0.113.0/24",
        expiresAt: new Date(Date.now() + 3600_000),
        lastUsedAt: new Date(),
        createdAt: new Date()
    });
    return { header: `aae_session=${rawToken}`, pair: `aae_session=${rawToken}` };
}

async function createKeyForUser(repo, user, overrides = {}) {
    const material = generateApiKeyMaterial();
    const key = await repo.createApiKey({
        publicId: material.publicId,
        userId: user.id,
        name: overrides.name || "Test key",
        keyPrefix: material.keyPrefix,
        keyHash: material.keyHash,
        scopes: ["roblox:read"],
        rateLimitMax: overrides.rateLimitMax || 60,
        requestCount: 0,
        lastUsedAt: null,
        expiresAt: overrides.expiresAt ?? null,
        revokedAt: overrides.revokedAt ?? null,
        createdAt: new Date()
    });
    return { raw: material.raw, key };
}

async function startServer(options = {}) {
    const repo = options.repo || createMemoryRepository();
    const config = options.config || makeAuthConfig();
    const tmpRoot = options.tmpRoot || fs.mkdtempSync(path.join(os.tmpdir(), "aae-b2-"));
    const storageConfig = options.storageConfig || {
        ...resolveStorageConfig({
            STORAGE_DIR: path.join(tmpRoot, "storage"),
            STORAGE_MAX_BYTES: "10485760",
            USER_STORAGE_QUOTA_BYTES: "5242880",
            AVATAR_UPLOAD_MAX_BYTES: "2097152",
            MODEL_UPLOAD_MAX_BYTES: "5242880",
            MODEL_UNCOMPRESSED_MAX_BYTES: "10485760",
            MODEL_MAX_TRIANGLES: String(options.maxTriangles ?? 100),
            MAX_PENDING_UPLOADS_PER_USER: "3",
            UPLOAD_RATE_LIMIT_MAX: "100",
            UPLOAD_RATE_LIMIT_WINDOW_MS: "60000"
        })
    };
    const storage = createStorage(storageConfig);
    await storage.ensureDirs();
    const now = options.now || (() => new Date());
    const siteSettings = createSiteSettingsService({ repository: repo, now, ttlMs: options.ttlMs || 10_000 });
    const mediaService = createMediaService({
        repository: repo,
        config,
        storageConfig,
        storage,
        now
    });
    const profileCache = { cleared: 0, clearCache() { this.cleared += 1; } };
    const app = express();
    app.use(express.json({ limit: "64kb" }));
    app.get("/api/site/status", async (req, res) => {
        res.json(await siteSettings.getSnapshot());
    });
    // Optional site user resolver matching server.js (for maintenance admin check).
    app.use("/api", async (req, res, next) => {
        const raw = req.headers.cookie;
        if (!raw) return next();
        const match = /(?:^|;\s*)aae_session=([^;]+)/.exec(raw);
        if (!match) return next();
        const found = await repo.findSessionWithUser(hashSessionToken(match[1]));
        if (found && found.user && found.user.status === "active"
            && new Date(found.session.expiresAt).getTime() > Date.now()) {
            req.siteUser = found.user;
        }
        return next();
    });
    app.use("/api", createMaintenanceMiddleware(siteSettings));
    const apiKeyAuth = createApiKeyAuth({ repository: repo, config, siteSettings, now: () => Date.now() });
    app.use("/api/roblox", (req, res, next) => apiKeyAuth.resolve(req, res, next));
    app.use("/api/roblox", apiKeyAuth.reject);
    app.get("/api/roblox/ping", (req, res) => res.json({ success: true, keyed: Boolean(req.apiKey) }));
    app.use("/api/auth", createAuthRouter({
        repository: repo,
        config,
        corsOrigins: [ALLOWED_ORIGIN],
        production: false,
        siteSettings,
        now,
        fetch: options.fetch
    }));
    app.use("/api/account", createAccountRouter({
        repository: repo,
        config,
        corsOrigins: [ALLOWED_ORIGIN],
        production: false,
        siteSettings,
        mediaService,
        storage,
        storageConfig,
        now
    }));
    app.use("/api/media", createMediaRouter({ service: mediaService }));
    app.use("/api/admin", createAdminRouter({
        repository: repo,
        config,
        corsOrigins: [ALLOWED_ORIGIN],
        production: false,
        siteSettings,
        mediaService,
        storage,
        storageConfig,
        downloadsDir: path.join(tmpRoot, "downloads"),
        now,
        runtime: { profileService: profileCache }
    }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    return {
        repo,
        config,
        siteSettings,
        mediaService,
        storage,
        storageConfig,
        profileCache,
        tmpRoot,
        base,
        async close() {
            await new Promise((resolve) => server.close(resolve));
            await fsp.rm(tmpRoot, { recursive: true, force: true });
        }
    };
}

async function sendJson(base, method, pathname, body, headers = {}) {
    return fetch(base + pathname, {
        method,
        headers: {
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
            origin: ALLOWED_ORIGIN,
            ...headers
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
}

async function makeObjZip(entries = {}) {
    const zip = new JSZip();
    const defaults = {
        "model.obj": "o tri\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n"
    };
    for (const [name, content] of Object.entries({ ...defaults, ...entries })) {
        zip.file(name, content);
    }
    return zip.generateAsync({ type: "nodebuffer" });
}

async function makeGlb(json, bin = Buffer.alloc(4)) {
    const jsonBuf = Buffer.from(JSON.stringify(json), "utf8");
    const jsonPad = Buffer.concat([jsonBuf, Buffer.alloc((4 - (jsonBuf.length % 4)) % 4, 0x20)]);
    const binPad = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]);
    const total = 12 + 8 + jsonPad.length + 8 + binPad.length;
    const header = Buffer.alloc(12);
    header.writeUInt32LE(0x46546c67, 0);
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(total, 8);
    const jh = Buffer.alloc(8);
    jh.writeUInt32LE(jsonPad.length, 0);
    jh.writeUInt32LE(0x4e4f534a, 4);
    const bh = Buffer.alloc(8);
    bh.writeUInt32LE(binPad.length, 0);
    bh.writeUInt32LE(0x004e4942, 4);
    return Buffer.concat([header, jh, jsonPad, bh, binPad]);
}

async function uploadModel(base, cookie, filename, buffer, fields = {}) {
    const form = new FormData();
    form.append("title", fields.title || "Batch2 Model");
    form.append("description", fields.description || "desc");
    form.append("tags", "[]");
    form.append("visibility", fields.visibility || "unlisted");
    form.append("category", "avatar");
    form.append("license", "personal_use");
    form.append("file", new Blob([buffer], { type: "application/octet-stream" }), filename);
    return fetch(base + "/api/account/assets/upload", {
        method: "POST",
        headers: { cookie, origin: ALLOWED_ORIGIN },
        body: form
    });
}

test("ROLE_LIMITS central map has expected user/trusted/admin capabilities", () => {
    const user = getRoleLimits("user");
    const trusted = getRoleLimits("trusted");
    const admin = getRoleLimits("admin");
    assert.equal(user.bypassManualReview, false);
    assert.equal(trusted.bypassManualReview, true);
    assert.equal(admin.bypassManualReview, true);
    assert.equal(user.multiDownloadMax, 8);
    assert.equal(trusted.multiDownloadMax, 24);
    assert.equal(admin.multiDownloadMax, 24);
    assert.ok(trusted.apiKeyRateLimitMax > user.apiKeyRateLimitMax);
    assert.ok(admin.apiKeyRateLimitMax >= trusted.apiKeyRateLimitMax);
    assert.ok(trusted.maxApiKeys > user.maxApiKeys);
    assert.ok(trusted.maxPublishedAssets > user.maxPublishedAssets);
    assert.ok(trusted.storageQuotaBytes > user.storageQuotaBytes);
    assert.ok(admin.storageQuotaBytes >= trusted.storageQuotaBytes);
});

test("trusted uploads auto-approve valid models, still run full validation, and get 403 on /api/admin/*", async (t) => {
    const srv = await startServer({ maxTriangles: 1 });
    t.after(() => srv.close());
    const repo = srv.repo;
    const trusted = await seedUser(repo, { username: "trusteduser", role: "trusted" });
    const regular = await seedUser(repo, { username: "regularuser", role: "user" });
    const admin = await seedUser(repo, { username: "adminuser", role: "admin" });
    const trustedCookie = await sessionCookieFor(repo, trusted);
    const regularCookie = await sessionCookieFor(repo, regular);
    const adminCookie = await sessionCookieFor(repo, admin);

    // Trusted gets 403 on all admin routes.
    const adminRes = await fetch(`${srv.base}/api/admin/users`, {
        headers: { cookie: trustedCookie.pair }
    });
    assert.equal(adminRes.status, 403);
    assert.equal((await adminRes.json()).code, "admin_forbidden");

    // Valid trusted upload goes straight to approved + approved dir.
    const zip = await makeObjZip();
    const uploadRes = await uploadModel(srv.base, trustedCookie.pair, "model.zip", zip);
    assert.equal(uploadRes.status, 201);
    const uploadBody = await uploadRes.json();
    assert.equal(uploadBody.asset.reviewStatus, "approved");
    assert.equal(uploadBody.asset.moderationStatus, "active");
    const assetId = uploadBody.asset.publicId;
    assert.equal(await fsp.stat(path.join(srv.storage.dirs.modelsApproved, assetId, "model.obj")).then(() => true), true);
    assert.equal(fs.existsSync(path.join(srv.storage.dirs.modelsPending, assetId)), false);
    const audits = await repo.findAuditLogsByActor(trusted.id);
    assert.ok(audits.some((entry) => entry.action === "asset_auto_approved_trusted"));

    // Regular user upload still requires manual review.
    const regularUpload = await uploadModel(srv.base, regularCookie.pair, "regular.zip", zip);
    assert.equal(regularUpload.status, 201);
    assert.equal((await regularUpload.json()).asset.reviewStatus, "pending_review");

    // Trusted validation still rejects Zip Slip, bad magic, external URI, over-triangle.
    const slipZip = await makeObjZip({ "../evil.obj": "oops" });
    const slipRes = await uploadModel(srv.base, trustedCookie.pair, "slip.zip", slipZip);
    assert.equal(slipRes.status, 422);
    assert.equal((await slipRes.json()).code, "model_zip_slip");

    const badRes = await uploadModel(srv.base, trustedCookie.pair, "bad.zip", Buffer.from("not a zip or glb"));
    assert.equal(badRes.status, 422);

    const externalGlb = await makeGlb({
        asset: { version: "2.0" },
        buffers: [{ uri: "https://evil.example/x.bin", byteLength: 4 }]
    });
    const extRes = await uploadModel(srv.base, trustedCookie.pair, "external.glb", externalGlb);
    assert.equal(extRes.status, 422);
    assert.equal((await extRes.json()).code, "model_external_uri");

    const twoTriangles = "o two\nv 0 0 0\nv 1 0 0\nv 0 1 0\nv 1 1 0\nf 1 2 3\nf 2 4 3\n";
    const overRes = await uploadModel(srv.base, trustedCookie.pair, "over.zip", await makeObjZip({ "model.obj": twoTriangles }));
    assert.equal(overRes.status, 422);
    assert.equal((await overRes.json()).code, "model_too_many_triangles");

    // Admin can still access admin API.
    const adminOk = await fetch(`${srv.base}/api/admin/users`, { headers: { cookie: adminCookie.pair } });
    assert.equal(adminOk.status, 200);
});

test("site controls: pause registrations, freeze API keys, pause uploads, maintenance, announcement cache/invalidation", async (t) => {
    const config = makeAuthConfig({
        discordEnabled: true,
        discordClientId: "client-id",
        discordClientSecret: "client-secret",
        discordRedirectUri: "https://rblx.harrycore.web.id/api/auth/discord/callback"
    });
    const fakeFetch = async (url) => {
        if (String(url).includes("oauth2/token")) {
            return { ok: true, json: async () => ({ access_token: "token" }) };
        }
        return {
            ok: true,
            json: async () => ({ id: "discord-new-1", username: "discordnew", email: null })
        };
    };
    const srv = await startServer({ config, fetch: fakeFetch });
    t.after(() => srv.close());
    const repo = srv.repo;
    const admin = await seedUser(repo, { username: "siteadmin", role: "admin", passwordHash: null });
    const user = await seedUser(repo, { username: "siteuser", passwordHash: "scrypt$16384$8$1$c2FsdA$aGFzaA" });
    const adminCookie = await sessionCookieFor(repo, admin);
    const userCookie = await sessionCookieFor(repo, user);
    const key = await createKeyForUser(repo, user, { name: "Freeze key" });

    // Public status defaults.
    const status0 = await (await fetch(`${srv.base}/api/site/status`)).json();
    assert.equal(status0.registrationsPaused, false);
    assert.equal(status0.maintenanceMode, false);

    // Announcement update invalidates cache immediately + persists metadata.
    const patchAnn = await sendJson(srv.base, "PATCH", "/api/admin/site-controls", {
        announcement: { enabled: true, level: "warn", message: "Maintenance at 10" }
    }, { cookie: adminCookie.pair });
    assert.equal(patchAnn.status, 200);
    const annBody = await patchAnn.json();
    assert.ok(annBody.changedKeys.includes("announcement"));
    assert.equal(annBody.settings.announcement.enabled, true);
    assert.equal(annBody.settings.announcement.level, "warn");
    assert.equal(annBody.metadata.announcement.updatedByUsername, "siteadmin");
    assert.ok(annBody.diskUsage && typeof annBody.diskUsage.totalBytes === "number");
    const statusAnn = await (await fetch(`${srv.base}/api/site/status`)).json();
    assert.deepEqual(statusAnn.announcement, { enabled: true, level: "warn", message: "Maintenance at 10" });
    const auditUpdate = (await repo.findAuditLogsByActor(admin.id)).find((e) => e.action === "admin_site_controls_updated");
    assert.ok(auditUpdate && auditUpdate.metadata.changedKeys.includes("announcement"));

    // Invalid schema rejected.
    const badPatch = await sendJson(srv.base, "PATCH", "/api/admin/site-controls", {
        announcement: { enabled: true, level: "urgent", message: "x".repeat(241) }
    }, { cookie: adminCookie.pair });
    assert.equal(badPatch.status, 400);

    // registrations_paused blocks password signup + new Discord signup; existing login works.
    await sendJson(srv.base, "PATCH", "/api/admin/site-controls", { registrationsPaused: true }, { cookie: adminCookie.pair });
    const blockedReg = await sendJson(srv.base, "POST", "/api/auth/register", {
        username: "newperson", email: "newperson@example.test", password: "password123"
    });
    assert.equal(blockedReg.status, 503);
    assert.equal((await blockedReg.json()).code, "registrations_paused");

    const state = "discord-state-123";
    await repo.createChallenge({
        id: crypto.createHash("sha256").update(state).digest("hex"),
        userId: null,
        kind: "oauth_state",
        payload: { mode: "login", codeVerifier: "" },
        expiresAt: new Date(Date.now() + 600000),
        createdAt: new Date()
    });
    const discordRes = await fetch(`${srv.base}/api/auth/discord/callback?state=${state}&code=abc`);
    assert.equal(discordRes.status, 503);
    assert.equal((await discordRes.json()).code, "registrations_paused");

    const loginRes = await sendJson(srv.base, "POST", "/api/auth/login", {
        identifier: "siteuser",
        password: "password123"
    });
    // siteuser password hash is fake, so login reaches credential check (401), not 503.
    assert.equal(loginRes.status, 401);

    // api_keys_frozen blocks aae_live_ with 503; sessions still work.
    const pingBefore = await fetch(`${srv.base}/api/roblox/ping`, {
        headers: { authorization: `Bearer ${key.raw}` }
    });
    assert.equal(pingBefore.status, 200);
    await sendJson(srv.base, "PATCH", "/api/admin/site-controls", { apiKeysFrozen: true }, { cookie: adminCookie.pair });
    const frozen = await fetch(`${srv.base}/api/roblox/ping`, {
        headers: { authorization: `Bearer ${key.raw}` }
    });
    assert.equal(frozen.status, 503);
    assert.equal((await frozen.json()).code, "api_keys_frozen");
    const sessionStillWorks = await fetch(`${srv.base}/api/auth/me`, {
        headers: { cookie: userCookie.pair }
    });
    assert.equal(sessionStillWorks.status, 200);
    await sendJson(srv.base, "PATCH", "/api/admin/site-controls", { apiKeysFrozen: false }, { cookie: adminCookie.pair });

    // uploads_paused blocks upload routes globally with 503.
    await sendJson(srv.base, "PATCH", "/api/admin/site-controls", { uploadsPaused: true }, { cookie: adminCookie.pair });
    const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } } }).png().toBuffer();
    const userForm = new FormData();
    userForm.append("avatar", new Blob([png], { type: "image/png" }), "avatar.png");
    const pausedUpload = await fetch(`${srv.base}/api/account/avatar`, {
        method: "POST",
        headers: { cookie: userCookie.pair, origin: ALLOWED_ORIGIN },
        body: userForm
    });
    assert.equal(pausedUpload.status, 503);
    assert.equal((await pausedUpload.json()).code, "uploads_paused");
    const adminForm = new FormData();
    adminForm.append("avatar", new Blob([png], { type: "image/png" }), "avatar.png");
    const adminUpload = await fetch(`${srv.base}/api/account/avatar`, {
        method: "POST",
        headers: { cookie: adminCookie.pair, origin: ALLOWED_ORIGIN },
        body: adminForm
    });
    assert.equal(adminUpload.status, 503);
    assert.equal((await adminUpload.json()).code, "uploads_paused");
    await sendJson(srv.base, "PATCH", "/api/admin/site-controls", { uploadsPaused: false }, { cookie: adminCookie.pair });

    // maintenance_mode blocks non-admin mutations, admin can still act and turn it off.
    await sendJson(srv.base, "PATCH", "/api/admin/site-controls", { maintenanceMode: true }, { cookie: adminCookie.pair });
    const blockedProfile = await sendJson(srv.base, "PATCH", "/api/account/profile", {
        displayName: "Blocked"
    }, { cookie: userCookie.pair });
    assert.equal(blockedProfile.status, 503);
    assert.equal((await blockedProfile.json()).code, "maintenance_mode");
    const readStatus = await fetch(`${srv.base}/api/site/status`);
    assert.equal(readStatus.status, 200);
    const adminTurnOff = await sendJson(srv.base, "PATCH", "/api/admin/site-controls", {
        maintenanceMode: false
    }, { cookie: adminCookie.pair });
    assert.equal(adminTurnOff.status, 200);

    // Prune + flush-cache endpoints.
    const prune = await sendJson(srv.base, "POST", "/api/admin/site-controls/prune", {}, { cookie: adminCookie.pair });
    assert.equal(prune.status, 200);
    const pruneBody = await prune.json();
    assert.equal(typeof pruneBody.counts.rejectedUploadsDeleted, "number");
    const flush = await sendJson(srv.base, "POST", "/api/admin/site-controls/flush-cache", {}, { cookie: adminCookie.pair });
    assert.equal(flush.status, 200);
    assert.equal(srv.profileCache.cleared >= 1, true);
    const audits = await repo.findAuditLogsByActor(admin.id);
    assert.ok(audits.some((e) => e.action === "admin_cache_flushed"));
});

test("storage prune purges revoked API keys older than 7 days, expired sessions/challenges, keeps recent keys + audit logs", async (t) => {
    const srv = await startServer();
    t.after(() => srv.close());
    const repo = srv.repo;
    const user = await seedUser(repo, { username: "pruneuser" });
    const oldDate = new Date(Date.now() - 8 * 86400000);
    const recentDate = new Date(Date.now() - 2 * 86400000);
    const active = await createKeyForUser(repo, user, { name: "Active" });
    const oldRevoked = await createKeyForUser(repo, user, { name: "Old revoked", revokedAt: oldDate });
    const recentRevoked = await createKeyForUser(repo, user, { name: "Recent revoked", revokedAt: recentDate });
    await repo.createSession({
        id: hashSessionToken("expired-token"),
        userId: user.id,
        expiresAt: new Date(Date.now() - 1000),
        lastUsedAt: new Date(Date.now() - 5000),
        createdAt: new Date(Date.now() - 5000)
    });
    await repo.createSession({
        id: hashSessionToken("active-token"),
        userId: user.id,
        expiresAt: new Date(Date.now() + 3600000),
        lastUsedAt: new Date(),
        createdAt: new Date()
    });
    await repo.createChallenge({
        id: "old-challenge",
        userId: user.id,
        kind: "webauthn_reg",
        payload: {},
        expiresAt: new Date(Date.now() - 1000),
        createdAt: new Date(Date.now() - 2000)
    });
    await repo.createChallenge({
        id: "fresh-challenge",
        userId: user.id,
        kind: "webauthn_reg",
        payload: {},
        expiresAt: new Date(Date.now() + 60000),
        createdAt: new Date()
    });
    await repo.createAuditLog({ actorUserId: user.id, targetType: "api_key", targetId: oldRevoked.key.publicId, action: "api_key_created", metadata: {}, createdAt: oldDate });
    await repo.createAuditLog({ actorUserId: user.id, targetType: "api_key", targetId: oldRevoked.key.publicId, action: "api_key_revoked", metadata: {}, createdAt: oldDate });
    const auditCountBefore = repo.auditLogs.length;

    const counts = await runStoragePrune({ repository: repo, mediaService: srv.mediaService, storage: srv.storage, now: new Date() });
    assert.equal(counts.revokedApiKeysPurged, 1);
    assert.equal(counts.expiredSessionsPurged, 1);
    assert.equal(counts.expiredChallengesPurged, 1);
    assert.equal(repo.auditLogs.length, auditCountBefore, "audit_logs must never be deleted");
    assert.ok(await repo.findApiKeyByPublicId(active.key.publicId));
    assert.equal(await repo.findApiKeyByPublicId(oldRevoked.key.publicId), null);
    assert.ok(await repo.findApiKeyByPublicId(recentRevoked.key.publicId));
    assert.equal(repo.sessions.has(hashSessionToken("expired-token")), false);
    assert.equal(repo.sessions.has(hashSessionToken("active-token")), true);
    assert.equal(repo.challenges.has("old-challenge"), false);
    assert.equal(repo.challenges.has("fresh-challenge"), true);
});

test("admin user inspector: scoped filters, edit/suspend, self guards, typed delete cleanup, last-admin guard", async (t) => {
    const srv = await startServer();
    t.after(() => srv.close());
    const repo = srv.repo;
    const admin = await seedUser(repo, { username: "inspectadmin", role: "admin", passwordHash: null });
    const target = await seedUser(repo, {
        username: "targetuser",
        role: "user",
        displayName: "Target",
        passwordHash: await hashPassword("password123")
    });
    const other = await seedUser(repo, { username: "otheruser", role: "user" });
    const adminCookie = await sessionCookieFor(repo, admin);
    const targetCookie = await sessionCookieFor(repo, target);
    const otherCookie = await sessionCookieFor(repo, other);

    // Seed avatar + uploaded model files for target.
    const avatarKey = `${target.publicId}/${"a".repeat(16)}.webp`;
    await repo.updateUserAvatarKey(target.id, avatarKey);
    await fsp.mkdir(srv.storage.avatarDir(target.publicId), { recursive: true });
    await fsp.writeFile(path.join(srv.storage.avatarDir(target.publicId), `${"a".repeat(16)}.webp`), Buffer.from("webp"));
    const assetId = "targetasset0001";
    await repo.createPublishedAsset({
        publicId: assetId,
        userId: target.id,
        robloxUserId: null,
        robloxUsername: "",
        title: "Target Model",
        description: "",
        tags: [],
        preset: null,
        sourceType: "uploaded_model",
        reviewStatus: "approved",
        category: "avatar",
        license: "personal_use",
        sourceFormat: "obj",
        storageKey: assetId,
        thumbKey: null,
        fileSha256: "a".repeat(64),
        fileSizeBytes: 10,
        validation: {},
        reviewedByUserId: admin.id,
        reviewedAt: new Date(),
        reviewNote: null,
        thumbnailUrl: null,
        visibility: "public",
        moderationStatus: "active",
        moderationReason: null,
        likeCount: 0,
        createdAt: new Date(),
        updatedAt: new Date()
    });
    await fsp.mkdir(srv.storage.modelDir("approved", assetId), { recursive: true });
    await fsp.writeFile(path.join(srv.storage.modelDir("approved", assetId), "model.obj"), "o x\n");
    const keyTarget = await createKeyForUser(repo, target, { name: "Target key" });
    const keyOther = await createKeyForUser(repo, other, { name: "Other key" });
    await repo.createAuditLog({ actorUserId: target.id, targetType: "user", targetId: target.publicId, action: "profile_updated", metadata: {} });
    await repo.createAuditLog({ actorUserId: other.id, targetType: "user", targetId: other.publicId, action: "profile_updated", metadata: {} });

    // Inspector detail + summary.
    const detail = await fetch(`${srv.base}/api/admin/users/${target.username}`, {
        headers: { cookie: adminCookie.pair }
    });
    assert.equal(detail.status, 200);
    const detailBody = await detail.json();
    assert.equal(detailBody.user.username, "targetuser");
    assert.equal(detailBody.summary.approvedUploads, 1);
    assert.equal(detailBody.summary.activeApiKeys, 1);
    assert.equal(typeof detailBody.summary.accountAgeDays, "number");

    // Scoped ?user= filters.
    const keysRes = await fetch(`${srv.base}/api/admin/api-keys?user=${target.username}`, {
        headers: { cookie: adminCookie.pair }
    });
    const keysBody = await keysRes.json();
    assert.equal(keysBody.keys.length, 1);
    assert.equal(keysBody.keys[0].publicId, keyTarget.key.publicId);
    assert.ok(!keysBody.keys.some((k) => k.publicId === keyOther.key.publicId));
    const assetsRes = await fetch(`${srv.base}/api/admin/assets?user=${target.publicId}`, {
        headers: { cookie: adminCookie.pair }
    });
    const assetsBody = await assetsRes.json();
    assert.equal(assetsBody.assets.length, 1);
    assert.equal(assetsBody.assets[0].publicId, assetId);
    const logsRes = await fetch(`${srv.base}/api/admin/audit-logs?user=${target.username}`, {
        headers: { cookie: adminCookie.pair }
    });
    const logsBody = await logsRes.json();
    assert.ok(logsBody.logs.some((l) => l.actorUserId === target.id));
    assert.ok(!logsBody.logs.some((l) => l.actorUserId === other.id));
    const missingFilter = await fetch(`${srv.base}/api/admin/assets?user=nosuchuser`, {
        headers: { cookie: adminCookie.pair }
    });
    assert.equal(missingFilter.status, 404);

    // Edit profile + role + suspend revokes sessions immediately.
    const editRes = await sendJson(srv.base, "PATCH", `/api/admin/users/${target.username}`, {
        displayName: "Edited Target",
        bio: "New bio",
        robloxUserId: "123456",
        role: "trusted"
    }, { cookie: adminCookie.pair });
    assert.equal(editRes.status, 200);
    const edited = (await editRes.json()).user;
    assert.equal(edited.displayName, "Edited Target");
    assert.equal(edited.role, "trusted");
    assert.equal(edited.bio, "New bio");
    assert.equal(edited.robloxUserId, "123456");
    assert.ok(repo.sessions.size >= 2);

    const suspendRes = await sendJson(srv.base, "PATCH", `/api/admin/users/${target.username}`, {
        status: "suspended"
    }, { cookie: adminCookie.pair });
    assert.equal(suspendRes.status, 200);
    const sessionsAfterSuspend = await repo.listSessionsByUserId(target.id, new Date());
    assert.equal(sessionsAfterSuspend.length, 0);
    assert.ok((await repo.findAuditLogsByActor(admin.id)).some((e) => e.action === "admin_user_suspended"));
    const targetLogin = await sendJson(srv.base, "POST", "/api/auth/login", {
        identifier: target.username,
        password: "password123"
    });
    assert.equal(targetLogin.status, 403);

    // Self guards.
    const selfDemote = await sendJson(srv.base, "PATCH", `/api/admin/users/${admin.username}`, {
        role: "user"
    }, { cookie: adminCookie.pair });
    assert.equal(selfDemote.status, 409);
    const selfSuspend = await sendJson(srv.base, "PATCH", `/api/admin/users/${admin.username}`, {
        status: "suspended"
    }, { cookie: adminCookie.pair });
    assert.equal(selfSuspend.status, 409);
    const selfDelete = await sendJson(srv.base, "DELETE", `/api/admin/users/${admin.username}`, {
        confirmUsername: admin.username
    }, { cookie: adminCookie.pair });
    assert.equal(selfDelete.status, 409);

    // Typed username mismatch then successful hard delete cleans disk files.
    const badConfirm = await sendJson(srv.base, "DELETE", `/api/admin/users/${target.username}`, {
        confirmUsername: "wrong"
    }, { cookie: adminCookie.pair });
    assert.equal(badConfirm.status, 400);
    assert.equal((await badConfirm.json()).code, "confirm_username_mismatch");

    const delRes = await sendJson(srv.base, "DELETE", `/api/admin/users/${target.username}`, {
        confirmUsername: target.username
    }, { cookie: adminCookie.pair });
    assert.equal(delRes.status, 200);
    assert.equal(await repo.findUserById(target.id), null);
    assert.equal(fs.existsSync(srv.storage.avatarDir(target.publicId)), false);
    assert.equal(fs.existsSync(srv.storage.modelDir("approved", assetId)), false);
    const deleteAudit = (await repo.findAuditLogsByActor(admin.id)).find((e) => e.action === "admin_user_deleted");
    assert.ok(deleteAudit);
    assert.equal(deleteAudit.metadata.username, target.username);
    assert.equal(deleteAudit.actorUserId, admin.id);

    // Last-admin deletion guard (simulate only one admin counted).
    const admin2 = await seedUser(repo, { username: "admin2", role: "admin" });
    const originalCount = repo.countUsersByRole.bind(repo);
    repo.countUsersByRole = async () => 1;
    const lastAdminRes = await sendJson(srv.base, "DELETE", `/api/admin/users/${admin2.username}`, {
        confirmUsername: admin2.username
    }, { cookie: adminCookie.pair });
    repo.countUsersByRole = originalCount;
    assert.equal(lastAdminRes.status, 409);
    assert.equal((await lastAdminRes.json()).code, "last_admin_forbidden");
});

test("asset power tools: edit metadata, transfer ownership, hard delete, bulk actions with partial failures", async (t) => {
    const srv = await startServer();
    t.after(() => srv.close());
    const repo = srv.repo;
    const admin = await seedUser(repo, { username: "assetadmin", role: "admin" });
    const owner = await seedUser(repo, { username: "assetowner", role: "user" });
    const target = await seedUser(repo, { username: "assettarget", role: "user" });
    const suspended = await seedUser(repo, { username: "assetsuspended", role: "user", status: "suspended" });
    const adminCookie = await sessionCookieFor(repo, admin);

    async function seedAsset(publicId, overrides = {}) {
        const asset = await repo.createPublishedAsset({
            publicId,
            userId: owner.id,
            robloxUserId: null,
            robloxUsername: "",
            title: overrides.title || "Seed Asset",
            description: "seed",
            tags: ["one"],
            preset: null,
            sourceType: "uploaded_model",
            reviewStatus: overrides.reviewStatus || "approved",
            category: "avatar",
            license: "personal_use",
            sourceFormat: "obj",
            storageKey: publicId,
            thumbKey: null,
            fileSha256: overrides.fileSha256 || crypto.randomBytes(32).toString("hex"),
            fileSizeBytes: 12,
            validation: { triangles: 1 },
            reviewedByUserId: admin.id,
            reviewedAt: new Date(),
            reviewNote: null,
            thumbnailUrl: null,
            visibility: "public",
            moderationStatus: overrides.moderationStatus || "active",
            moderationReason: null,
            likeCount: 0,
            createdAt: new Date(),
            updatedAt: new Date()
        });
        const statusDir = (overrides.reviewStatus || "approved") === "pending_review" ? "pending" : "approved";
        await fsp.mkdir(srv.storage.modelDir(statusDir, publicId), { recursive: true });
        await fsp.writeFile(path.join(srv.storage.modelDir(statusDir, publicId), "model.obj"), "o x\n");
        return asset;
    }

    const editAsset = await seedAsset("assetedit00001");
    const editRes = await sendJson(srv.base, "PATCH", `/api/admin/assets/${editAsset.publicId}`, {
        title: "Edited Title",
        description: "Edited desc",
        tags: ["edited", "tags"],
        category: "clothing",
        license: "cc_by",
        visibility: "unlisted"
    }, { cookie: adminCookie.pair });
    assert.equal(editRes.status, 200);
    const edited = (await editRes.json()).asset;
    assert.equal(edited.title, "Edited Title");
    assert.equal(edited.description, "Edited desc");
    assert.deepEqual(edited.tags, ["edited", "tags"]);
    assert.equal(edited.category, "clothing");
    assert.equal(edited.license, "cc_by");
    assert.equal(edited.visibility, "unlisted");
    assert.ok((await repo.findAuditLogsByActor(admin.id)).some((e) => e.action === "admin_asset_updated"));

    // Transfer ownership preserves storage key; suspended target rejected.
    const transferRes = await sendJson(srv.base, "POST", `/api/admin/assets/${editAsset.publicId}/transfer`, {
        targetUsername: target.username
    }, { cookie: adminCookie.pair });
    assert.equal(transferRes.status, 200);
    const transferred = (await transferRes.json()).asset;
    assert.equal(transferred.author.username, target.username);
    const storedAfterTransfer = await repo.findPublishedAssetByPublicId(editAsset.publicId, null);
    assert.equal(storedAfterTransfer.storageKey, editAsset.publicId);
    const transferAudit = (await repo.findAuditLogsByActor(admin.id)).find((e) => e.action === "admin_asset_transferred");
    assert.equal(transferAudit.metadata.fromUsername, owner.username);
    assert.equal(transferAudit.metadata.toUsername, target.username);
    const transferSuspended = await sendJson(srv.base, "POST", `/api/admin/assets/${editAsset.publicId}/transfer`, {
        targetUsername: suspended.username
    }, { cookie: adminCookie.pair });
    assert.equal(transferSuspended.status, 409);

    // Hard delete removes row and disk files.
    const deleteAsset = await seedAsset("assetdelete0001");
    const delRes = await sendJson(srv.base, "DELETE", `/api/admin/assets/${deleteAsset.publicId}`, undefined, {
        cookie: adminCookie.pair
    });
    assert.equal(delRes.status, 200);
    assert.equal(await repo.findPublishedAssetByPublicId(deleteAsset.publicId, null), null);
    assert.equal(fs.existsSync(srv.storage.modelDir("approved", deleteAsset.publicId)), false);
    assert.ok((await repo.findAuditLogsByActor(admin.id)).some((e) => e.action === "admin_asset_deleted"));

    // Bulk hide/restore/delete with partial failure; approve/reject with pending models.
    const bulkA = await seedAsset("assetbulka0001");
    const bulkB = await seedAsset("assetbulkb0001");
    const bulkHide = await sendJson(srv.base, "POST", "/api/admin/assets/bulk", {
        action: "hide",
        publicIds: [bulkA.publicId, "missingasset0001"],
        reason: "Bulk hide"
    }, { cookie: adminCookie.pair });
    assert.equal(bulkHide.status, 200);
    const hideBody = await bulkHide.json();
    assert.deepEqual(hideBody.succeeded, [bulkA.publicId]);
    assert.equal(hideBody.failed.length, 1);
    assert.equal(hideBody.failed[0].publicId, "missingasset0001");
    assert.equal((await repo.findPublishedAssetByPublicId(bulkA.publicId, null)).moderationStatus, "hidden");

    const pendingA = await seedAsset("assetpending001", { reviewStatus: "pending_review" });
    const pendingB = await seedAsset("assetpending002", { reviewStatus: "pending_review" });
    const bulkApprove = await sendJson(srv.base, "POST", "/api/admin/assets/bulk", {
        action: "approve",
        publicIds: [pendingA.publicId, pendingB.publicId]
    }, { cookie: adminCookie.pair });
    assert.equal(bulkApprove.status, 200);
    const approveBody = await bulkApprove.json();
    assert.deepEqual(approveBody.succeeded.sort(), [pendingA.publicId, pendingB.publicId].sort());
    assert.equal((await repo.findPublishedAssetByPublicId(pendingA.publicId, null)).reviewStatus, "approved");

    const bulkDelete = await sendJson(srv.base, "POST", "/api/admin/assets/bulk", {
        action: "delete",
        publicIds: [bulkB.publicId]
    }, { cookie: adminCookie.pair });
    assert.equal(bulkDelete.status, 200);
    assert.deepEqual((await bulkDelete.json()).succeeded, [bulkB.publicId]);
    assert.equal(await repo.findPublishedAssetByPublicId(bulkB.publicId, null), null);

    const tooMany = Array.from({ length: 26 }, (_, i) => `assetbulk${String(i).padStart(4, "0")}`);
    const capRes = await sendJson(srv.base, "POST", "/api/admin/assets/bulk", {
        action: "hide",
        publicIds: tooMany
    }, { cookie: adminCookie.pair });
    assert.equal(capRes.status, 400);
});
