-- 005_uploads_review_queue.sql
-- User profile pictures and uploaded 3D model review queue metadata
-- (MySQL 8 / MariaDB compatible; no literal defaults on JSON/TEXT columns;
-- schema_migrations guarantees single execution; existing tables remain
-- InnoDB / utf8mb4_unicode_ci).

ALTER TABLE users
    ADD COLUMN avatar_key VARCHAR(160) NULL AFTER bio;

ALTER TABLE published_assets
    MODIFY COLUMN roblox_user_id BIGINT UNSIGNED NULL;

ALTER TABLE published_assets
    ADD COLUMN source_type ENUM('roblox_preset', 'uploaded_model') NOT NULL DEFAULT 'roblox_preset' AFTER preset_json;

ALTER TABLE published_assets
    ADD COLUMN review_status ENUM('validating', 'validation_failed', 'pending_review', 'approved', 'rejected') NOT NULL DEFAULT 'approved' AFTER moderation_reason;

ALTER TABLE published_assets
    ADD COLUMN category ENUM('avatar', 'accessory', 'rig', 'clothing', 'other') NOT NULL DEFAULT 'avatar' AFTER review_status;

ALTER TABLE published_assets
    ADD COLUMN license VARCHAR(32) NOT NULL DEFAULT 'personal_use' AFTER category;

ALTER TABLE published_assets
    ADD COLUMN source_format ENUM('roblox', 'obj', 'glb') NOT NULL DEFAULT 'roblox' AFTER license;

ALTER TABLE published_assets
    ADD COLUMN storage_key VARCHAR(64) NULL AFTER source_format;

ALTER TABLE published_assets
    ADD COLUMN thumb_key VARCHAR(160) NULL AFTER storage_key;

ALTER TABLE published_assets
    ADD COLUMN file_sha256 CHAR(64) NULL AFTER thumb_key;

ALTER TABLE published_assets
    ADD COLUMN file_size_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER file_sha256;

ALTER TABLE published_assets
    ADD COLUMN validation_json JSON NULL AFTER file_size_bytes;

ALTER TABLE published_assets
    ADD COLUMN reviewed_by_user_id BIGINT UNSIGNED NULL AFTER validation_json;

ALTER TABLE published_assets
    ADD COLUMN reviewed_at DATETIME NULL AFTER reviewed_by_user_id;

ALTER TABLE published_assets
    ADD COLUMN review_note VARCHAR(280) NULL AFTER reviewed_at;

ALTER TABLE published_assets
    ADD INDEX idx_published_assets_review (review_status, moderation_status, visibility, created_at),
    ADD INDEX idx_published_assets_sha256 (file_sha256);

ALTER TABLE published_assets
    ADD CONSTRAINT fk_published_assets_reviewer
        FOREIGN KEY (reviewed_by_user_id) REFERENCES users (id) ON DELETE SET NULL;
