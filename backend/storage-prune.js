"use strict";

// Optional CLI: prune expired rejected upload folders and stale conversion
// cache. Safe to run from cron (`npm run storage:prune`); never touches
// approved assets.

const { loadEnvFile } = require("./env");
loadEnvFile();

const { resolveDbConfig, resolveStorageConfig } = require("./config");
const { createPool } = require("./db/pool");
const { createMysqlRepository } = require("./db/repository");
const { createStorage } = require("./storage");
const { createMediaService } = require("./media");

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
        const rejected = await service.pruneRejectedUploads();
        const downloads = await storage.pruneDownloads(6 * 60 * 60 * 1000);
        const converterJobs = await storage.pruneConverterJobs(15 * 60 * 1000);
        console.log(
            `[storage:prune] pruned ${rejected.pruned} rejected upload(s), ${downloads} cached download(s), and ${converterJobs} converter job(s)`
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

module.exports = { main };
