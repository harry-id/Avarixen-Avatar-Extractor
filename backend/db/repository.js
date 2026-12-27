"use strict";

// MySQL repository for accounts, sessions, and audit logs. All DB access for
// auth lives behind this interface so auth routes can be unit tested with an
// in-memory stub and no live MySQL server.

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
        prefsJson: row.prefs_json,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        lastLoginAt: row.last_login_at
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
        }
    };

    return repository;
}

module.exports = { createMysqlRepository, mapUser, mapSession };
