"use strict";

// Global site controls backed by site_settings. Values are cached in memory for
// a short TTL and invalidated immediately on write so admin toggles apply
// without waiting for expiry.

const { getLang, t } = require("./i18n");

const DEFAULT_TTL_MS = 10_000;
const MAX_ANNOUNCEMENT_LENGTH = 240;
const ANNOUNCEMENT_LEVELS = Object.freeze(["info", "warn"]);

const BOOLEAN_KEYS = Object.freeze([
    "registrations_paused",
    "api_keys_frozen",
    "uploads_paused",
    "queues_paused",
    "maintenance_mode"
]);

const API_KEY_TO_DB = Object.freeze({
    registrationsPaused: "registrations_paused",
    apiKeysFrozen: "api_keys_frozen",
    uploadsPaused: "uploads_paused",
    queuesPaused: "queues_paused",
    maintenanceMode: "maintenance_mode",
    announcement: "announcement"
});

const DB_TO_API_KEY = Object.freeze({
    registrations_paused: "registrationsPaused",
    api_keys_frozen: "apiKeysFrozen",
    uploads_paused: "uploadsPaused",
    queues_paused: "queuesPaused",
    maintenance_mode: "maintenanceMode",
    announcement: "announcement"
});

const ALL_SETTING_KEYS = Object.freeze(Object.values(API_KEY_TO_DB));

const MAINTENANCE_ALLOWED_MUTATIONS = new Set([
    "/health",
    "/site/status",
    "/auth/login",
    "/auth/logout",
    "/auth/passkey/options",
    "/auth/passkey/verify",
    "/auth/discord/start",
    "/auth/discord/callback"
]);

function createMaintenanceMiddleware(siteSettings) {
    return async function maintenanceMiddleware(req, res, next) {
        if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
            return next();
        }
        if (MAINTENANCE_ALLOWED_MUTATIONS.has(req.path)) {
            return next();
        }
        try {
            const snapshot = await siteSettings.getSnapshot();
            if (!snapshot || !snapshot.maintenanceMode) {
                return next();
            }
            if (req.siteUser && req.siteUser.role === "admin") {
                return next();
            }
            return res.status(503).json({
                success: false,
                code: "maintenance_mode",
                message: t(getLang(req), "site.maintenance_mode")
            });
        } catch {
            return next();
        }
    };
}

function defaultAnnouncement() {
    return { enabled: false, level: "info", message: "" };
}

function defaultValues() {
    return {
        registrations_paused: false,
        api_keys_frozen: false,
        uploads_paused: false,
        queues_paused: false,
        maintenance_mode: false,
        announcement: defaultAnnouncement()
    };
}

function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseStoredValue(value) {
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed) return null;
        try {
            return JSON.parse(trimmed);
        } catch {
            return trimmed;
        }
    }
    if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) {
        try {
            return parseStoredValue(value.toString("utf8"));
        } catch {
            return null;
        }
    }
    return value;
}

function parseBooleanValue(value, fallback) {
    if (typeof value === "boolean") return value;
    if (value === "true" || value === 1) return true;
    if (value === "false" || value === 0) return false;
    return fallback;
}

function sanitizeAnnouncement(value) {
    const fallback = defaultAnnouncement();
    const parsed = parseStoredValue(value);
    if (!isPlainObject(parsed)) {
        return fallback;
    }
    const enabled = typeof parsed.enabled === "boolean"
        ? parsed.enabled
        : (parsed.enabled === "true" ? true : false);
    const level = ANNOUNCEMENT_LEVELS.includes(parsed.level) ? parsed.level : "info";
    const message = typeof parsed.message === "string"
        ? parsed.message.slice(0, MAX_ANNOUNCEMENT_LENGTH)
        : "";
    return { enabled, level, message };
}

function normalizeStoredValues(rawRows) {
    const values = defaultValues();
    const meta = {};
    for (const row of rawRows || []) {
        if (!row || !ALL_SETTING_KEYS.includes(row.settingKey)) continue;
        const key = row.settingKey;
        meta[key] = {
            updatedAt: row.updatedAt ?? null,
            updatedByUserId: row.updatedByUserId ?? null
        };
        if (key === "announcement") {
            values.announcement = sanitizeAnnouncement(row.value);
        } else {
            values[key] = parseBooleanValue(parseStoredValue(row.value), values[key]);
        }
    }
    return { values, meta };
}

function toCamelSnapshot(values) {
    return {
        registrationsPaused: Boolean(values.registrations_paused),
        apiKeysFrozen: Boolean(values.api_keys_frozen),
        uploadsPaused: Boolean(values.uploads_paused),
        queuesPaused: Boolean(values.queues_paused),
        maintenanceMode: Boolean(values.maintenance_mode),
        announcement: { ...values.announcement }
    };
}

