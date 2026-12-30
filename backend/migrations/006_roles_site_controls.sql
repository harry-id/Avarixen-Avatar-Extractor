-- 006_roles_site_controls.sql
-- Trusted role + global site controls (MySQL 8 / MariaDB 11.8 compatible;
-- portable DDL with no JSON/TEXT literal defaults).

ALTER TABLE users
    MODIFY COLUMN role ENUM('user', 'trusted', 'admin') NOT NULL DEFAULT 'user';

CREATE TABLE IF NOT EXISTS site_settings (
    setting_key VARCHAR(64) NOT NULL,
    value_json JSON NULL,
    updated_by_user_id BIGINT UNSIGNED NULL,
    updated_at DATETIME NOT NULL,
    PRIMARY KEY (setting_key),
    KEY idx_site_settings_updated_by (updated_by_user_id),
    CONSTRAINT fk_site_settings_user
        FOREIGN KEY (updated_by_user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO site_settings (setting_key, value_json, updated_by_user_id, updated_at) VALUES
    ('registrations_paused', 'false', NULL, UTC_TIMESTAMP()),
    ('api_keys_frozen', 'false', NULL, UTC_TIMESTAMP()),
    ('uploads_paused', 'false', NULL, UTC_TIMESTAMP()),
    ('queues_paused', 'false', NULL, UTC_TIMESTAMP()),
    ('maintenance_mode', 'false', NULL, UTC_TIMESTAMP()),
    ('announcement', '{"enabled":false,"level":"info","message":""}', NULL, UTC_TIMESTAMP());
