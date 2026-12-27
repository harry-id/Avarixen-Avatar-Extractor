"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
    MIGRATIONS_DIR,
    listMigrationFiles,
    splitSqlStatements,
    runMigrations
} = require("../db/migrate");
const { resolveDbConfig, resolveAuthConfig } = require("../config");

test("001_init_accounts.sql defines users, sessions, and audit_logs", () => {
    const files = listMigrationFiles();
    assert.ok(files.includes("001_init_accounts.sql"));

    const sql = fs.readFileSync(
        path.join(MIGRATIONS_DIR, "001_init_accounts.sql"),
        "utf8"
    );
    for (const table of ["users", "sessions", "audit_logs"]) {
        assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
    }
    assert.match(sql, /utf8mb4_unicode_ci/);
    assert.match(sql, /ON DELETE CASCADE/);
    assert.match(sql, /ON DELETE SET NULL/);
    assert.match(sql, /public_id VARCHAR\(24\) NOT NULL/);
    assert.match(sql, /password_hash VARCHAR\(255\) NULL/);
    assert.match(sql, /role ENUM\('user', 'admin'\)/);
    assert.match(sql, /status ENUM\('active', 'suspended'\)/);
    assert.doesNotMatch(sql, /user_passkeys|user_api_keys|oauth_accounts/);
});

test("splitSqlStatements strips comments and splits on statement terminators", () => {
    const statements = splitSqlStatements(`
        -- comment line
        CREATE TABLE a (id INT);
        CREATE TABLE b (
            id INT -- inline comment
        );
    `);
    assert.equal(statements.length, 2);
    assert.match(statements[0], /^CREATE TABLE a/);
    assert.match(statements[1], /^CREATE TABLE b/);
});

test("runMigrations applies each file once and records it in schema_migrations", async () => {
    const executed = [];
    const appliedRows = [];
    const fakePool = {
        async query(sql, params) {
            executed.push({ sql, params });
            if (/^SELECT name FROM schema_migrations/i.test(sql)) {
                return [appliedRows.map((name) => ({ name }))];
            }
            if (/^INSERT INTO schema_migrations/i.test(sql)) {
                appliedRows.push(params[0]);
                return [{ affectedRows: 1 }];
            }
            return [{ affectedRows: 0 }];
        }
    };

    const first = await runMigrations(fakePool);
    assert.deepEqual(first.newlyApplied, ["001_init_accounts.sql"]);
    assert.equal(appliedRows.length, 1);
    assert.equal(appliedRows[0], "001_init_accounts.sql");

    const countAfterFirst = executed.length;
    const second = await runMigrations(fakePool);
    assert.deepEqual(second.newlyApplied, []);
    assert.equal(executed.length, countAfterFirst + 2, "only schema check + select on rerun");
});

test("resolveDbConfig requires host/name/user and applies defaults", () => {
    const unconfigured = resolveDbConfig({});
    assert.equal(unconfigured.configured, false);
    assert.equal(unconfigured.port, 3306);
    assert.equal(unconfigured.ssl, false);
    assert.equal(unconfigured.poolSize, 5);

    const configured = resolveDbConfig({
        DB_HOST: "db.internal",
        DB_PORT: "3307",
        DB_NAME: "avarixen",
        DB_USER: "aae",
        DB_PASSWORD: "secret",
        DB_SSL: "true",
        DB_POOL_SIZE: "9"
    });
    assert.equal(configured.configured, true);
    assert.equal(configured.port, 3307);
    assert.equal(configured.ssl, true);
    assert.equal(configured.poolSize, 9);
});

test("resolveAuthConfig defaults AUTH_ENABLED from DB configuration and cookie security from production", () => {
    const stateless = resolveAuthConfig({}, { production: true });
    assert.equal(stateless.enabled, false);
    assert.equal(stateless.available, false);
    assert.equal(stateless.cookieSecure, true);
    assert.equal(stateless.sessionTtlDays, 30);
    assert.equal(stateless.sessionCookieName, "aae_session");
    assert.equal(stateless.rateLimitMax, 10);
    assert.equal(stateless.rateLimitWindowMs, 900000);
    assert.equal(stateless.webauthnRpId, "rblx.harrycore.web.id");
    assert.equal(stateless.webauthnOrigin, "https://rblx.harrycore.web.id");

    const dev = resolveAuthConfig({
        DB_HOST: "127.0.0.1",
        DB_NAME: "avarixen",
        DB_USER: "aae"
    }, { production: false });
    assert.equal(dev.enabled, true);
    assert.equal(dev.available, true);
    assert.equal(dev.cookieSecure, false);
});
