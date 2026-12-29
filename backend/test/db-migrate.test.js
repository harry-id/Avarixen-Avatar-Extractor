"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
    MIGRATIONS_DIR,
    resolveMigrationsDir,
    listMigrationFiles,
    splitSqlStatements,
    runMigrations
} = require("../db/migrate");
const {
    parseJsonColumn,
    mapUser,
    mapAuditLog,
    mapApiKey,
    mapPasskey,
    mapOauthAccount,
    mapAuthChallenge
} = require("../db/repository");
const { resolveDbConfig, resolveAuthConfig } = require("../config");
const { promoteAdmin } = require("../db/promote-admin");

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

test("002_api_keys.sql defines user_api_keys with safe key storage and MySQL/MariaDB compatibility", () => {
    const files = listMigrationFiles();
    assert.ok(files.includes("002_api_keys.sql"));
    assert.ok(files.indexOf("002_api_keys.sql") > files.indexOf("001_init_accounts.sql"));

    const sql = fs.readFileSync(
        path.join(MIGRATIONS_DIR, "002_api_keys.sql"),
        "utf8"
    );
    assert.match(sql, /CREATE TABLE IF NOT EXISTS user_api_keys\b/);
    assert.match(sql, /utf8mb4_unicode_ci/);
    assert.match(sql, /ENGINE=InnoDB/);
    assert.match(sql, /BIGINT UNSIGNED NOT NULL AUTO_INCREMENT/);
    assert.match(sql, /public_id VARCHAR\(24\) NOT NULL/);
    assert.match(sql, /key_prefix VARCHAR\(20\) NOT NULL/);
    assert.match(sql, /key_hash CHAR\(64\) NOT NULL/);
    assert.match(sql, /UNIQUE KEY uq_user_api_keys_public_id/);
    assert.match(sql, /UNIQUE KEY uq_user_api_keys_key_hash/);
    assert.match(sql, /KEY idx_user_api_keys_key_prefix/);
    assert.match(sql, /scopes JSON/);
    assert.match(sql, /rate_limit_max INT UNSIGNED/);
    assert.match(sql, /request_count BIGINT UNSIGNED/);
    assert.match(sql, /FOREIGN KEY \(user_id\) REFERENCES users \(id\) ON DELETE CASCADE/);
    assert.doesNotMatch(sql, /\b(apiKey|raw_key|plaintext)\b/i);
});

test("003_passkeys_oauth.sql defines passkeys, oauth_accounts, and auth_challenges portably", () => {
    const files = listMigrationFiles();
    assert.ok(files.includes("003_passkeys_oauth.sql"));
    assert.ok(files.indexOf("003_passkeys_oauth.sql") > files.indexOf("002_api_keys.sql"));

    const sql = fs.readFileSync(
        path.join(MIGRATIONS_DIR, "003_passkeys_oauth.sql"),
        "utf8"
    );
    for (const table of ["user_passkeys", "oauth_accounts", "auth_challenges"]) {
        assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
    }
    assert.match(sql, /utf8mb4_unicode_ci/);
    assert.match(sql, /ENGINE=InnoDB/);
    assert.match(sql, /credential_id VARCHAR\(512\) NOT NULL/);
    assert.match(sql, /public_key BLOB NOT NULL/);
    assert.match(sql, /counter BIGINT UNSIGNED NOT NULL DEFAULT 0/);
    assert.match(sql, /device_type VARCHAR\(32\) NULL/);
    assert.match(sql, /backed_up TINYINT\(1\) NOT NULL DEFAULT 0/);
    assert.match(sql, /transports JSON NULL/);
    assert.match(sql, /label VARCHAR\(64\) NOT NULL DEFAULT ''/);
    assert.match(sql, /UNIQUE KEY uq_user_passkeys_credential_id/);
    assert.match(sql, /FOREIGN KEY \(user_id\) REFERENCES users \(id\) ON DELETE CASCADE/);
    assert.match(sql, /provider ENUM\('discord', 'roblox'\) NOT NULL/);
    assert.match(sql, /provider_user_id VARCHAR\(64\) NOT NULL/);
    assert.match(sql, /provider_username VARCHAR\(64\) NOT NULL/);
    assert.match(sql, /UNIQUE KEY uq_oauth_provider_user \(provider, provider_user_id\)/);
    assert.match(sql, /UNIQUE KEY uq_oauth_user_provider \(user_id, provider\)/);
    assert.match(sql, /id CHAR\(64\) NOT NULL/);
    assert.match(sql, /kind ENUM\('webauthn_reg', 'webauthn_auth', 'oauth_state'\) NOT NULL/);
    assert.match(sql, /payload_json JSON NULL/);
    assert.doesNotMatch(sql, /transports JSON[^,\n]*DEFAULT/i);
    assert.doesNotMatch(sql, /payload_json JSON[^,\n]*DEFAULT/i);
});

