"use strict";

// Promote an existing user to role='admin' and write an audit_logs entry.
// CLI usage: cd backend && npm run admin:promote -- <username>
// No hardcoded admin accounts or default passwords.

const { loadEnvFile } = require("../env");
const { resolveDbConfig } = require("../config");
const { createPool } = require("./pool");
const { createMysqlRepository } = require("./repository");

async function promoteAdmin(repository, username, options = {}) {
    const normalized = String(username || "").trim().toLowerCase();
    if (!normalized) {
        const error = new Error("Username is required");
        error.code = "USERNAME_REQUIRED";
        throw error;
    }

    const user = await repository.findUserByUsername(normalized);
    if (!user) {
        const error = new Error(`User not found: ${normalized}`);
        error.code = "USER_NOT_FOUND";
        throw error;
    }

    const now = typeof options.now === "function" ? options.now() : new Date();
    const updated = await repository.updateUserAdmin(
        user.id,
        { role: "admin", status: user.status || "active" },
        now
    );

    await repository.createAuditLog({
        actorUserId: user.id,
        targetType: "user",
        targetId: user.publicId,
        action: "admin_promoted",
        metadata: { username: user.username, source: "cli" },
        createdAt: now
    });

    return updated || { ...user, role: "admin" };
}

async function main() {
    loadEnvFile();

    const username = process.argv[2] || process.argv.find((arg) => arg.startsWith("--username="))?.slice("--username=".length);
    if (!username) {
        console.error("Usage: npm run admin:promote -- <username>");
        process.exitCode = 1;
        return;
    }

    const dbConfig = resolveDbConfig(process.env);
    if (!dbConfig.configured) {
        console.error(
            "[admin:promote] database not configured: set DB_HOST, DB_NAME, and DB_USER"
        );
        process.exitCode = 1;
        return;
    }

    const pool = createPool(dbConfig);
    try {
        const repository = createMysqlRepository(pool);
        const user = await promoteAdmin(repository, username);
        console.log(`[admin:promote] promoted ${user.username} to admin`);
    } catch (error) {
        console.error(`[admin:promote] failed: ${error && error.message ? error.message : error}`);
        process.exitCode = 1;
    } finally {
        await pool.end().catch(() => {});
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(`[admin:promote] failed: ${error && error.message ? error.message : error}`);
        process.exitCode = 1;
    });
}

module.exports = { promoteAdmin };
