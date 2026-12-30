"use strict";

// Local disk storage adapter for uploaded profile pictures and 3D models.
//
// All user uploads live under STORAGE_DIR (default <backend>/storage), never
// inside public/ and never served with express.static. The small surface here
// (avatar/model/tmp/downloads paths + safe move/remove/size helpers) is meant
// to be replaceable by a remote object store (e.g. Cloudflare R2) later.

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");

const SAFE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const CONVERTER_JOB_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const AVATAR_FILENAME_RE = /^[a-f0-9]{16}\.webp$/;

function assertSafeSegment(segment, label = "path segment") {
    if (
        typeof segment !== "string" ||
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes("/") ||
        segment.includes("\\") ||
        segment.includes("\0")
    ) {
        const error = new Error(`Invalid ${label}`);
        error.code = "ESTORAGEUNSAFE";
        throw error;
    }
    return segment;
}

function resolveWithin(root, ...segments) {
    const rootResolved = path.resolve(root);
    const resolved = path.resolve(rootResolved, ...segments);
    if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
        const error = new Error("Path escapes storage root");
        error.code = "ESTORAGEUNSAFE";
        throw error;
    }
    return resolved;
}

async function pathExists(target) {
    try {
        await fsp.access(target);
        return true;
    } catch {
        return false;
    }
}

async function directorySize(dir) {
    let total = 0;
    let entries;
    try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
        return 0;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
            // Never follow symlinks when measuring or cleaning storage.
            continue;
        }
        if (entry.isDirectory()) {
            total += await directorySize(full);
        } else if (entry.isFile()) {
            try {
                const stat = await fsp.lstat(full);
                total += stat.size;
            } catch {
                // Entry disappeared concurrently.
            }
        }
    }
    return total;
}

async function copyDirectory(src, dst) {
    await fsp.mkdir(dst, { recursive: true });
    const entries = await fsp.readdir(src, { withFileTypes: true });
    for (const entry of entries) {
        const from = path.join(src, entry.name);
        const to = path.join(dst, entry.name);
        if (entry.isSymbolicLink()) {
            continue;
        }
        if (entry.isDirectory()) {
            await copyDirectory(from, to);
        } else if (entry.isFile()) {
            await fsp.copyFile(from, to);
        }
    }
}