test("passkey, oauth account, and challenge mappers normalize driver values", () => {
    const passkey = mapPasskey({
        id: 1,
        public_id: "pkpub",
        user_id: 2,
        credential_id: "cred",
        public_key: Buffer.from([1, 2, 3]),
        counter: 5,
        device_type: "multiDevice",
        backed_up: 1,
        transports: '["internal","hybrid"]',
        label: "Laptop",
        last_used_at: null,
        created_at: null
    });
    assert.equal(passkey.backedUp, true);
    assert.deepEqual(passkey.transports, ["internal", "hybrid"]);
    assert.equal(passkey.counter, 5);
    assert.equal(Buffer.isBuffer(passkey.publicKey), true);

    const oauth = mapOauthAccount({
        id: 3,
        user_id: 4,
        provider: "discord",
        provider_user_id: "123",
        provider_username: "discord_user",
        created_at: null
    });
    assert.equal(oauth.provider, "discord");
    assert.equal(oauth.providerUserId, "123");

    const challenge = mapAuthChallenge({
        id: "a".repeat(64),
        user_id: null,
        kind: "oauth_state",
        payload_json: '{"mode":"login"}',
        expires_at: null,
        created_at: null
    });
    assert.deepEqual(challenge.payload, { mode: "login" });
});

test("mapApiKey defensively parses scopes JSON across driver shapes", () => {
    const baseRow = {
        id: 1,
        public_id: "keypub0000000001",
        user_id: 2,
        name: "test",
        key_prefix: "aae_live_abcd",
        key_hash: "a".repeat(64),
        rate_limit_max: 60,
        request_count: 3,
        last_used_at: null,
        expires_at: null,
        revoked_at: null,
        created_at: null
    };

    assert.deepEqual(mapApiKey({ ...baseRow, scopes: '["roblox:read"]' }).scopes, ["roblox:read"]);
    assert.deepEqual(mapApiKey({ ...baseRow, scopes: ["roblox:read"] }).scopes, ["roblox:read"]);
    assert.deepEqual(mapApiKey({ ...baseRow, scopes: Buffer.from('["roblox:read"]') }).scopes, ["roblox:read"]);
    assert.deepEqual(mapApiKey({ ...baseRow, scopes: "not-json" }).scopes, ["roblox:read"]);
    assert.deepEqual(mapApiKey({ ...baseRow, scopes: null }).scopes, ["roblox:read"]);
    assert.equal(mapApiKey({ ...baseRow, scopes: '["roblox:read"]' }).keyHash, "a".repeat(64));
});

test("promoteAdmin promotes an existing user and writes an audit log; unknown user fails", async () => {
    const auditLogs = [];
    const user = {
        id: 7,
        publicId: "pubadmin000000007",
        username: "alice",
        role: "user",
        status: "active"
    };
    const repo = {
        async findUserByUsername(username) {
            return username === "alice" ? { ...user } : null;
        },
        async updateUserAdmin(userId, changes, when) {
            assert.equal(userId, 7);
            assert.equal(changes.role, "admin");
            return { ...user, ...changes, updatedAt: when };
        },
        async createAuditLog(entry) {
            auditLogs.push(entry);
        }
    };

    const promoted = await promoteAdmin(repo, "Alice");
    assert.equal(promoted.role, "admin");
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].action, "admin_promoted");
    assert.equal(auditLogs[0].actorUserId, 7);
    assert.equal(auditLogs[0].targetType, "user");
    assert.equal(auditLogs[0].targetId, user.publicId);
    assert.equal(auditLogs[0].metadata.source, "cli");

    await assert.rejects(
        () => promoteAdmin(repo, "missing"),
        (error) => error.code === "USER_NOT_FOUND"
    );
    await assert.rejects(
        () => promoteAdmin(repo, "  "),
        (error) => error.code === "USERNAME_REQUIRED"
    );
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
    assert.deepEqual(first.newlyApplied, [
        "001_init_accounts.sql",
        "002_api_keys.sql",
        "003_passkeys_oauth.sql"
    ]);
    assert.equal(appliedRows.length, 3);
    assert.equal(appliedRows[0], "001_init_accounts.sql");
    assert.equal(appliedRows[1], "002_api_keys.sql");
    assert.equal(appliedRows[2], "003_passkeys_oauth.sql");

    const countAfterFirst = executed.length;
    const second = await runMigrations(fakePool);
    assert.deepEqual(second.newlyApplied, []);
    assert.equal(executed.length, countAfterFirst + 2, "only schema check + select on rerun");
});