function validateSiteControlsPatch(body) {
    if (!isPlainObject(body)) {
        return { ok: false, code: "invalid_request" };
    }
    const entries = Object.entries(body);
    if (!entries.length) {
        return { ok: false, code: "no_changes" };
    }
    const changes = {};
    for (const [rawKey, rawValue] of entries) {
        const key = API_KEY_TO_DB[rawKey] || rawKey;
        if (!ALL_SETTING_KEYS.includes(key)) {
            return { ok: false, code: "invalid_key", key: rawKey };
        }
        if (key === "announcement") {
            if (!isPlainObject(rawValue)) {
                return { ok: false, code: "invalid_announcement" };
            }
            const enabled = rawValue.enabled;
            const level = rawValue.level;
            const message = rawValue.message;
            if (typeof enabled !== "boolean") {
                return { ok: false, code: "invalid_announcement" };
            }
            if (typeof level !== "string" || !ANNOUNCEMENT_LEVELS.includes(level)) {
                return { ok: false, code: "invalid_announcement" };
            }
            if (typeof message !== "string" || message.length > MAX_ANNOUNCEMENT_LENGTH) {
                return { ok: false, code: "invalid_announcement" };
            }
            changes.announcement = { enabled, level, message: message.trim() };
        } else {
            if (typeof rawValue !== "boolean") {
                return { ok: false, code: "invalid_boolean", key: rawKey };
            }
            changes[key] = rawValue;
        }
    }
    return { ok: true, changes };
}

function valuesEqual(key, a, b) {
    if (key === "announcement") {
        return Boolean(a && b)
            && a.enabled === b.enabled
            && a.level === b.level
            && a.message === b.message;
    }
    return Boolean(a) === Boolean(b);
}

function createSiteSettingsService(options = {}) {
    const repository = options.repository || null;
    const now = typeof options.now === "function" ? options.now : () => new Date();
    const log = typeof options.log === "function" ? options.log : () => {};
    const ttlMs = Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) > 0
        ? Number(options.ttlMs)
        : DEFAULT_TTL_MS;

    let cacheValues = null;
    let cacheMeta = {};
    let cacheLoadedAt = 0;
    let cacheExpiresAt = 0;
    let cacheLoaded = false;

    function invalidate() {
        cacheValues = null;
        cacheMeta = {};
        cacheLoadedAt = 0;
        cacheExpiresAt = 0;
        cacheLoaded = false;
    }

    async function load() {
        const nowMs = now().getTime();
        if (cacheLoaded && cacheValues && nowMs < cacheExpiresAt) {
            return { values: cacheValues, meta: cacheMeta };
        }
        let values = defaultValues();
        let meta = {};
        if (repository && typeof repository.listSiteSettings === "function") {
            try {
                const rows = await repository.listSiteSettings();
                const normalized = normalizeStoredValues(rows);
                values = normalized.values;
                meta = normalized.meta;
            } catch (error) {
                log("[site-settings] load failed:", error && error.message);
                values = defaultValues();
                meta = {};
            }
        }
        cacheValues = values;
        cacheMeta = meta;
        cacheLoadedAt = nowMs;
        cacheExpiresAt = nowMs + ttlMs;
        cacheLoaded = true;
        return { values, meta };
    }

    async function getSnapshot() {
        const { values } = await load();
        return toCamelSnapshot(values);
    }

    function cacheState() {
        const nowMs = now().getTime();
        return {
            cached: Boolean(cacheLoaded && cacheValues && nowMs < cacheExpiresAt),
            ttlMs,
            ageMs: cacheLoadedAt ? Math.max(0, nowMs - cacheLoadedAt) : null,
            expiresAt: cacheExpiresAt ? new Date(cacheExpiresAt).toISOString() : null
        };
    }

    async function getDetailed() {
        const { values, meta } = await load();
        return {
            values: { ...values, announcement: { ...values.announcement } },
            meta,
            settings: toCamelSnapshot(values),
            cache: cacheState()
        };
    }

    async function update(body, userId) {
        const validation = validateSiteControlsPatch(body);
        if (!validation.ok) {
            return validation;
        }
        const current = await load();
        const changedKeys = [];
        for (const [key, value] of Object.entries(validation.changes)) {
            if (!valuesEqual(key, current.values[key], value)) {
                changedKeys.push(key);
            }
        }
        if (!changedKeys.length) {
            return { ok: false, code: "no_changes", changedKeys: [] };
        }
        const nowDate = now();
        const nextValues = {
            ...current.values,
            ...Object.fromEntries(changedKeys.map((key) => [key, validation.changes[key]]))
        };
        if (repository && typeof repository.upsertSiteSetting === "function") {
            for (const key of changedKeys) {
                const value = nextValues[key];
                await repository.upsertSiteSetting(
                    key,
                    key === "announcement" ? { ...value } : Boolean(value),
                    userId ?? null,
                    nowDate
                );
            }
        }
        // Flush immediately so the next read reflects the write (and metadata
        // timestamps come from the persisted row).
        invalidate();
        const loaded = await load();
        return {
            ok: true,
            changedKeys,
            settings: toCamelSnapshot(loaded.values),
            metadata: loaded.meta,
            cache: cacheState()
        };
    }

    async function flush() {
        invalidate();
        return { siteSettings: true, cache: cacheState() };
    }

    return {
        DEFAULT_TTL_MS,
        MAX_ANNOUNCEMENT_LENGTH,
        ANNOUNCEMENT_LEVELS,
        defaultValues,
        getSnapshot,
        getDetailed,
        cacheState,
        update,
        flush,
        invalidate
    };
}

module.exports = {
    DEFAULT_TTL_MS,
    MAX_ANNOUNCEMENT_LENGTH,
    ANNOUNCEMENT_LEVELS,
    BOOLEAN_KEYS,
    API_KEY_TO_DB,
    DB_TO_API_KEY,
    ALL_SETTING_KEYS,
    MAINTENANCE_ALLOWED_MUTATIONS,
    createMaintenanceMiddleware,
    defaultValues,
    defaultAnnouncement,
    validateSiteControlsPatch,
    createSiteSettingsService
};
