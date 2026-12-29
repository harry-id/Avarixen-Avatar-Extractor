-- 002_api_keys.sql
-- User API keys for /api/roblox/* (MySQL 8 / MariaDB compatible).
-- Raw keys are never stored: only key_prefix and SHA-256 key_hash.

CREATE TABLE IF NOT EXISTS user_api_keys (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    public_id VARCHAR(24) NOT NULL,
    user_id BIGINT UNSIGNED NOT NULL,
    name VARCHAR(64) NOT NULL,
    key_prefix VARCHAR(20) NOT NULL,
    key_hash CHAR(64) NOT NULL,
    scopes JSON NOT NULL DEFAULT ('["roblox:read"]'),
    rate_limit_max INT UNSIGNED NOT NULL DEFAULT 60,
    request_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
    last_used_at DATETIME(3) NULL,
    expires_at DATETIME(3) NULL,
    revoked_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uq_user_api_keys_public_id (public_id),
    UNIQUE KEY uq_user_api_keys_key_hash (key_hash),
    KEY idx_user_api_keys_user_id (user_id),
    KEY idx_user_api_keys_key_prefix (key_prefix),
    KEY idx_user_api_keys_expires_at (expires_at),
    CONSTRAINT fk_user_api_keys_user
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
