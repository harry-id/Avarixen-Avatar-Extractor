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
                     password_hash, role, status, roblox_user_id, bio, prefs_json,
                     created_at, updated_at, last_login_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        }
    };

    return repository;
}

module.exports = {
    createMysqlRepository,
    parseJsonColumn,
    mapUser,
    mapSession,
    mapAuditLog
};
