-- 003_passkeys_oauth.sql
-- WebAuthn passkeys, OAuth accounts, and one-time auth challenges
-- (MySQL 8 / MariaDB compatible; no literal defaults on JSON/TEXT columns).

CREATE TABLE IF NOT EXISTS user_passkeys (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    public_id VARCHAR(24) NOT NULL,
    user_id BIGINT UNSIGNED NOT NULL,
    credential_id VARCHAR(512) NOT NULL,
    public_key BLOB NOT NULL,
    counter BIGINT UNSIGNED NOT NULL DEFAULT 0,
    device_type VARCHAR(32) NULL,
    backed_up TINYINT(1) NOT NULL DEFAULT 0,
    transports JSON NULL,
    label VARCHAR(64) NOT NULL DEFAULT '',
    last_used_at DATETIME NULL,
    created_at DATETIME NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_user_passkeys_public_id (public_id),
    UNIQUE KEY uq_user_passkeys_credential_id (credential_id),
    KEY idx_user_passkeys_user_id (user_id),
    CONSTRAINT fk_user_passkeys_user
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS oauth_accounts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id BIGINT UNSIGNED NOT NULL,
    provider ENUM('discord', 'roblox') NOT NULL,
    provider_user_id VARCHAR(64) NOT NULL,
    provider_username VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_oauth_provider_user (provider, provider_user_id),
    UNIQUE KEY uq_oauth_user_provider (user_id, provider),
    KEY idx_oauth_user_id (user_id),
    CONSTRAINT fk_oauth_user
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS auth_challenges (
    id CHAR(64) NOT NULL,
    user_id BIGINT UNSIGNED NULL,
    kind ENUM('webauthn_reg', 'webauthn_auth', 'oauth_state') NOT NULL,
    payload_json JSON NULL,
    expires_at DATETIME NOT NULL,
    created_at DATETIME NOT NULL,
    PRIMARY KEY (id),
    KEY idx_auth_challenges_user_id (user_id),
    KEY idx_auth_challenges_kind (kind),
    KEY idx_auth_challenges_expires (expires_at),
    CONSTRAINT fk_auth_challenges_user
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
