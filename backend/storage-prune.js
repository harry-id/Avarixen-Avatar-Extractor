"use strict";

// Optional CLI + reusable maintenance helper: prune expired rejected upload
// folders, stale conversion/download cache, old revoked API keys, expired
// sessions, and expired auth challenges. Safe to run from cron
// (`npm run storage:prune`); never touches approved assets or audit_logs.

const { loadEnvFile } = require("./env");
loadEnvFile();

const { resolveDbConfig, resolveStorageConfig } = require("./config");
const { createPool } = require("./db/pool");
const { createMysqlRepository } = require("./db/repository");
const { createStorage } = require("./storage");
const { createMediaService } = require("./media");

const REVOKED_API_KEY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CONVERSION_CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

async function runStoragePrune(options = {}) {
    const repository = options.repository || null;
    const mediaService = options.mediaService || null;
    const storage = options.storage || null;
    const nowDate = options.now instanceof Date
        ? options.now
        : (options.now ? new Date(options.now) : new Date());
    const downloadsMaxAgeMs = Number(options.downloadsMaxAgeMs) > 0
        ? Number(options.downloadsMaxAgeMs)
        : CONVERSION_CACHE_MAX_AGE_MS;

    let rejectedUploadsDeleted = 0;
    if (mediaService && typeof mediaService.pruneRejectedUploads === "function") {
        const result = await mediaService.pruneRejectedUploads(nowDate);
        rejectedUploadsDeleted = Number(result && (result.pruned ?? result.rejectedUploadsDeleted)) || 0;
    } else if (storage && repository && typeof storage.pruneRejectedUploads === "function") {
        const result = await storage.pruneRejectedUploads({
            repository,
            ttlDays: Number(options.rejectedUploadTtlDays) || 7,
            now: nowDate
        });
        rejectedUploadsDeleted = Number(result && result.pruned) || 0;
    }

    let revokedApiKeysPurged = 0;
    if (repository && typeof repository.purgeRevokedApiKeys === "function") {
        const cutoff = new Date(nowDate.getTime() - REVOKED_API_KEY_RETENTION_MS);
        revokedApiKeysPurged = Number(await repository.purgeRevokedApiKeys(cutoff)) || 0;
    }

    let expiredSessionsPurged = 0;
    if (repository && typeof repository.purgeExpiredSessions === "function") {
        expiredSessionsPurged = Number(await repository.purgeExpiredSessions(nowDate)) || 0;
    }

    let expiredChallengesPurged = 0;
    if (repository && typeof repository.deleteExpiredChallenges === "function") {
        expiredChallengesPurged = Number(await repository.deleteExpiredChallenges(nowDate)) || 0;
    }

    // Stale conversion/download cache is pruned as a side effect; the
    // structured return shape stays focused on database/upload cleanup counts.
    if (storage && typeof storage.pruneDownloads === "function") {
        await storage.pruneDownloads(downloadsMaxAgeMs);
    }

    return {
        rejectedUploadsDeleted,
        revokedApiKeysPurged,
        expiredSessionsPurged,
        expiredChallengesPurged
    };
}

async function main() {
    const dbConfig = resolveDbConfig(process.env);
    if (!dbConfig.configured) {
        console.error(
            "[storage:prune] database not configured: set DB_HOST, DB_NAME, and DB_USER"
        );
        process.exitCode = 1;
        return;
    }
    const storageConfig = resolveStorageConfig(process.env);
    const storage = createStorage(storageConfig);
    await storage.ensureDirs();
    const pool = createPool(dbConfig);
    try {
        const repository = createMysqlRepository(pool);
        const service = createMediaService({
            repository,
            config: { available: true },
            storageConfig,
            storage,
            log: (...args) => console.error(...args)
        });
        const counts = await runStoragePrune({ repository, mediaService: service, storage });
        console.log(
            "[storage:prune] " +
            `rejectedUploadsDeleted=${counts.rejectedUploadsDeleted} ` +
            `revokedApiKeysPurged=${counts.revokedApiKeysPurged} ` +
            `expiredSessionsPurged=${counts.expiredSessionsPurged} ` +
            `expiredChallengesPurged=${counts.expiredChallengesPurged}`
        );
    } finally {
        await pool.end();
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(`[storage:prune] failed: ${error && error.message ? error.message : error}`);
        process.exitCode = 1;
    });
}

module.exports = {
    REVOKED_API_KEY_RETENTION_MS,
    CONVERSION_CACHE_MAX_AGE_MS,
    runStoragePrune,
    main
};