function createStorage(storageConfig = {}) {
    const rootDir = path.resolve(storageConfig.storageDir || path.join(__dirname, "storage"));
    const dirs = {
        root: rootDir,
        avatars: path.join(rootDir, "avatars"),
        modelsPending: path.join(rootDir, "models", "pending"),
        modelsApproved: path.join(rootDir, "models", "approved"),
        tmp: path.join(rootDir, "tmp"),
        converter: path.join(rootDir, "tmp", "converter"),
        downloads: path.join(rootDir, "downloads")
    };

    let ensured = false;

    async function ensureDirs() {
        if (ensured) {
            return;
        }
        for (const dir of Object.values(dirs)) {
            await fsp.mkdir(dir, { recursive: true });
        }
        ensured = true;
    }

    function modelStatusDir(status) {
        if (status === "pending") {
            return dirs.modelsPending;
        }
        if (status === "approved") {
            return dirs.modelsApproved;
        }
        const error = new Error("Invalid model storage status");
        error.code = "ESTORAGEUNSAFE";
        throw error;
    }

    function avatarDir(userPublicId) {
        assertSafeSegment(userPublicId, "user id");
        return resolveWithin(dirs.avatars, userPublicId);
    }

    function avatarPath(userPublicId, filename) {
        assertSafeSegment(userPublicId, "user id");
        assertSafeSegment(filename, "avatar filename");
        if (!AVATAR_FILENAME_RE.test(filename)) {
            const error = new Error("Invalid avatar filename");
            error.code = "ESTORAGEUNSAFE";
            throw error;
        }
        return resolveWithin(dirs.avatars, userPublicId, filename);
    }

    function modelDir(status, publicId) {
        assertSafeSegment(publicId, "asset id");
        return resolveWithin(modelStatusDir(status), publicId);
    }

    function modelFilePath(status, publicId, relativePath) {
        assertSafeSegment(publicId, "asset id");
        const root = modelStatusDir(status);
        const target = resolveWithin(root, publicId, relativePath);
        const assetRoot = path.resolve(root, publicId);
        if (!target.startsWith(assetRoot + path.sep)) {
            const error = new Error("Path escapes asset folder");
            error.code = "ESTORAGEUNSAFE";
            throw error;
        }
        return target;
    }

    function stagingModelDir(publicId) {
        assertSafeSegment(publicId, "asset id");
        return resolveWithin(dirs.tmp, `model-${publicId}`);
    }

    function downloadDir(publicId) {
        assertSafeSegment(publicId, "asset id");
        return resolveWithin(dirs.downloads, publicId);
    }

    function tmpFile(prefix = "upload") {
        const safePrefix = String(prefix).replace(/[^A-Za-z0-9_-]/g, "") || "upload";
        return resolveWithin(dirs.tmp, `${safePrefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    }

    function converterJobDir(jobId) {
        if (typeof jobId !== "string" || !CONVERTER_JOB_ID_RE.test(jobId)) {
            const error = new Error("Invalid converter job id");
            error.code = "ESTORAGEUNSAFE";
            throw error;
        }
        return resolveWithin(dirs.converter, jobId);
    }

    function converterFilePath(jobId, relativePath) {
        const jobRoot = converterJobDir(jobId);
        const target = resolveWithin(jobRoot, relativePath);
        if (!target.startsWith(jobRoot + path.sep)) {
            const error = new Error("Path escapes converter job folder");
            error.code = "ESTORAGEUNSAFE";
            throw error;
        }
        return target;
    }

    async function pruneConverterJobs(maxAgeMs) {
        let removed = 0;
        const nowMs = Date.now();
        let entries;
        try {
            entries = await fsp.readdir(dirs.converter, { withFileTypes: true });
        } catch {
            return 0;
        }
        for (const entry of entries) {
            const full = path.join(dirs.converter, entry.name);
            try {
                const stat = await fsp.lstat(full);
                if (nowMs - stat.mtimeMs > maxAgeMs) {
                    await removePath(full);
                    removed += 1;
                }
            } catch {
                // Ignore races.
            }
        }
        return removed;
    }

    async function removePath(target) {
        if (!target) {
            return;
        }
        const resolved = path.resolve(target);
        // Refuse to delete outside the storage root.
        if (resolved !== rootDir && !resolved.startsWith(rootDir + path.sep)) {
            const error = new Error("Refusing to delete outside storage root");
            error.code = "ESTORAGEUNSAFE";
            throw error;
        }
        await fsp.rm(resolved, { recursive: true, force: true });
    }

    async function removeModelDir(publicId, status) {
        const targets = status ? [modelDir(status, publicId)] : [
            modelDir("pending", publicId),
            modelDir("approved", publicId)
        ];
        for (const target of targets) {
            await removePath(target);
        }
    }

    async function removeStaging(publicId) {
        await removePath(stagingModelDir(publicId));
    }

    async function removeDownloads(publicId) {
        await removePath(downloadDir(publicId));
    }

    async function moveDirectory(src, dst, { overwrite = false } = {}) {
        await fsp.mkdir(path.dirname(dst), { recursive: true });
        if (overwrite) {
            await removePath(dst);
        }
        try {
            await fsp.rename(src, dst);
            return;
        } catch (error) {
            if (error && error.code !== "EXDEV") {
                throw error;
            }
        }
        // Cross-device fallback: copy recursively, then remove source.
        await copyDirectory(src, dst);
        await fsp.rm(src, { recursive: true, force: true });
    }

    async function storageUsageBytes() {
        const [avatars, pending, approved] = await Promise.all([
            directorySize(dirs.avatars),
            directorySize(dirs.modelsPending),
            directorySize(dirs.modelsApproved)
        ]);
        return avatars + pending + approved;
    }

    async function userUsageBytes(userPublicId, assetPublicIds = []) {
        const parts = [await directorySize(avatarDir(userPublicId))];
        for (const publicId of assetPublicIds) {
            if (typeof publicId !== "string" || !SAFE_ID_RE.test(publicId)) {
                continue;
            }
            parts.push(await directorySize(modelDir("pending", publicId)));
            parts.push(await directorySize(modelDir("approved", publicId)));
        }
        return parts.reduce((sum, value) => sum + value, 0);
    }

    async function pruneDownloads(maxAgeMs) {
        let removed = 0;
        const nowMs = Date.now();
        let entries;
        try {
            entries = await fsp.readdir(dirs.downloads, { withFileTypes: true });
        } catch {
            return 0;
        }
        for (const entry of entries) {
            const full = path.join(dirs.downloads, entry.name);
            try {
                const stat = await fsp.lstat(full);
                if (nowMs - stat.mtimeMs > maxAgeMs) {
                    await removePath(full);
                    removed += 1;
                }
            } catch {
                // Ignore races.
            }
        }
        return removed;
    }

    /**
     * Delete on-disk files for rejected uploads older than the TTL. Only rows
     * whose review_status is still 'rejected' are touched; approved assets are
     * never considered.
     */
    async function pruneRejectedUploads({ repository, ttlDays, now = new Date() } = {}) {
        if (!repository || typeof repository.listRejectedAssetsOlderThan !== "function") {
            return { pruned: 0, publicIds: [] };
        }
        const days = Number(ttlDays) > 0 ? Number(ttlDays) : 7;
        const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
        const rows = await repository.listRejectedAssetsOlderThan(cutoff);
        const publicIds = [];
        for (const asset of rows || []) {
            if (!asset || asset.reviewStatus !== "rejected") {
                continue;
            }
            const publicId = asset.publicId;
            if (typeof publicId !== "string" || !SAFE_ID_RE.test(publicId)) {
                continue;
            }
            // Defense in depth: re-check row status before deleting any folder.
            if (typeof repository.findPublishedAssetByPublicId === "function") {
                const fresh = await repository.findPublishedAssetByPublicId(publicId, null);
                if (!fresh || fresh.reviewStatus !== "rejected") {
                    continue;
                }
            }
            await removeModelDir(publicId);
            await removeDownloads(publicId).catch(() => {});
            if (typeof repository.clearPublishedAssetStorage === "function") {
                await repository.clearPublishedAssetStorage(publicId, now).catch(() => {});
            }
            publicIds.push(publicId);
        }
        return { pruned: publicIds.length, publicIds };
    }

    return {
        rootDir,
        dirs,
        ensureDirs,
        avatarDir,
        avatarPath,
        modelDir,
        modelFilePath,
        stagingModelDir,
        downloadDir,
        tmpFile,
        converterJobDir,
        converterFilePath,
        removePath,
        removeModelDir,
        removeStaging,
        removeDownloads,
        moveDirectory,
        storageUsageBytes,
        userUsageBytes,
        pruneDownloads,
        pruneConverterJobs,
        pruneRejectedUploads
    };
}

module.exports = {
    SAFE_ID_RE,
    CONVERTER_JOB_ID_RE,
    AVATAR_FILENAME_RE,
    assertSafeSegment,
    resolveWithin,
    pathExists,
    directorySize,
    copyDirectory,
    createStorage
};
