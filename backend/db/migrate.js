"use strict";

// Idempotent plain-SQL migration runner.
//
// Tracks applied migration filenames in `schema_migrations`, so re-running is
// safe. Migrations are executed statement-by-statement (mysql2 pools are
// created without multipleStatements for safety). CLI usage:
//
//   cd backend && npm run migrate
//
// Requires DB_HOST, DB_NAME, and DB_USER (loaded from backend/.env or the
// process environment; see env.js).

const fs = require("fs");
const path = require("path");

// Resolve migrations relative to this file (never process.cwd()) so the runner
// works from any launch directory and in a flattened deploy/backend layout:
// - backend/db/migrate.js -> backend/migrations/
// - <root>/migrate.js (flattened) -> <root>/migrations/
function resolveMigrationsDir(baseDir = __dirname) {
    const candidates = [
        path.join(baseDir, "..", "migrations"),
        path.join(baseDir, "migrations")
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return candidates[0];
}

const MIGRATIONS_DIR = resolveMigrationsDir();

function listMigrationFiles(dir = MIGRATIONS_DIR) {
    if (!fs.existsSync(dir)) {
        return [];
    }

    return fs
        .readdirSync(dir)
        .filter((name) => /^\d+_.+\.sql$/i.test(name))
        .sort();
}

/**
 * Split a SQL file into individual statements. Strips `--` line comments and
 * ignores empty statements. The migration files intentionally avoid semicolons
 * inside string literals, so a line-oriented splitter is sufficient and keeps
 * the runner dependency-free.
 */
function splitSqlStatements(sql) {
    const statements = [];
    let buffer = "";

    for (const rawLine of String(sql || "").split(/\r?\n/)) {
        const line = rawLine.replace(/--.*$/, "").trim();
        if (!line) {
            continue;
        }
        buffer += (buffer ? " " : "") + line;
        if (/;\s*$/.test(line)) {
            const statement = buffer.replace(/;\s*$/, "").trim();
            if (statement) {
                statements.push(statement);
            }
            buffer = "";
        }
    }

    const tail = buffer.trim();
    if (tail) {
        statements.push(tail);
    }

    return statements;
}

const SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
    name VARCHAR(255) NOT NULL,
    applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`.trim();

async function runMigrations(pool, options = {}) {
    const dir = options.dir || MIGRATIONS_DIR;
    const log = options.log || (() => {});

    await pool.query(SCHEMA_MIGRATIONS_SQL);

    const [rows] = await pool.query("SELECT name FROM schema_migrations");
    const applied = new Set((rows || []).map((row) => row.name));
    const files = listMigrationFiles(dir);
    const newlyApplied = [];

    for (const file of files) {
        if (applied.has(file)) {
            continue;
        }

        const sql = fs.readFileSync(path.join(dir, file), "utf8");
        for (const statement of splitSqlStatements(sql)) {
            await pool.query(statement);
        }

        await pool.query(
            "INSERT INTO schema_migrations (name) VALUES (?)",
            [file]
        );
        newlyApplied.push(file);
        log(`[migrate] applied ${file}`);
    }

    return {
        applied: [...applied, ...newlyApplied],
        newlyApplied
    };
}

async function main() {
    const { loadEnvFile } = require("../env");
    loadEnvFile();

    const { resolveDbConfig } = require("../config");
    const { createPool } = require("./pool");
    const dbConfig = resolveDbConfig(process.env);

    if (!dbConfig.configured) {
        console.error(
            "[migrate] database not configured: set DB_HOST, DB_NAME, and DB_USER " +
            "(optionally DB_PORT, DB_PASSWORD, DB_SSL) in backend/.env or the environment"
        );
        process.exitCode = 1;
        return;
    }

    const pool = createPool(dbConfig);
    try {
        const result = await runMigrations(pool, {
            log: (message) => console.log(message)
        });
        if (!result.newlyApplied.length) {
            console.log("[migrate] database is up to date");
        }
    } finally {
        await pool.end();
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(`[migrate] failed: ${error && error.message ? error.message : error}`);
        process.exitCode = 1;
    });
}

module.exports = {
    MIGRATIONS_DIR,
    resolveMigrationsDir,
    SCHEMA_MIGRATIONS_SQL,
    listMigrationFiles,
    splitSqlStatements,
    runMigrations
};
