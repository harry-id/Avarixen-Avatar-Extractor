-- 004_published_assets.sql
-- Community published avatar presets (metadata only) and likes
-- (MySQL 8 / MariaDB compatible; no literal defaults on JSON/TEXT columns).

CREATE TABLE IF NOT EXISTS published_assets (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    public_id VARCHAR(24) NOT NULL,
    user_id BIGINT UNSIGNED NOT NULL,
    roblox_user_id BIGINT UNSIGNED NOT NULL,
    roblox_username VARCHAR(32) NOT NULL DEFAULT '',
    title VARCHAR(64) NOT NULL,
    description VARCHAR(280) NOT NULL DEFAULT '',
    tags_json JSON NULL,
    preset_json JSON NULL,
    thumbnail_url VARCHAR(512) NULL,
    visibility ENUM('public', 'unlisted') NOT NULL DEFAULT 'public',
    moderation_status ENUM('active', 'hidden') NOT NULL DEFAULT 'active',
    moderation_reason VARCHAR(200) NULL,
    like_count INT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_published_assets_public_id (public_id),
    KEY idx_published_assets_browse (moderation_status, visibility, created_at),
    KEY idx_published_assets_user (user_id, created_at),
    KEY idx_published_assets_roblox (roblox_user_id),
    KEY idx_published_assets_likes (like_count),
    CONSTRAINT fk_published_assets_user
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS published_asset_likes (
    asset_id BIGINT UNSIGNED NOT NULL,
    user_id BIGINT UNSIGNED NOT NULL,
    created_at DATETIME NOT NULL,
    PRIMARY KEY (asset_id, user_id),
    KEY idx_published_asset_likes_user (user_id),
    CONSTRAINT fk_published_asset_likes_asset
        FOREIGN KEY (asset_id) REFERENCES published_assets (id) ON DELETE CASCADE,
    CONSTRAINT fk_published_asset_likes_user
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
