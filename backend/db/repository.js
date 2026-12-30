"use strict";

// MySQL repository for accounts, sessions, and audit logs. All DB access for
// auth lives behind this interface so auth routes can be unit tested with an
// in-memory stub and no live MySQL server.

// Normalize JSON columns across drivers/servers: MySQL 8 / mysql2 v3.27+
// often return parsed objects, while older or differently configured MariaDB
// servers can return raw JSON strings. Always expose a JS value (or null).
function parseJsonColumn(value) {
    if (value === null || value === undefined) {
        return null;
    }
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed) {
            return null;
        }
        try {
            return JSON.parse(trimmed);
        } catch {
            return null;
        }
    }
    if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) {
        try {
            return parseJsonColumn(value.toString("utf8"));
        } catch {
            return null;
        }
    }
    if (typeof value === "object") {
        return value;
    }
    if (typeof value === "boolean" || typeof value === "number") {
        return value;
    }
    return null;
}

function mapUser(row) {
    if (!row) {
        return null;
    }

    return {
        id: row.id,
        publicId: row.public_id,
        username: row.username,
        displayName: row.display_name,
        email: row.email,
        emailVerifiedAt: row.email_verified_at,
        passwordHash: row.password_hash,
        role: row.role,
        status: row.status,
        robloxUserId: row.roblox_user_id,
        bio: row.bio,
        avatarKey: row.avatar_key ?? null,
        prefsJson: parseJsonColumn(row.prefs_json),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        lastLoginAt: row.last_login_at
    };
}

function mapAuditLog(row) {
    if (!row) {
        return null;
    }
    return {
        id: row.id,
        actorUserId: row.actor_user_id,
        targetType: row.target_type,
        targetId: row.target_id,
        action: row.action,
        metadata: parseJsonColumn(row.metadata),
        createdAt: row.created_at
    };
}

const DEFAULT_API_KEY_SCOPES = Object.freeze(["roblox:read"]);

function mapApiKey(row) {
    if (!row) {
        return null;
    }
    const parsedScopes = parseJsonColumn(row.scopes);
    const scopes = Array.isArray(parsedScopes) && parsedScopes.length
        ? parsedScopes.filter((scope) => typeof scope === "string")
        : [...DEFAULT_API_KEY_SCOPES];
    return {
        id: row.id,
        publicId: row.public_id,
        userId: row.user_id,
        name: row.name,
        keyPrefix: row.key_prefix,
        keyHash: row.key_hash,
        scopes: scopes.length ? scopes : [...DEFAULT_API_KEY_SCOPES],
        rateLimitMax: Number(row.rate_limit_max) || 60,
        requestCount: Number(row.request_count) || 0,
        lastUsedAt: row.last_used_at,
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at,
        createdAt: row.created_at
    };
}

function mapAdminUser(row) {
    if (!row) {
        return null;
    }
    return {
        id: row.id,
        publicId: row.public_id,
        username: row.username,
        displayName: row.display_name,
        email: row.email,
        role: row.role,
        status: row.status,
        robloxUserId: row.roblox_user_id,
        avatarKey: row.avatar_key ?? null,
        createdAt: row.created_at,
        lastLoginAt: row.last_login_at,
        activeKeyCount: Number(row.active_key_count) || 0,
        activeSessionCount: Number(row.active_session_count) || 0
    };
}

function mapAdminAuditLog(row) {
    if (!row) {
        return null;
    }
    return {
        id: row.id,
        actorUserId: row.actor_user_id,
        actorUsername: row.actor_username ?? null,
        actorPublicId: row.actor_public_id ?? null,
        targetType: row.target_type,
        targetId: row.target_id,
        action: row.action,
        metadata: parseJsonColumn(row.metadata),
        createdAt: row.created_at
    };
}

function mapPasskey(row) {
    if (!row) {
        return null;
    }
    const transports = parseJsonColumn(row.transports);
    return {
        id: row.id,
        publicId: row.public_id,
        userId: row.user_id,
        credentialId: row.credential_id,
        publicKey: row.public_key === null || row.public_key === undefined
            ? null
            : (Buffer.isBuffer(row.public_key) ? row.public_key : Buffer.from(row.public_key)),
        counter: Number(row.counter) || 0,
        deviceType: row.device_type ?? null,
        backedUp: row.backed_up === true || Number(row.backed_up) === 1,
        transports: Array.isArray(transports)
            ? transports.filter((transport) => typeof transport === "string")
            : [],
        label: row.label || "",
        lastUsedAt: row.last_used_at ?? null,
        createdAt: row.created_at ?? null
    };
}

function mapOauthAccount(row) {
    if (!row) {
        return null;
    }
    return {
        id: row.id,
        userId: row.user_id,
        provider: row.provider,
        providerUserId: row.provider_user_id,
        providerUsername: row.provider_username,
        createdAt: row.created_at ?? null
    };
}

function mapAuthChallenge(row) {
    if (!row) {
        return null;
    }
    return {
        id: row.id,
        userId: row.user_id ?? null,
        kind: row.kind,
        payload: parseJsonColumn(row.payload_json),
        expiresAt: row.expires_at ?? null,
        createdAt: row.created_at ?? null
    };
}

function mapPublishedAsset(row) {
    if (!row) {
        return null;
    }
    const tags = parseJsonColumn(row.tags_json);
    const preset = parseJsonColumn(row.preset_json);
    return {
        id: row.id,
        publicId: row.public_id,
        userId: row.user_id,
        robloxUserId: row.roblox_user_id === null || row.roblox_user_id === undefined
            ? null
            : String(row.roblox_user_id),
        robloxUsername: row.roblox_username || "",
        title: row.title,
        description: row.description || "",
        tags: Array.isArray(tags)
            ? tags.filter((tag) => typeof tag === "string")
            : [],
        preset: preset && typeof preset === "object" && !Array.isArray(preset)
            ? preset
            : null,
        thumbnailUrl: row.thumbnail_url ?? null,
        visibility: row.visibility || "public",
        moderationStatus: row.moderation_status || "active",
        moderationReason: row.moderation_reason ?? null,
        sourceType: row.source_type || "roblox_preset",
        reviewStatus: row.review_status || "approved",
        category: row.category || "avatar",
        license: row.license || "personal_use",
        sourceFormat: row.source_format || "roblox",
        storageKey: row.storage_key ?? null,
        thumbKey: row.thumb_key ?? null,
        fileSha256: row.file_sha256 ?? null,
        fileSizeBytes: Number(row.file_size_bytes) || 0,
        validation: parseJsonColumn(row.validation_json),
        reviewedByUserId: row.reviewed_by_user_id ?? null,
        reviewedAt: row.reviewed_at ?? null,
        reviewNote: row.review_note ?? null,
        likeCount: Number(row.like_count) || 0,
        likedByMe: row.liked_by_me === true || Number(row.liked_by_me) === 1,
        author: row.author_username
            ? {
                publicId: row.author_public_id,
                username: row.author_username,
                displayName: row.author_display_name || row.author_username,
                avatarKey: row.author_avatar_key ?? null,
                ...(row.author_email !== undefined ? { email: row.author_email ?? null } : {})
            }
            : null,
        createdAt: row.created_at ?? null,
        updatedAt: row.updated_at ?? null
    };
}

