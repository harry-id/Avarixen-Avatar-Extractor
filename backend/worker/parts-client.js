"use strict";

// Main-thread client for the worker-backed OBJ/rig analysis tasks.
//
// Results are cached in memory keyed by the avatar.obj path plus its mtimeMs
// and size (and the analysis options/limits), with a small bounded LRU cap.
// Repeat /parts and cache-first reads for an unchanged OBJ therefore avoid
// shipping the file through a worker again.

const fs = require("fs/promises");
const path = require("path");
const { parsePositiveNumber } = require("../config");

const DEFAULT_MAX_CACHE_ENTRIES = 64;
const cache = new Map(); // key -> cached result (Map order = LRU order)

function maxCacheEntries() {
    return Math.floor(
        parsePositiveNumber(process.env.AAE_PARTS_CACHE_MAX, DEFAULT_MAX_CACHE_ENTRIES)
    );
}

function cacheGet(key) {
    if (!cache.has(key)) {
        return undefined;
    }
    const value = cache.get(key);
    cache.delete(key);
    cache.set(key, value);
    return value;
}

function cacheSet(key, value) {
    cache.set(key, value);
    const limit = maxCacheEntries();
    while (cache.size > limit) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) {
            break;
        }
        cache.delete(oldest);
    }
}

function clearPartsCache() {
    cache.clear();
}

function partsCacheSize() {
    return cache.size;
}

function optionsSignature(options = {}) {
    return JSON.stringify({
        moreJoints: Boolean(options.moreJoints),
        rigVersion: options.rigVersion || "classic",
        hint: options.hint === undefined ? null : options.hint
    });
}

function limitsSignature() {
    return [
        process.env.MAX_OBJ_BYTES || "",
        process.env.MAX_OBJ_VERTICES || "",
        process.env.MAX_OBJ_FACES || ""
    ].join("|");
}

async function buildCacheKey(assetDir, variant, options = {}) {
    const objPath = path.join(assetDir, "avatar.obj");
    const stat = await fs.stat(objPath);

    let metaSignature = "0:0";
    try {
        const metaStat = await fs.stat(path.join(assetDir, "avatar.json"));
        metaSignature = `${metaStat.mtimeMs}:${metaStat.size}`;
    } catch {
        // avatar.json is optional; absence is part of the cache key.
    }

    return [
        objPath,
        stat.mtimeMs,
        stat.size,
        metaSignature,
        limitsSignature(),
        variant,
        optionsSignature(options)
    ].join("|");
}

async function getPartsInfo(pool, assetDir, options = {}, runOptions = {}) {
    let key = null;
    try {
        key = await buildCacheKey(assetDir, "parts", options);
        const cached = cacheGet(key);
        if (cached !== undefined) {
            return cached;
        }
    } catch {
        // Let the worker produce the canonical missing/oversized error.
    }

    const response = await pool.run(
        { task: "parts", assetDir, options },
        runOptions
    );
    const info = response && response.info;

    if (key && info) {
        cacheSet(key, info);
    }

    return info;
}

async function getFbxHeadGroups(pool, assetDir, runOptions = {}) {
    let key = null;
    try {
        key = await buildCacheKey(assetDir, "fbxHeadGroups", {});
        const cached = cacheGet(key);
        if (cached !== undefined) {
            return cached.slice();
        }
    } catch {
        // Let the worker handle a missing OBJ.
    }

    const response = await pool.run(
        { task: "fbxHeadGroups", assetDir },
        runOptions
    );
    const groups = response && Array.isArray(response.groups)
        ? response.groups
        : [];

    if (key) {
        cacheSet(key, groups);
    }

    return groups.slice();
}

async function renameBodyParts(pool, assetDir, objText, hint = null, runOptions = {}) {
    try {
        const response = await pool.run(
            { task: "renameGroups", assetDir, objText, hint },
            runOptions
        );
        if (response && response.warning) {
            console.warn(response.warning);
        }
        if (response && response.result) {
            return response.result;
        }
        return { objText, rigType: null, compatibility: null };
    } catch (error) {
        console.warn("Body-part renaming skipped:", error.message);
        return { objText, rigType: null, compatibility: null };
    }
}

async function getRigSummary(pool, assetDir, hint = undefined, runOptions = {}) {
    let key = null;
    try {
        key = await buildCacheKey(assetDir, "rigSummary", { hint });
        const cached = cacheGet(key);
        if (cached !== undefined) {
            return cached;
        }
    } catch {
        // Fall through to the worker, which owns the canonical error behavior.
    }

    try {
        const response = await pool.run(
            { task: "rigSummary", assetDir, hint },
            runOptions
        );
        const summary = {
            rigType: (response && response.rigType) || null,
            compatibility: (response && response.compatibility) || null
        };
        if (key) {
            cacheSet(key, summary);
        }
        return summary;
    } catch {
        return { rigType: null, compatibility: null };
    }
}

module.exports = {
    DEFAULT_MAX_CACHE_ENTRIES,
    clearPartsCache,
    partsCacheSize,
    getPartsInfo,
    getFbxHeadGroups,
    renameBodyParts,
    getRigSummary
};