test("migrations directory resolves relative to migrate.js and supports flattened layout", () => {
    assert.equal(
        MIGRATIONS_DIR,
        path.resolve(__dirname, "..", "migrations"),
        "backend/db/migrate.js resolves backend/migrations regardless of cwd"
    );

    const tmpRoot = fs.mkdtempSync(path.join(require("os").tmpdir(), "aae-migrate-layout-"));
    try {
        fs.mkdirSync(path.join(tmpRoot, "migrations"));
        // Flattened layout: <root>/migrate.js with sibling <root>/migrations.
        assert.equal(
            resolveMigrationsDir(tmpRoot),
            path.join(tmpRoot, "migrations")
        );
        // Nested layout: <root>/db/migrate.js with <root>/migrations.
        fs.mkdirSync(path.join(tmpRoot, "db"));
        assert.equal(
            resolveMigrationsDir(path.join(tmpRoot, "db")),
            path.join(tmpRoot, "migrations")
        );
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test("parseJsonColumn handles parsed objects, JSON strings, buffers, null, and invalid values", () => {
    const objectValue = { theme: "dark", nested: { a: 1 } };
    assert.equal(parseJsonColumn(objectValue), objectValue);
    assert.deepEqual(parseJsonColumn(JSON.stringify(objectValue)), objectValue);
    assert.deepEqual(parseJsonColumn(Buffer.from(JSON.stringify(objectValue))), objectValue);
    assert.equal(parseJsonColumn(null), null);
    assert.equal(parseJsonColumn(undefined), null);
    assert.equal(parseJsonColumn(""), null);
    assert.equal(parseJsonColumn("not-json"), null);

    const user = mapUser({
        id: 1,
        public_id: "pub",
        username: "demo",
        display_name: "Demo",
        email: null,
        email_verified_at: null,
        password_hash: null,
        role: "user",
        status: "active",
        roblox_user_id: null,
        bio: "",
        prefs_json: JSON.stringify({ theme: "light" }),
        created_at: null,
        updated_at: null,
        last_login_at: null
    });
    assert.deepEqual(user.prefsJson, { theme: "light" });

    const audit = mapAuditLog({
        id: 2,
        actor_user_id: 1,
        target_type: "user",
        target_id: "pub",
        action: "test",
        metadata: JSON.stringify({ ok: true }),
        created_at: null
    });
    assert.deepEqual(audit.metadata, { ok: true });
});

test("resolveDbConfig requires host/name/user and applies defaults", () => {
    const unconfigured = resolveDbConfig({});
    assert.equal(unconfigured.configured, false);
    assert.equal(unconfigured.port, 3306);
    assert.equal(unconfigured.ssl, false);
    assert.equal(unconfigured.poolSize, 5);
    assert.equal(unconfigured.autoMigrate, false, "DB_AUTO_MIGRATE defaults to false");

    const configured = resolveDbConfig({
        DB_HOST: "db.internal",
        DB_PORT: "3307",
        DB_NAME: "avarixen",
        DB_USER: "aae",
        DB_PASSWORD: "secret",
        DB_SSL: "true",
        DB_POOL_SIZE: "9",
        DB_AUTO_MIGRATE: "true"
    });
    assert.equal(configured.configured, true);
    assert.equal(configured.port, 3307);
    assert.equal(configured.ssl, true);
    assert.equal(configured.poolSize, 9);
    assert.equal(configured.autoMigrate, true);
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
    assert.equal(stateless.webauthnRpName, "Avarixen Avatar Extractor");
    assert.equal(stateless.webauthnEnabled, false);
    assert.equal(stateless.discordEnabled, false);

    const dev = resolveAuthConfig({
        DB_HOST: "127.0.0.1",
        DB_NAME: "avarixen",
        DB_USER: "aae"
    }, { production: false });
    assert.equal(dev.enabled, true);
    assert.equal(dev.available, true);
    assert.equal(dev.cookieSecure, false);
    assert.equal(dev.webauthnEnabled, true, "passkeys default on when auth + RP/origin are set");
    assert.equal(dev.discordEnabled, false, "discord stays disabled until all env vars are set");

    const providers = resolveAuthConfig({
        DB_HOST: "127.0.0.1",
        DB_NAME: "avarixen",
        DB_USER: "aae",
        WEBAUTHN_ENABLED: "false",
        DISCORD_CLIENT_ID: "cid",
        DISCORD_CLIENT_SECRET: "secret",
        DISCORD_REDIRECT_URI: "https://api.example.test/api/auth/discord/callback"
    }, { production: false });
    assert.equal(providers.webauthnEnabled, false);
    assert.equal(providers.discordEnabled, true);
    assert.equal(providers.discordClientId, "cid");
    assert.equal(providers.discordRedirectUri, "https://api.example.test/api/auth/discord/callback");
});