function mapSession(row, prefix = "s_") {
    if (!row) {
        return null;
    }

    return {
        id: row[`${prefix}id`],
        userId: row[`${prefix}user_id`],
        userAgent: row[`${prefix}user_agent`],
        ipPrefix: row[`${prefix}ip_prefix`],
        expiresAt: row[`${prefix}expires_at`],
        lastUsedAt: row[`${prefix}last_used_at`],
        createdAt: row[`${prefix}created_at`]
    };
}

function createMysqlRepository(pool) {
    const repository = {
        async findUserByUsername(username) {
            const [rows] = await pool.execute(
                "SELECT * FROM users WHERE username = ? LIMIT 1",
                [username]
            );
            return mapUser(rows[0]);
        },

        async findUserByEmail(email) {
            const [rows] = await pool.execute(
                "SELECT * FROM users WHERE email = ? LIMIT 1",
                [email]
            );
            return mapUser(rows[0]);
        },

        async findUserById(id) {
            const [rows] = await pool.execute(
                "SELECT * FROM users WHERE id = ? LIMIT 1",
                [id]
            );
            return mapUser(rows[0]);
        },

        async findUserByPublicId(publicId) {
            const [rows] = await pool.execute(
                "SELECT * FROM users WHERE public_id = ? LIMIT 1",
                [publicId]
            );
            return mapUser(rows[0]);
        },

        async createUser(user) {
            const [result] = await pool.execute(
                `INSERT INTO users
                    (public_id, username, display_name, email, email_verified_at,
                     password_hash, role, status, roblox_user_id, bio, avatar_key, prefs_json,
                     created_at, updated_at, last_login_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    user.publicId,
                    user.username,
                    user.displayName,
                    user.email ?? null,
                    user.emailVerifiedAt ?? null,
                    user.passwordHash ?? null,
                    user.role || "user",
                    user.status || "active",
                    user.robloxUserId ?? null,
                    user.bio || "",
                    user.avatarKey ?? null,
                    user.prefsJson === undefined || user.prefsJson === null
                        ? null
                        : JSON.stringify(user.prefsJson),
                    user.createdAt || new Date(),
                    user.updatedAt || user.createdAt || new Date(),
                    user.lastLoginAt ?? null
                ]
            );
            return repository.findUserById(result.insertId);
        },

        async updateLastLogin(userId, when) {
            await pool.execute(
                "UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?",
                [when, when, userId]
            );
        },

        async updateUserProfile(userId, profile, when) {
            await pool.execute(
                `UPDATE users
                 SET display_name = ?, bio = ?, roblox_user_id = ?, updated_at = ?
                 WHERE id = ?`,
                [
                    profile.displayName,
                    profile.bio || "",
                    profile.robloxUserId ?? null,
                    when || new Date(),
                    userId
                ]
            );
            return repository.findUserById(userId);
        },

        async updatePasswordHash(userId, passwordHash, when) {
            await pool.execute(
                "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
                [passwordHash, when || new Date(), userId]
            );
        },

        async updatePrefsJson(userId, prefsJson, when) {
            await pool.execute(
                "UPDATE users SET prefs_json = ?, updated_at = ? WHERE id = ?",
                [
                    prefsJson === undefined || prefsJson === null
                        ? null
                        : JSON.stringify(parseJsonColumn(prefsJson) ?? prefsJson),
                    when || new Date(),
                    userId
                ]
            );
            return repository.findUserById(userId);
        },

        async updateUserAvatarKey(userId, avatarKey, when) {
            await pool.execute(
                "UPDATE users SET avatar_key = ?, updated_at = ? WHERE id = ?",
                [
                    avatarKey === undefined ? null : avatarKey,
                    when || new Date(),
                    userId
                ]
            );
            return repository.findUserById(userId);
        },

        async createSession(session) {
            await pool.execute(
                `INSERT INTO sessions
                    (id, user_id, user_agent, ip_prefix, expires_at, last_used_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    session.id,
                    session.userId,
                    session.userAgent || "",
                    session.ipPrefix || "",
                    session.expiresAt,
                    session.lastUsedAt || new Date(),
                    session.createdAt || new Date()
                ]
            );
            return session;
        },

        async findSessionWithUser(sessionId) {
            const [rows] = await pool.execute(
                `SELECT
                    u.*,
                    s.id AS s_id,
                    s.user_id AS s_user_id,
                    s.user_agent AS s_user_agent,
                    s.ip_prefix AS s_ip_prefix,
                    s.expires_at AS s_expires_at,
                    s.last_used_at AS s_last_used_at,
                    s.created_at AS s_created_at
                 FROM sessions s
                 JOIN users u ON u.id = s.user_id
                 WHERE s.id = ?
                 LIMIT 1`,
                [sessionId]
            );
            if (!rows.length) {
                return null;
            }
            return {
                user: mapUser(rows[0]),
                session: mapSession(rows[0])
            };
        },

        async touchSession(sessionId, when) {
            await pool.execute(
                "UPDATE sessions SET last_used_at = ? WHERE id = ?",
                [when, sessionId]
            );
        },

        async deleteSession(sessionId) {
            await pool.execute("DELETE FROM sessions WHERE id = ?", [sessionId]);
        },

        async listSessionsByUserId(userId, now) {
            const [rows] = await pool.execute(
                `SELECT id, user_id, user_agent, ip_prefix, expires_at, last_used_at, created_at
                 FROM sessions
                 WHERE user_id = ? AND expires_at > ?
                 ORDER BY last_used_at DESC, created_at DESC`,
                [userId, now || new Date()]
            );
            return rows.map((row) => mapSession(row, ""));
        },

        async deleteSessionForUser(sessionId, userId) {
            const [result] = await pool.execute(
                "DELETE FROM sessions WHERE id = ? AND user_id = ?",
                [sessionId, userId]
            );
            return Boolean(result && result.affectedRows > 0);
        },

        async deleteOtherSessions(userId, keepSessionId) {
            const [result] = await pool.execute(
                "DELETE FROM sessions WHERE user_id = ? AND id <> ?",
                [userId, keepSessionId]
            );
            return result && result.affectedRows ? result.affectedRows : 0;
        },

        async createAuditLog(entry) {
            await pool.execute(
                `INSERT INTO audit_logs
                    (actor_user_id, target_type, target_id, action, metadata, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [
                    entry.actorUserId ?? null,
                    entry.targetType,
                    entry.targetId,
                    entry.action,
                    entry.metadata === undefined || entry.metadata === null
                        ? null
                        : JSON.stringify(entry.metadata),
                    entry.createdAt || new Date()
                ]
            );
        },

        async findAuditLogsByActor(actorUserId) {
            const [rows] = await pool.execute(
                `SELECT id, actor_user_id, target_type, target_id, action, metadata, created_at
                 FROM audit_logs
                 WHERE actor_user_id = ?
                 ORDER BY id DESC`,
                [actorUserId]
            );
            return rows.map(mapAuditLog);
        },

        async listSiteSettings() {
            const [rows] = await pool.execute(
                `SELECT setting_key, value_json, updated_by_user_id, updated_at
                 FROM site_settings
                 ORDER BY setting_key ASC`
            );
            return rows.map((row) => ({
                settingKey: row.setting_key,
                value: parseJsonColumn(row.value_json),
                updatedByUserId: row.updated_by_user_id ?? null,
                updatedAt: row.updated_at ?? null
            }));
        },

        async upsertSiteSetting(settingKey, value, updatedByUserId, when) {
            await pool.execute(
                `INSERT INTO site_settings
                    (setting_key, value_json, updated_by_user_id, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    value_json = VALUES(value_json),
                    updated_by_user_id = VALUES(updated_by_user_id),
                    updated_at = VALUES(updated_at)`,
                [
                    settingKey,
                    value === undefined || value === null ? null : JSON.stringify(value),
                    updatedByUserId ?? null,
                    when || new Date()
                ]
            );
        },

        async getAdminUserInspector(userId, now = new Date()) {
            const [assetRows] = await pool.execute(
                `SELECT
                    COALESCE(SUM(CASE WHEN source_type = 'uploaded_model' AND review_status = 'approved' THEN 1 ELSE 0 END), 0) AS approved_uploads,
                    COALESCE(SUM(CASE WHEN source_type = 'uploaded_model' AND review_status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected_uploads,
                    COALESCE(SUM(CASE WHEN source_type = 'uploaded_model' AND review_status = 'pending_review' THEN 1 ELSE 0 END), 0) AS pending_uploads,
                    COALESCE(SUM(CASE WHEN moderation_status = 'hidden' THEN 1 ELSE 0 END), 0) AS hidden_assets,
                    COUNT(*) AS total_assets
                 FROM published_assets
                 WHERE user_id = ?`,
                [userId]
            );
            const [keyRows] = await pool.execute(
                `SELECT
                    COALESCE(SUM(CASE WHEN revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) THEN 1 ELSE 0 END), 0) AS active_api_keys,
                    COALESCE(SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS revoked_api_keys
                 FROM user_api_keys
                 WHERE user_id = ?`,
                [now, userId]
            );
            const [[passkeyRow]] = await pool.execute(
                "SELECT COUNT(*) AS n FROM user_passkeys WHERE user_id = ?",
                [userId]
            );
            const [oauthRows] = await pool.execute(
                "SELECT provider FROM oauth_accounts WHERE user_id = ? ORDER BY provider ASC",
                [userId]
            );
            const assetRow = assetRows[0] || {};
            const keyRow = keyRows[0] || {};
            return {
                approvedUploads: Number(assetRow.approved_uploads) || 0,
                rejectedUploads: Number(assetRow.rejected_uploads) || 0,
                pendingUploads: Number(assetRow.pending_uploads) || 0,
                hiddenAssets: Number(assetRow.hidden_assets) || 0,
                totalAssets: Number(assetRow.total_assets) || 0,
                activeApiKeys: Number(keyRow.active_api_keys) || 0,
                revokedApiKeys: Number(keyRow.revoked_api_keys) || 0,
                passkeyCount: Number(passkeyRow && passkeyRow.n) || 0,
                oauthProviders: oauthRows.map((row) => row.provider)
            };
        },

        async countUsersByRole(role) {
            const [[row]] = await pool.execute(
                "SELECT COUNT(*) AS n FROM users WHERE role = ?",
                [role]
            );
            return Number(row && row.n) || 0;
        },

        async deleteUserById(userId) {
            const [result] = await pool.execute(
                "DELETE FROM users WHERE id = ?",
                [userId]
            );
            return Boolean(result && result.affectedRows > 0);
        },

        async purgeRevokedApiKeys(cutoff) {
            const [result] = await pool.execute(
                `DELETE FROM user_api_keys
                 WHERE revoked_at IS NOT NULL AND revoked_at < ?`,
                [cutoff]
            );
            return result && result.affectedRows ? result.affectedRows : 0;
        },

        async purgeExpiredSessions(now) {
            const [result] = await pool.execute(
                "DELETE FROM sessions WHERE expires_at < ?",
                [now || new Date()]
            );
            return result && result.affectedRows ? result.affectedRows : 0;
        },

        async updateUserAdmin(userId, changes, when) {
            await pool.execute(
                "UPDATE users SET role = ?, status = ?, updated_at = ? WHERE id = ?",
                [
                    changes.role,
                    changes.status,
                    when || new Date(),
                    userId
                ]
            );
            return repository.findUserById(userId);
        },

        async deleteAllSessionsForUser(userId) {
            const [result] = await pool.execute(
                "DELETE FROM sessions WHERE user_id = ?",
                [userId]
            );
            return result && result.affectedRows ? result.affectedRows : 0;
        },

        async createApiKey(key) {
            const [result] = await pool.execute(
                `INSERT INTO user_api_keys
                    (public_id, user_id, name, key_prefix, key_hash, scopes,
                     rate_limit_max, request_count, last_used_at, expires_at,
                     revoked_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    key.publicId,
                    key.userId,
                    key.name,
                    key.keyPrefix,
                    key.keyHash,
                    JSON.stringify(
                        Array.isArray(key.scopes) && key.scopes.length
                            ? key.scopes
                            : [...DEFAULT_API_KEY_SCOPES]
                    ),
                    key.rateLimitMax || 60,
                    key.requestCount || 0,
                    key.lastUsedAt ?? null,
                    key.expiresAt ?? null,
                    key.revokedAt ?? null,
                    key.createdAt || new Date()
                ]
            );
            return repository.findApiKeyById(result.insertId);
        },

        async findApiKeyById(id) {
            const [rows] = await pool.execute(
                "SELECT * FROM user_api_keys WHERE id = ? LIMIT 1",
                [id]
            );
            return mapApiKey(rows[0]);
        },

        async findApiKeyByPublicId(publicId) {
            const [rows] = await pool.execute(
                "SELECT * FROM user_api_keys WHERE public_id = ? LIMIT 1",
                [publicId]
            );
            return mapApiKey(rows[0]);
        },

        async findApiKeyByPublicIdForUser(publicId, userId) {
            const [rows] = await pool.execute(
                "SELECT * FROM user_api_keys WHERE public_id = ? AND user_id = ? LIMIT 1",
                [publicId, userId]
            );
            return mapApiKey(rows[0]);
        },

        async findApiKeyByHash(keyHash) {
            const [rows] = await pool.execute(
                "SELECT * FROM user_api_keys WHERE key_hash = ? LIMIT 1",
                [keyHash]
            );
            return mapApiKey(rows[0]);
        },

        async listApiKeysByUserId(userId) {
            const [rows] = await pool.execute(
                `SELECT * FROM user_api_keys
                 WHERE user_id = ?
                 ORDER BY created_at DESC, id DESC`,
                [userId]
            );
            return rows.map(mapApiKey);
        },

        async countActiveApiKeys(userId, now) {
            const [[row]] = await pool.execute(
                `SELECT COUNT(*) AS n FROM user_api_keys
                 WHERE user_id = ?
                   AND revoked_at IS NULL
                   AND (expires_at IS NULL OR expires_at > ?)`,
                [userId, now || new Date()]
            );
            return Number(row && row.n) || 0;
        },

        async revokeApiKeyForUser(publicId, userId, now) {
            const [result] = await pool.execute(
                `UPDATE user_api_keys
                 SET revoked_at = ?
                 WHERE public_id = ? AND user_id = ? AND revoked_at IS NULL`,
                [now || new Date(), publicId, userId]
            );
            return Boolean(result && result.affectedRows > 0);
        },

        async revokeApiKeyByPublicId(publicId, now) {
            const [result] = await pool.execute(
                `UPDATE user_api_keys
                 SET revoked_at = ?
                 WHERE public_id = ? AND revoked_at IS NULL`,
                [now || new Date(), publicId]
            );
            return Boolean(result && result.affectedRows > 0);
        },

        async recordApiKeyUsage(keyId, when) {
            await pool.execute(
                `UPDATE user_api_keys
                 SET request_count = request_count + 1, last_used_at = ?
                 WHERE id = ?`,
                [when || new Date(), keyId]
            );
        },

        async listAdminUsers({ q = "", role = "", status = "", limit = 20, offset = 0, now = new Date() } = {}) {
            const where = [];
            const params = [];
            if (q) {
                const like = `%${String(q).replace(/[\\%_]/g, "\\$&")}%`;
                where.push("(u.username LIKE ? OR u.display_name LIKE ? OR u.email LIKE ? OR u.public_id LIKE ?)");
                params.push(like, like, like, like);
            }
            if (role) {
                where.push("u.role = ?");
                params.push(role);
            }
            if (status) {
                where.push("u.status = ?");
                params.push(status);
            }
            const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
            const [[countRow]] = await pool.execute(
                `SELECT COUNT(*) AS n FROM users u ${whereSql}`,
                params
            );
            const [rows] = await pool.execute(
                `SELECT u.id, u.public_id, u.username, u.display_name, u.email, u.role,
                        u.status, u.roblox_user_id, u.avatar_key, u.created_at, u.last_login_at,
                        (SELECT COUNT(*) FROM user_api_keys k
                          WHERE k.user_id = u.id AND k.revoked_at IS NULL
                            AND (k.expires_at IS NULL OR k.expires_at > ?)) AS active_key_count,
                        (SELECT COUNT(*) FROM sessions s
                          WHERE s.user_id = u.id AND s.expires_at > ?) AS active_session_count
                 FROM users u
                 ${whereSql}
                 ORDER BY u.created_at DESC, u.id DESC
                 LIMIT ? OFFSET ?`,
                [now, now, ...params, limit, offset]
            );
            return {
                users: rows.map(mapAdminUser),
                total: Number(countRow && countRow.n) || 0
            };
        },

        async listAdminApiKeys({ q = "", status = "", userId = null, limit = 20, offset = 0, now = new Date() } = {}) {
            const where = [];
            const params = [];
            if (userId !== null && userId !== undefined) {
                where.push("k.user_id = ?");
                params.push(userId);
            }
            if (q) {
                const like = `%${String(q).replace(/[\\%_]/g, "\\$&")}%`;
                where.push("(k.name LIKE ? OR k.key_prefix LIKE ? OR k.public_id LIKE ? OR u.username LIKE ?)");
                params.push(like, like, like, like);
            }
            if (status === "active") {
                where.push("k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?)");
                params.push(now);
            } else if (status === "revoked") {
                where.push("k.revoked_at IS NOT NULL");
            } else if (status === "expired") {
                where.push("k.revoked_at IS NULL AND k.expires_at IS NOT NULL AND k.expires_at <= ?");
                params.push(now);
            }
            const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
            const [[countRow]] = await pool.execute(
                `SELECT COUNT(*) AS n
                 FROM user_api_keys k
                 JOIN users u ON u.id = k.user_id
                 ${whereSql}`,
                params
            );
            const [rows] = await pool.execute(
                `SELECT k.*, u.username AS owner_username, u.public_id AS owner_public_id
                 FROM user_api_keys k
                 JOIN users u ON u.id = k.user_id
                 ${whereSql}
                 ORDER BY k.created_at DESC, k.id DESC
                 LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );
            return {
                keys: rows.map((row) => ({
                    ...mapApiKey(row),
                    ownerUsername: row.owner_username,
                    ownerPublicId: row.owner_public_id
                })),
                total: Number(countRow && countRow.n) || 0
            };
        },

        async listAuditLogs({ action = "", userId = null, userPublicId = null, limit = 20, offset = 0 } = {}) {
            const where = [];
            const params = [];
            if (action) {
                where.push("a.action = ?");
                params.push(action);
            }
            if (userId !== null && userId !== undefined) {
                where.push(
                    "(a.actor_user_id = ? OR a.target_id = ? OR (a.target_type = 'asset' AND a.target_id IN (SELECT public_id FROM published_assets WHERE user_id = ?)))"
                );
                params.push(userId, userPublicId || "", userId);
            }
            const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
            const [[countRow]] = await pool.execute(
                `SELECT COUNT(*) AS n FROM audit_logs a ${whereSql}`,
                params
            );
            const [rows] = await pool.execute(
                `SELECT a.id, a.actor_user_id, u.username AS actor_username,
                        u.public_id AS actor_public_id, a.target_type, a.target_id,
                        a.action, a.metadata, a.created_at
                 FROM audit_logs a
                 LEFT JOIN users u ON u.id = a.actor_user_id
                 ${whereSql}
                 ORDER BY a.created_at DESC, a.id DESC
                 LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );
            return {
                logs: rows.map(mapAdminAuditLog),
                total: Number(countRow && countRow.n) || 0
            };
        },

        async createPasskey(passkey) {
            const [result] = await pool.execute(
                `INSERT INTO user_passkeys
                    (public_id, user_id, credential_id, public_key, counter,
                     device_type, backed_up, transports, label, last_used_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    passkey.publicId,
                    passkey.userId,
                    passkey.credentialId,
                    passkey.publicKey,
                    Number(passkey.counter) || 0,
                    passkey.deviceType ?? null,
                    passkey.backedUp ? 1 : 0,
                    passkey.transports === undefined || passkey.transports === null
                        ? null
                        : JSON.stringify(passkey.transports),
                    passkey.label || "",
                    passkey.lastUsedAt ?? null,
                    passkey.createdAt || new Date()
                ]
            );
            return repository.findPasskeyById(result.insertId);
        },

        async findPasskeyById(id) {
            const [rows] = await pool.execute(
                "SELECT * FROM user_passkeys WHERE id = ? LIMIT 1",
                [id]
            );
            return mapPasskey(rows[0]);
        },

        async findPasskeyByPublicId(publicId) {
            const [rows] = await pool.execute(
                "SELECT * FROM user_passkeys WHERE public_id = ? LIMIT 1",
                [publicId]
            );
            return mapPasskey(rows[0]);
        },

        async findPasskeyByPublicIdForUser(publicId, userId) {
            const [rows] = await pool.execute(
                "SELECT * FROM user_passkeys WHERE public_id = ? AND user_id = ? LIMIT 1",
                [publicId, userId]
            );
            return mapPasskey(rows[0]);
        },

        async findPasskeyByCredentialId(credentialId) {
            const [rows] = await pool.execute(
                "SELECT * FROM user_passkeys WHERE credential_id = ? LIMIT 1",
                [credentialId]
            );
            return mapPasskey(rows[0]);
        },

        async listPasskeysByUserId(userId) {
            const [rows] = await pool.execute(
                `SELECT * FROM user_passkeys
                 WHERE user_id = ?
                 ORDER BY created_at DESC, id DESC`,
                [userId]
            );
            return rows.map(mapPasskey);
        },

        async countPasskeysByUserId(userId) {
            const [[row]] = await pool.execute(
                "SELECT COUNT(*) AS n FROM user_passkeys WHERE user_id = ?",
                [userId]
            );
            return Number(row && row.n) || 0;
        },

        async updatePasskeyCounter(id, counter, when) {
            await pool.execute(
                "UPDATE user_passkeys SET counter = ?, last_used_at = ? WHERE id = ?",
                [Number(counter) || 0, when || new Date(), id]
            );
        },

        async updatePasskeyLabel(publicId, userId, label) {
            const [result] = await pool.execute(
                "UPDATE user_passkeys SET label = ? WHERE public_id = ? AND user_id = ?",
                [label, publicId, userId]
            );
            if (!result || !result.affectedRows) {
                return null;
            }
            return repository.findPasskeyByPublicIdForUser(publicId, userId);
        },

        async deletePasskeyForUser(publicId, userId) {
            const [result] = await pool.execute(
                "DELETE FROM user_passkeys WHERE public_id = ? AND user_id = ?",
                [publicId, userId]
            );
            return Boolean(result && result.affectedRows > 0);
        },

        async createOauthAccount(account) {
            const [result] = await pool.execute(
                `INSERT INTO oauth_accounts
                    (user_id, provider, provider_user_id, provider_username, created_at)
                 VALUES (?, ?, ?, ?, ?)`,
                [
                    account.userId,
                    account.provider,
                    account.providerUserId,
                    account.providerUsername,
                    account.createdAt || new Date()
                ]
            );
            const [rows] = await pool.execute(
                "SELECT * FROM oauth_accounts WHERE id = ? LIMIT 1",
                [result.insertId]
            );
            return mapOauthAccount(rows[0]);
        },

        async findOauthAccountByProvider(provider, providerUserId) {
            const [rows] = await pool.execute(
                `SELECT * FROM oauth_accounts
                 WHERE provider = ? AND provider_user_id = ? LIMIT 1`,
                [provider, providerUserId]
            );
            return mapOauthAccount(rows[0]);
        },

        async findOauthAccountByUserAndProvider(userId, provider) {
            const [rows] = await pool.execute(
                `SELECT * FROM oauth_accounts
                 WHERE user_id = ? AND provider = ? LIMIT 1`,
                [userId, provider]
            );
            return mapOauthAccount(rows[0]);
        },

        async listOauthAccountsByUserId(userId) {
            const [rows] = await pool.execute(
                `SELECT * FROM oauth_accounts
                 WHERE user_id = ?
                 ORDER BY created_at DESC, id DESC`,
                [userId]
            );
            return rows.map(mapOauthAccount);
        },

        async countOauthAccountsByUserId(userId) {
            const [[row]] = await pool.execute(
                "SELECT COUNT(*) AS n FROM oauth_accounts WHERE user_id = ?",
                [userId]
            );
            return Number(row && row.n) || 0;
        },

        async deleteOauthAccountForUser(userId, provider) {
            const [result] = await pool.execute(
                "DELETE FROM oauth_accounts WHERE user_id = ? AND provider = ?",
                [userId, provider]
            );
            return Boolean(result && result.affectedRows > 0);
        },

        async createChallenge(challenge) {
            await pool.execute(
                `INSERT INTO auth_challenges
                    (id, user_id, kind, payload_json, expires_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [
                    challenge.id,
                    challenge.userId ?? null,
                    challenge.kind,
                    challenge.payload === undefined || challenge.payload === null
                        ? null
                        : JSON.stringify(challenge.payload),
                    challenge.expiresAt,
                    challenge.createdAt || new Date()
                ]
            );
            return mapAuthChallenge({
                id: challenge.id,
                user_id: challenge.userId ?? null,
                kind: challenge.kind,
                payload_json: challenge.payload === undefined ? null : JSON.stringify(challenge.payload),
                expires_at: challenge.expiresAt,
                created_at: challenge.createdAt || new Date()
            });
        },

        async consumeChallenge(id, kind, now) {
            const connection = await pool.getConnection();
            try {
                await connection.beginTransaction();
                const [rows] = await connection.execute(
                    `SELECT * FROM auth_challenges
                     WHERE id = ? AND kind = ? AND expires_at > ?
                     LIMIT 1 FOR UPDATE`,
                    [id, kind, now || new Date()]
                );
                if (!rows.length) {
                    await connection.rollback();
                    return null;
                }
                await connection.execute(
                    "DELETE FROM auth_challenges WHERE id = ?",
                    [id]
                );
                await connection.commit();
                return mapAuthChallenge(rows[0]);
            } catch (error) {
                await connection.rollback().catch(() => {});
                throw error;
            } finally {
                connection.release();
            }
        },

        async deleteExpiredChallenges(now) {
            const [result] = await pool.execute(
                "DELETE FROM auth_challenges WHERE expires_at <= ?",
                [now || new Date()]
            );
            return result && result.affectedRows ? result.affectedRows : 0;
        },

        async createPublishedAsset(asset) {
            const [result] = await pool.execute(
                `INSERT INTO published_assets
                    (public_id, user_id, roblox_user_id, roblox_username, title,
                     description, tags_json, preset_json, source_type, review_status,
                     category, license, source_format, storage_key, thumb_key,
                     file_sha256, file_size_bytes, validation_json, reviewed_by_user_id,
                     reviewed_at, review_note, thumbnail_url, visibility,
                     moderation_status, moderation_reason, like_count, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    asset.publicId,
                    asset.userId,
                    asset.robloxUserId ?? null,
                    asset.robloxUsername || "",
                    asset.title,
                    asset.description || "",
                    asset.tags === undefined || asset.tags === null
                        ? null
                        : JSON.stringify(asset.tags),
                    asset.preset === undefined || asset.preset === null
                        ? null
                        : JSON.stringify(asset.preset),
                    asset.sourceType || "roblox_preset",
                    asset.reviewStatus || "approved",
                    asset.category || "avatar",
                    asset.license || "personal_use",
                    asset.sourceFormat || "roblox",
                    asset.storageKey ?? null,
                    asset.thumbKey ?? null,
                    asset.fileSha256 ?? null,
                    Number(asset.fileSizeBytes) || 0,
                    asset.validation === undefined || asset.validation === null
                        ? null
                        : JSON.stringify(asset.validation),
                    asset.reviewedByUserId ?? null,
                    asset.reviewedAt ?? null,
                    asset.reviewNote ?? null,
                    asset.thumbnailUrl ?? null,
                    asset.visibility || "public",
                    asset.moderationStatus || "active",
                    asset.moderationReason ?? null,
                    Number(asset.likeCount) || 0,
                    asset.createdAt || new Date(),
                    asset.updatedAt || asset.createdAt || new Date()
                ]
            );
            return repository.findPublishedAssetById(result.insertId);
        },

        async findPublishedAssetById(id) {
            const [rows] = await pool.execute(
                `SELECT a.*, u.public_id AS author_public_id,
                        u.username AS author_username,
                        u.display_name AS author_display_name,
                        u.avatar_key AS author_avatar_key,
                        0 AS liked_by_me
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 WHERE a.id = ?
                 LIMIT 1`,
                [id]
            );
            return mapPublishedAsset(rows[0]);
        },

        async findPublishedAssetByPublicId(publicId, viewerUserId = null) {
            const [rows] = await pool.execute(
                `SELECT a.*, u.public_id AS author_public_id,
                        u.username AS author_username,
                        u.display_name AS author_display_name,
                        u.avatar_key AS author_avatar_key,
                        (SELECT COUNT(*) FROM published_asset_likes l
                          WHERE l.asset_id = a.id AND l.user_id = ?) AS liked_by_me
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 WHERE a.public_id = ?
                 LIMIT 1`,
                [viewerUserId ?? null, publicId]
            );
            return mapPublishedAsset(rows[0]);
        },

        async findPublicPublishedAssetByPublicId(publicId, viewerUserId = null) {
            const [rows] = await pool.execute(
                `SELECT a.*, u.public_id AS author_public_id,
                        u.username AS author_username,
                        u.display_name AS author_display_name,
                        u.avatar_key AS author_avatar_key,
                        (SELECT COUNT(*) FROM published_asset_likes l
                          WHERE l.asset_id = a.id AND l.user_id = ?) AS liked_by_me
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 WHERE a.public_id = ?
                   AND a.visibility = 'public'
                   AND a.moderation_status = 'active'
                   AND a.review_status = 'approved'
                   AND u.status = 'active'
                 LIMIT 1`,
                [viewerUserId ?? null, publicId]
            );
            return mapPublishedAsset(rows[0]);
        },

        async findPublishedAssetByPublicIdForUser(publicId, userId) {
            const [rows] = await pool.execute(
                `SELECT a.*, u.public_id AS author_public_id,
                        u.username AS author_username,
                        u.display_name AS author_display_name,
                        u.avatar_key AS author_avatar_key,
                        (SELECT COUNT(*) FROM published_asset_likes l
                          WHERE l.asset_id = a.id AND l.user_id = ?) AS liked_by_me
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 WHERE a.public_id = ? AND a.user_id = ?
                 LIMIT 1`,
                [userId, publicId, userId]
            );
            return mapPublishedAsset(rows[0]);
        },

        async listPublishedAssets({
            q = "",
            tag = "",
            rig = "",
            sort = "newest",
            limit = 12,
            offset = 0,
            viewerUserId = null
        } = {}) {
            const where = [
                "a.visibility = 'public'",
                "a.moderation_status = 'active'",
                "a.review_status = 'approved'",
                "u.status = 'active'"
            ];
            const params = [];
            if (q) {
                const like = `%${String(q).replace(/[\\%_]/g, "\\$&")}%`;
                where.push(
                    "(a.title LIKE ? OR a.description LIKE ? OR a.roblox_username LIKE ? OR u.username LIKE ? OR a.public_id LIKE ? OR a.tags_json LIKE ?)"
                );
                params.push(like, like, like, like, like, like);
            }
            if (tag) {
                where.push("JSON_CONTAINS(a.tags_json, JSON_QUOTE(?))");
                params.push(tag);
            }
            if (rig) {
                where.push("JSON_UNQUOTE(JSON_EXTRACT(a.preset_json, '$.rigVersion')) = ?");
                params.push(rig);
            }
            const whereSql = `WHERE ${where.join(" AND ")}`;
            const [[countRow]] = await pool.execute(
                `SELECT COUNT(*) AS n
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 ${whereSql}`,
                params
            );
            const orderSql = sort === "popular"
                ? "a.like_count DESC, a.created_at DESC, a.id DESC"
                : "a.created_at DESC, a.id DESC";
            const [rows] = await pool.execute(
                `SELECT a.*, u.public_id AS author_public_id,
                        u.username AS author_username,
                        u.display_name AS author_display_name,
                        u.avatar_key AS author_avatar_key,
                        (SELECT COUNT(*) FROM published_asset_likes l
                          WHERE l.asset_id = a.id AND l.user_id = ?) AS liked_by_me
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 ${whereSql}
                 ORDER BY ${orderSql}
                 LIMIT ? OFFSET ?`,
                [viewerUserId ?? null, ...params, limit, offset]
            );
            return {
                assets: rows.map(mapPublishedAsset),
                total: Number(countRow && countRow.n) || 0
            };
        },

        async listPublishedAssetsByUsername(username, viewerUserId = null) {
            const [rows] = await pool.execute(
                `SELECT a.*, u.public_id AS author_public_id,
                        u.username AS author_username,
                        u.display_name AS author_display_name,
                        u.avatar_key AS author_avatar_key,
                        (SELECT COUNT(*) FROM published_asset_likes l
                          WHERE l.asset_id = a.id AND l.user_id = ?) AS liked_by_me
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 WHERE u.username = ?
                   AND u.status = 'active'
                   AND a.visibility = 'public'
                   AND a.moderation_status = 'active'
                   AND a.review_status = 'approved'
                 ORDER BY a.created_at DESC, a.id DESC`,
                [viewerUserId ?? null, username]
            );
            return rows.map(mapPublishedAsset);
        },

        async listPublishedAssetsByUserId(userId) {
            const [rows] = await pool.execute(
                `SELECT a.*, u.public_id AS author_public_id,
                        u.username AS author_username,
                        u.display_name AS author_display_name,
                        u.avatar_key AS author_avatar_key,
                        (SELECT COUNT(*) FROM published_asset_likes l
                          WHERE l.asset_id = a.id AND l.user_id = ?) AS liked_by_me
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 WHERE a.user_id = ?
                 ORDER BY a.created_at DESC, a.id DESC`,
                [userId, userId]
            );
            return rows.map(mapPublishedAsset);
        },

        async countPublishedAssetsByUserId(userId) {
            const [[row]] = await pool.execute(
                "SELECT COUNT(*) AS n FROM published_assets WHERE user_id = ?",
                [userId]
            );
            return Number(row && row.n) || 0;
        },

        async updatePublishedAsset(publicId, userId, changes, when) {
            const sets = [];
            const params = [];
            if (Object.prototype.hasOwnProperty.call(changes, "title")) {
                sets.push("title = ?");
                params.push(changes.title);
            }
            if (Object.prototype.hasOwnProperty.call(changes, "description")) {
                sets.push("description = ?");
                params.push(changes.description);
            }
            if (Object.prototype.hasOwnProperty.call(changes, "tags")) {
                sets.push("tags_json = ?");
                params.push(changes.tags === null ? null : JSON.stringify(changes.tags));
            }
            if (Object.prototype.hasOwnProperty.call(changes, "preset")) {
                sets.push("preset_json = ?");
                params.push(changes.preset === null ? null : JSON.stringify(changes.preset));
            }
            if (Object.prototype.hasOwnProperty.call(changes, "thumbnailUrl")) {
                sets.push("thumbnail_url = ?");
                params.push(changes.thumbnailUrl ?? null);
            }
            if (Object.prototype.hasOwnProperty.call(changes, "visibility")) {
                sets.push("visibility = ?");
                params.push(changes.visibility);
            }
            if (Object.prototype.hasOwnProperty.call(changes, "category")) {
                sets.push("category = ?");
                params.push(changes.category);
            }
            if (Object.prototype.hasOwnProperty.call(changes, "license")) {
                sets.push("license = ?");
                params.push(changes.license);
            }
            sets.push("updated_at = ?");
            params.push(when || new Date());
            const [result] = await pool.execute(
                `UPDATE published_assets SET ${sets.join(", ")}
                 WHERE public_id = ? AND user_id = ?`,
                [...params, publicId, userId]
            );
            if (!result || !result.affectedRows) {
                return null;
            }
            return repository.findPublishedAssetByPublicIdForUser(publicId, userId);
        },

        async deletePublishedAssetForUser(publicId, userId) {
            const [result] = await pool.execute(
                "DELETE FROM published_assets WHERE public_id = ? AND user_id = ?",
                [publicId, userId]
            );
            return Boolean(result && result.affectedRows > 0);
        },

        async togglePublishedAssetLike(assetId, userId, when) {
            const connection = await pool.getConnection();
            try {
                await connection.beginTransaction();
                const [assetRows] = await connection.execute(
                    "SELECT id FROM published_assets WHERE id = ? FOR UPDATE",
                    [assetId]
                );
                if (!assetRows.length) {
                    await connection.rollback();
                    return null;
                }
                const [insertResult] = await connection.execute(
                    `INSERT IGNORE INTO published_asset_likes (asset_id, user_id, created_at)
                     VALUES (?, ?, ?)`,
                    [assetId, userId, when || new Date()]
                );
                let liked;
                if (insertResult && insertResult.affectedRows > 0) {
                    liked = true;
                } else {
                    await connection.execute(
                        "DELETE FROM published_asset_likes WHERE asset_id = ? AND user_id = ?",
                        [assetId, userId]
                    );
                    liked = false;
                }
                const [[countRow]] = await connection.execute(
                    "SELECT COUNT(*) AS n FROM published_asset_likes WHERE asset_id = ?",
                    [assetId]
                );
                const likeCount = Number(countRow && countRow.n) || 0;
                await connection.execute(
                    "UPDATE published_assets SET like_count = ? WHERE id = ?",
                    [likeCount, assetId]
                );
                await connection.commit();
                return { liked, likeCount };
            } catch (error) {
                await connection.rollback().catch(() => {});
                throw error;
            } finally {
                connection.release();
            }
        },

        async listAdminAssets({ q = "", status = "", userId = null, limit = 20, offset = 0 } = {}) {
            const where = [];
            const params = [];
            if (userId !== null && userId !== undefined) {
                where.push("a.user_id = ?");
                params.push(userId);
            }
            if (q) {
                const like = `%${String(q).replace(/[\\%_]/g, "\\$&")}%`;
                where.push(
                    "(a.title LIKE ? OR a.description LIKE ? OR a.roblox_username LIKE ? OR u.username LIKE ? OR a.public_id LIKE ? OR a.tags_json LIKE ?)"
                );
                params.push(like, like, like, like, like, like);
            }
            if (status) {
                where.push("a.moderation_status = ?");
                params.push(status);
            }
            const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
            const [[countRow]] = await pool.execute(
                `SELECT COUNT(*) AS n
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 ${whereSql}`,
                params
            );
            const [rows] = await pool.execute(
                `SELECT a.*, u.public_id AS author_public_id,
                        u.username AS author_username,
                        u.display_name AS author_display_name,
                        u.avatar_key AS author_avatar_key,
                        0 AS liked_by_me
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 ${whereSql}
                 ORDER BY a.created_at DESC, a.id DESC
                 LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );
            return {
                assets: rows.map(mapPublishedAsset),
                total: Number(countRow && countRow.n) || 0
            };
        },

        async moderatePublishedAsset(publicId, changes, when) {
            const [result] = await pool.execute(
                `UPDATE published_assets
                 SET moderation_status = ?, moderation_reason = ?, updated_at = ?
                 WHERE public_id = ?`,
                [
                    changes.moderationStatus,
                    changes.moderationReason ?? null,
                    when || new Date(),
                    publicId
                ]
            );
            if (!result || !result.affectedRows) {
                return null;
            }
            return repository.findPublishedAssetByPublicId(publicId, null);
        },

        async updatePublishedAssetAdmin(publicId, changes, when) {
            const sets = [];
            const params = [];
            if (Object.prototype.hasOwnProperty.call(changes, "title")) {
                sets.push("title = ?");
                params.push(changes.title);
            }
            if (Object.prototype.hasOwnProperty.call(changes, "description")) {
                sets.push("description = ?");
                params.push(changes.description);
            }
            if (Object.prototype.hasOwnProperty.call(changes, "tags")) {
                sets.push("tags_json = ?");
                params.push(changes.tags === null ? null : JSON.stringify(changes.tags));
            }
            if (Object.prototype.hasOwnProperty.call(changes, "category")) {
                sets.push("category = ?");
                params.push(changes.category);
            }
            if (Object.prototype.hasOwnProperty.call(changes, "license")) {
                sets.push("license = ?");
                params.push(changes.license);
            }
            if (Object.prototype.hasOwnProperty.call(changes, "visibility")) {
                sets.push("visibility = ?");
                params.push(changes.visibility);
            }
            if (Object.prototype.hasOwnProperty.call(changes, "moderationStatus")) {
                sets.push("moderation_status = ?");
                params.push(changes.moderationStatus);
            }
            if (Object.prototype.hasOwnProperty.call(changes, "moderationReason")) {
                sets.push("moderation_reason = ?");
                params.push(changes.moderationReason ?? null);
            }
            sets.push("updated_at = ?");
            params.push(when || new Date());
            const [result] = await pool.execute(
                `UPDATE published_assets SET ${sets.join(", ")}
                 WHERE public_id = ?`,
                [...params, publicId]
            );
            if (!result || !result.affectedRows) {
                return null;
            }
            return repository.findPublishedAssetByPublicId(publicId, null);
        },

        async transferPublishedAsset(publicId, targetUserId, when) {
            const [result] = await pool.execute(
                `UPDATE published_assets
                 SET user_id = ?, updated_at = ?
                 WHERE public_id = ?`,
                [targetUserId, when || new Date(), publicId]
            );
            if (!result || !result.affectedRows) {
                return null;
            }
            return repository.findPublishedAssetByPublicId(publicId, null);
        },

        async deletePublishedAssetByPublicId(publicId) {
            const [result] = await pool.execute(
                "DELETE FROM published_assets WHERE public_id = ?",
                [publicId]
            );
            return Boolean(result && result.affectedRows > 0);
        },

        async findPublishedAssetByFileSha256(fileSha256, excludePublicId = null) {
            if (!fileSha256) {
                return null;
            }
            const params = [fileSha256];
            let extra = "";
            if (excludePublicId) {
                extra = " AND a.public_id <> ?";
                params.push(excludePublicId);
            }
            const [rows] = await pool.execute(
                `SELECT a.*, u.public_id AS author_public_id,
                        u.username AS author_username,
                        u.display_name AS author_display_name,
                        u.avatar_key AS author_avatar_key,
                        0 AS liked_by_me
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 WHERE a.file_sha256 = ?${extra}
                 LIMIT 1`,
                params
            );
            return mapPublishedAsset(rows[0]);
        },

        async countPendingReview() {
            const [[row]] = await pool.execute(
                "SELECT COUNT(*) AS n FROM published_assets WHERE review_status = 'pending_review'"
            );
            return Number(row && row.n) || 0;
        },

        async listReviewQueue({ status = "pending_review", q = "", limit = 20, offset = 0 } = {}) {
            const where = [];
            const params = [];
            if (status === "pending_review") {
                where.push("a.review_status = 'pending_review'");
            } else if (status === "approved") {
                where.push("a.review_status = 'approved' AND a.moderation_status = 'active'");
            } else if (status === "rejected") {
                where.push("a.review_status = 'rejected'");
            } else if (status === "hidden") {
                where.push("a.moderation_status = 'hidden'");
            } else if (status === "all") {
                // no filter
            } else if (status) {
                where.push("a.review_status = ?");
                params.push(status);
            }
            if (q) {
                const like = `%${String(q).replace(/[\\%_]/g, "\\$&")}%`;
                where.push(
                    "(a.title LIKE ? OR a.description LIKE ? OR a.roblox_username LIKE ? OR u.username LIKE ? OR a.public_id LIKE ? OR a.tags_json LIKE ?)"
                );
                params.push(like, like, like, like, like, like);
            }
            const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
            const [[countRow]] = await pool.execute(
                `SELECT COUNT(*) AS n
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 ${whereSql}`,
                params
            );
            const [rows] = await pool.execute(
                `SELECT a.*, u.public_id AS author_public_id,
                        u.username AS author_username,
                        u.display_name AS author_display_name,
                        u.avatar_key AS author_avatar_key,
                        u.email AS author_email,
                        0 AS liked_by_me
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 ${whereSql}
                 ORDER BY a.created_at DESC, a.id DESC
                 LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );
            const [[pendingRow]] = await pool.execute(
                "SELECT COUNT(*) AS n FROM published_assets WHERE review_status = 'pending_review'"
            );
            return {
                assets: rows.map(mapPublishedAsset),
                total: Number(countRow && countRow.n) || 0,
                pendingCount: Number(pendingRow && pendingRow.n) || 0
            };
        },

        async approvePublishedAsset(publicId, { reviewedByUserId, reviewedAt, reviewNote = null } = {}, when) {
            const stamp = reviewedAt || when || new Date();
            const [result] = await pool.execute(
                `UPDATE published_assets
                 SET review_status = 'approved',
                     moderation_status = 'active',
                     moderation_reason = NULL,
                     reviewed_by_user_id = ?,
                     reviewed_at = ?,
                     review_note = ?,
                     updated_at = ?
                 WHERE public_id = ?
                   AND source_type = 'uploaded_model'
                   AND review_status = 'pending_review'`,
                [reviewedByUserId ?? null, stamp, reviewNote ?? null, stamp, publicId]
            );
            if (!result || !result.affectedRows) {
                return null;
            }
            return repository.findPublishedAssetByPublicId(publicId, null);
        },

        async rejectPublishedAsset(publicId, { reviewedByUserId, reviewedAt, reviewNote = null } = {}, when) {
            const stamp = reviewedAt || when || new Date();
            const [result] = await pool.execute(
                `UPDATE published_assets
                 SET review_status = 'rejected',
                     reviewed_by_user_id = ?,
                     reviewed_at = ?,
                     review_note = ?,
                     updated_at = ?
                 WHERE public_id = ?
                   AND source_type = 'uploaded_model'
                   AND review_status = 'pending_review'`,
                [reviewedByUserId ?? null, stamp, reviewNote ?? null, stamp, publicId]
            );
            if (!result || !result.affectedRows) {
                return null;
            }
            return repository.findPublishedAssetByPublicId(publicId, null);
        },

        async clearPublishedAssetStorage(publicId, when) {
            await pool.execute(
                `UPDATE published_assets
                 SET storage_key = NULL, thumb_key = NULL, updated_at = ?
                 WHERE public_id = ?`,
                [when || new Date(), publicId]
            );
        },

        async listRejectedAssetsOlderThan(cutoff) {
            const [rows] = await pool.execute(
                `SELECT a.*, u.public_id AS author_public_id,
                        u.username AS author_username,
                        u.display_name AS author_display_name,
                        u.avatar_key AS author_avatar_key,
                        0 AS liked_by_me
                 FROM published_assets a
                 JOIN users u ON u.id = a.user_id
                 WHERE a.review_status = 'rejected'
                   AND COALESCE(a.reviewed_at, a.updated_at) <= ?
                 ORDER BY a.updated_at ASC`,
                [cutoff]
            );
            return rows.map(mapPublishedAsset);
        },

        async ping() {
            const started = Date.now();
            await pool.query("SELECT 1");
            return { ok: true, latencyMs: Date.now() - started };
        }
    };

    return repository;
}

module.exports = {
    createMysqlRepository,
    parseJsonColumn,
    mapUser,
    mapSession,
    mapAuditLog,
    mapApiKey,
    mapAdminUser,
    mapAdminAuditLog,
    mapPasskey,
    mapOauthAccount,
    mapAuthChallenge,
    mapPublishedAsset,
    DEFAULT_API_KEY_SCOPES
};
