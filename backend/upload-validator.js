"use strict";

// Off-thread-safe upload validation for profile pictures and uploaded 3D
// models. This module is required by both the main thread (for direct calls and
// tests) and backend/worker/upload-worker.js (running inside a worker thread).

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const { Transform } = require("stream");
const sharp = require("sharp");
const yauzl = require("yauzl");

const IMAGE_MAX_DIMENSION = 4096;
const IMAGE_MAX_PIXELS = 4096 * 4096;
const MODEL_ZIP_MAX_ENTRIES = 64;
const MODEL_GLB_MAX_JSON_BYTES = 2 * 1024 * 1024;
const DEFAULT_TEXTURE_MAX_PIXELS = 4096 * 4096;
const DEFAULT_JOB_TEXTURE_MAX_PIXELS = 64 * 1024 * 1024;

const ALLOWED_IMAGE_EXTS = Object.freeze([".png", ".jpg", ".jpeg", ".webp"]);
const ALLOWED_ZIP_EXTS = Object.freeze([".obj", ".mtl", ".png", ".jpg", ".jpeg", ".webp"]);
const NESTED_ARCHIVE_EXTS = Object.freeze([".zip", ".rar", ".7z", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".glb", ".gltf"]);

class ValidationError extends Error {
    constructor(code, message, errors = []) {
        super(message || code);
        this.name = "ValidationError";
        this.code = code;
        this.errors = Array.isArray(errors) && errors.length
            ? errors
            : [{ code, message: message || code }];
    }
}

function fail(code, message, errors) {
    throw new ValidationError(code, message, errors);
}

function sha256Hex(buffer) {
    return crypto.createHash("sha256").update(buffer).digest("hex");
}

function detectImageFormat(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
        return null;
    }
    // PNG
    if (
        buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
        buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
    ) {
        return { format: "png", ext: ".png", mime: "image/png" };
    }
    // JPEG
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return { format: "jpeg", ext: ".jpg", mime: "image/jpeg" };
    }
    // WebP: RIFF....WEBP
    if (
        buffer.toString("ascii", 0, 4) === "RIFF" &&
        buffer.toString("ascii", 8, 12) === "WEBP"
    ) {
        return { format: "webp", ext: ".webp", mime: "image/webp" };
    }
    return null;
}

function extMatchesFormat(ext, format) {
    const lower = String(ext || "").toLowerCase();
    if (format === "jpeg") {
        return lower === ".jpg" || lower === ".jpeg";
    }
    if (format === "png") {
        return lower === ".png";
    }
    if (format === "webp") {
        return lower === ".webp";
    }
    return false;
}

function looksLikeSvg(buffer) {
    const head = buffer.slice(0, 512).toString("utf8").trimStart().toLowerCase();
    return head.startsWith("<svg") || head.startsWith("<?xml") || head.includes("<svg");
}

async function validateImageBuffer(buffer, options = {}) {
    const label = options.label || "image";
    const maxBytes = Number(options.maxBytes) || 2 * 1024 * 1024;
    const maxDimension = Number(options.maxDimension) || IMAGE_MAX_DIMENSION;
    const maxPixels = Number(options.maxPixels) || IMAGE_MAX_PIXELS;
    const resizeMax = Number(options.resizeMax) || 512;
    const filename = options.filename ? String(options.filename) : "";
    const mimetype = options.mimetype ? String(options.mimetype).toLowerCase() : "";

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        fail(`${label}_empty`, `Empty ${label} upload.`);
    }
    if (buffer.length > maxBytes) {
        fail(`${label}_too_large`, `${label} exceeds the maximum size of ${maxBytes} bytes.`);
    }
    if (looksLikeSvg(buffer)) {
        fail(`${label}_svg_rejected`, "SVG uploads are not allowed.");
    }
    const detected = detectImageFormat(buffer);
    if (!detected) {
        fail(`${label}_invalid_format`, "Only PNG, JPEG, and WebP images are accepted.");
    }
    if (filename) {
        const ext = path.extname(filename).toLowerCase();
        if (!ext || !extMatchesFormat(ext, detected.format)) {
            fail(`${label}_format_mismatch`, "File extension does not match the image contents.");
        }
    }
    if (mimetype && mimetype !== "application/octet-stream") {
        const allowedMimes = ["image/png", "image/jpeg", "image/jpg", "image/webp"];
        if (!allowedMimes.includes(mimetype)) {
            fail(`${label}_invalid_format`, "Only PNG, JPEG, and WebP images are accepted.");
        }
    }

    let metadata;
    try {
        metadata = await sharp(buffer, {
            failOn: "error",
            limitInputPixels: false,
            animated: false
        }).metadata();
    } catch {
        fail(`${label}_corrupt`, "The image could not be decoded.");
    }
    const width = Number(metadata && metadata.width) || 0;
    const height = Number(metadata && metadata.height) || 0;
    if (width <= 0 || height <= 0) {
        fail(`${label}_corrupt`, "The image has invalid dimensions.");
    }
    if (width > maxDimension || height > maxDimension || width * height > maxPixels) {
        fail(
            `${label}_dimensions`,
            `Image dimensions exceed the ${maxDimension}x${maxDimension} / ${maxPixels} pixel limit.`
        );
    }

    let output;
    try {
        // rotate() applies EXIF orientation; sharp strips all metadata unless
        // withMetadata() is requested, so EXIF/GPS/etc. never survives.
        output = await sharp(buffer, {
            failOn: "error",
            limitInputPixels: maxPixels,
            animated: false
        })
            .rotate()
            .resize({
                width: resizeMax,
                height: resizeMax,
                fit: "inside",
                withoutEnlargement: true
            })
            .webp({ quality: 82 })
            .toBuffer();
    } catch {
        fail(`${label}_corrupt`, "The image could not be processed.");
    }

    const outMeta = await sharp(output).metadata();
    const sha256 = sha256Hex(output);
    return {
        buffer: output,
        sha256,
        hash16: sha256.slice(0, 16),
        width: Number(outMeta.width) || width,
        height: Number(outMeta.height) || height,
        format: "webp",
        originalFormat: detected.format,
        bytes: output.length
    };
}

async function validateImageFile(filePath, options = {}) {
    const stat = await fsp.stat(filePath);
    const maxBytes = Number(options.maxBytes) || 2 * 1024 * 1024;
    if (stat.size > maxBytes) {
        fail(`${options.label || "image"}_too_large`, "Image exceeds the maximum upload size.");
    }
    const buffer = await fsp.readFile(filePath);
    return validateImageBuffer(buffer, options);
}

function normalizeZipPath(rawName) {
    if (typeof rawName !== "string" || !rawName) {
        fail("model_invalid_zip_path", "ZIP entry has an empty path.");
    }
    if (rawName.includes("\0")) {
        fail("model_invalid_zip_path", "ZIP entry contains a NUL byte.");
    }
    const normalized = rawName.replace(/\\/g, "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.startsWith("//")) {
        fail("model_zip_slip", "ZIP entry uses an absolute path.");
    }
    const isDir = normalized.endsWith("/");
    const segments = normalized.split("/").filter((segment, index, arr) =>
        !(segment === "" && index === arr.length - 1)
    );
    for (const segment of segments) {
        if (!segment || segment === "." || segment === "..") {
            fail("model_zip_slip", "ZIP entry attempts path traversal.");
        }
    }
    return { path: segments.join("/"), isDir };
}

function openZip(filePath) {
    return new Promise((resolve, reject) => {
        yauzl.open(
            filePath,
            { lazyEntries: true, autoClose: false, decodeStrings: true, validateEntrySizes: true },
            (error, zip) => {
                if (error || !zip) {
                    reject(new ValidationError("model_invalid_zip", "The ZIP archive could not be opened."));
                    return;
                }
                resolve(zip);
            }
        );
    });
}

async function extractZipEntry(zip, entry, destPath, tracker, maxUncompressedBytes) {
    await new Promise((resolve, reject) => {
        zip.openReadStream(entry, (error, stream) => {
            if (error || !stream) {
                reject(new ValidationError("model_invalid_zip", "Could not read a ZIP entry."));
                return;
            }
            let settled = false;
            const done = (err) => {
                if (settled) return;
                settled = true;
                if (err) reject(err);
                else resolve();
            };
            const counter = new Transform({
                transform(chunk, encoding, callback) {
                    tracker.bytes += chunk.length;
                    if (tracker.bytes > maxUncompressedBytes) {
                        const err = new ValidationError(
                            "model_zip_bomb",
                            "The archive exceeds the uncompressed size budget."
                        );
                        callback(err);
                        return;
                    }
                    callback(null, chunk);
                }
            });
            pipeline(stream, counter, fs.createWriteStream(destPath))
                .then(() => done())
                .catch((err) => {
                    stream.destroy();
                    if (err instanceof ValidationError) {
                        done(err);
                    } else {
                        done(new ValidationError("model_invalid_zip", "Could not extract a ZIP entry."));
                    }
                });
        });
    });
}

async function listZipEntries(filePath, options) {
    const maxEntries = Number(options.maxEntries) || MODEL_ZIP_MAX_ENTRIES;
    const maxUncompressedBytes = Number(options.maxUncompressedBytes) || 52428800;
    const zip = await openZip(filePath);
    const entries = [];
    let entryCount = 0;
    let declaredBytes = 0;
    try {
        await new Promise((resolve, reject) => {
            let finished = false;
            const done = (err) => {
                if (finished) return;
                finished = true;
                if (err) reject(err);
                else resolve();
            };
            zip.on("error", (err) => {
                if (err instanceof ValidationError) {
                    done(err);
                    return;
                }
                const message = String(err && err.message ? err.message : "").toLowerCase();
                if (
                    message.includes("relative path") ||
                    message.includes("absolute path") ||
                    message.includes("invalid characters")
                ) {
                    done(new ValidationError("model_zip_slip", "ZIP entry attempts path traversal."));
                    return;
                }
                if (message.includes("encrypted")) {
                    done(new ValidationError("model_zip_encrypted", "Encrypted ZIP entries are not allowed."));
                    return;
                }
                done(new ValidationError("model_invalid_zip", "The ZIP archive is corrupt."));
            });
            zip.on("end", () => done());
            zip.on("entry", (entry) => {
                try {
                    entryCount += 1;
                    if (entryCount > maxEntries) {
                        fail("model_zip_too_many_entries", `ZIP contains more than ${maxEntries} entries.`);
                    }
                    if (entry.generalPurposeBitFlag & 0x1) {
                        fail("model_zip_encrypted", "Encrypted ZIP entries are not allowed.");
                    }
                    const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
                    const fileType = mode & 0o170000;
                    if (fileType === 0o120000) {
                        fail("model_zip_symlink", "ZIP symlink entries are not allowed.");
                    }
                    const { path: safePath, isDir } = normalizeZipPath(entry.fileName);
                    if (isDir || fileType === 0o040000) {
                        zip.readEntry();
                        return;
                    }
                    const ext = path.extname(safePath).toLowerCase();
                    if (NESTED_ARCHIVE_EXTS.includes(ext)) {
                        fail("model_zip_nested_archive", "Nested archives are not allowed.");
                    }
                    if (!ALLOWED_ZIP_EXTS.includes(ext)) {
                        fail(
                            "model_zip_disallowed_file",
                            `File type ${ext || "(none)"} is not allowed in model archives.`
                        );
                    }
                    declaredBytes += Number(entry.uncompressedSize) || 0;
                    if (declaredBytes > maxUncompressedBytes) {
                        fail(
                            "model_zip_bomb",
                            "The archive exceeds the uncompressed size budget."
                        );
                    }
                    entries.push({
                        entry,
                        path: safePath,
                        ext,
                        uncompressedSize: Number(entry.uncompressedSize) || 0
                    });
                    zip.readEntry();
                } catch (err) {
                    zip.close();
                    done(err);
                }
            });
            zip.readEntry();
        });
    } finally {
        try { zip.close(); } catch { /* already closed */ }
    }
    return entries;
}

function sanitizeTextureName(originalPath, usedNames) {
    const base = path.basename(originalPath).toLowerCase();
    let cleaned = base.replace(/[^a-z0-9._-]/g, "_").replace(/^\.+/, "");
    if (!cleaned) {
        cleaned = "texture.png";
    }
    if (cleaned.length > 80) {
        const ext = path.extname(cleaned);
        cleaned = cleaned.slice(0, 80 - ext.length) + ext;
    }
    let candidate = cleaned;
    let counter = 1;
    while (usedNames.has(candidate)) {
        const ext = path.extname(cleaned);
        const stem = cleaned.slice(0, cleaned.length - ext.length);
        candidate = `${stem}-${counter}${ext}`;
        counter += 1;
    }
    usedNames.add(candidate);
    return candidate;
}

function parseObjGeometry(text, maxTriangles) {
    const bounds = {
        min: [Infinity, Infinity, Infinity],
        max: [-Infinity, -Infinity, -Infinity]
    };
    let vertices = 0;
    let triangles = 0;
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const parts = line.split(/\s+/);
        const tag = parts[0];
        if (tag === "v") {
            if (parts.length < 4) {
                fail("model_invalid_geometry", "OBJ vertex is missing coordinates.");
            }
            const coords = parts.slice(1, 4).map(Number);
            if (coords.some((value) => !Number.isFinite(value))) {
                fail("model_invalid_geometry", "OBJ contains NaN or Infinity coordinates.");
            }
            for (let i = 0; i < 3; i += 1) {
                bounds.min[i] = Math.min(bounds.min[i], coords[i]);
                bounds.max[i] = Math.max(bounds.max[i], coords[i]);
            }
            vertices += 1;
        } else if (tag === "f") {
            const corners = parts.length - 1;
            if (corners < 3) {
                fail("model_invalid_geometry", "OBJ face has fewer than 3 corners.");
            }
            for (const corner of parts.slice(1)) {
                const indexToken = corner.split("/")[0];
                const index = Number.parseInt(indexToken, 10);
                if (!Number.isInteger(index) || index === 0) {
                    fail("model_invalid_geometry", "OBJ face references an invalid vertex index.");
                }
                const resolved = index > 0 ? index : vertices + index + 1;
                if (resolved < 1 || resolved > vertices) {
                    fail("model_invalid_geometry", "OBJ face references a missing vertex.");
                }
            }
            triangles += corners - 2;
            if (triangles > maxTriangles) {
                fail(
                    "model_too_many_triangles",
                    `Model exceeds the ${maxTriangles} triangle budget.`
                );
            }
        }
    }
    if (vertices <= 0 || triangles <= 0) {
        fail("model_empty_geometry", "Model contains no usable triangles.");
    }
    if (bounds.min.some((v) => !Number.isFinite(v)) || bounds.max.some((v) => !Number.isFinite(v))) {
        fail("model_invalid_geometry", "Model bounds are not finite.");
    }
    return { vertices, triangles, bounds };
}

async function validateTextureBuffer(buffer, ext, options = {}) {
    const maxPixels = Number(options.maxTexturePixels) || DEFAULT_TEXTURE_MAX_PIXELS;
    const maxDimension = Number(options.maxDimension) || IMAGE_MAX_DIMENSION;
    if (looksLikeSvg(buffer)) {
        fail("model_invalid_texture", "SVG textures are not allowed.");
    }
    const detected = detectImageFormat(buffer);
    if (!detected) {
        fail("model_invalid_texture", "Texture must be PNG, JPEG, or WebP.");
    }
    if (ext && !extMatchesFormat(ext, detected.format)) {
        fail("model_invalid_texture", "Texture extension does not match its contents.");
    }
    let metadata;
    try {
        metadata = await sharp(buffer, {
            failOn: "error",
            limitInputPixels: false,
            animated: false
        }).metadata();
    } catch {
        fail("model_invalid_texture", "Texture could not be decoded.");
    }
    const width = Number(metadata && metadata.width) || 0;
    const height = Number(metadata && metadata.height) || 0;
    if (width <= 0 || height <= 0) {
        fail("model_invalid_texture", "Texture has invalid dimensions.");
    }
    if (width > maxDimension || height > maxDimension || width * height > maxPixels) {
        fail("model_invalid_texture", "Texture dimensions exceed the pixel budget.");
    }
    let reencoded;
    try {
        let pipelineSharp = sharp(buffer, {
            failOn: "error",
            limitInputPixels: maxPixels,
            animated: false
        }).rotate();
        if (detected.format === "png") {
            reencoded = await pipelineSharp.png().toBuffer();
        } else if (detected.format === "jpeg") {
            reencoded = await pipelineSharp.jpeg({ quality: 85 }).toBuffer();
        } else {
            reencoded = await pipelineSharp.webp({ quality: 82 }).toBuffer();
        }
    } catch {
        fail("model_invalid_texture", "Texture could not be processed.");
    }
    return { buffer: reencoded, format: detected.format, width, height, pixels: width * height };
}

async function sanitizeMtlText(mtlText, textureMapByBase, warnings) {
    const output = [];
    for (const rawLine of mtlText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith("#")) {
            output.push(line.slice(0, 200));
            continue;
        }
        const parts = line.split(/\s+/);
        const tag = parts[0];
        const lowerTag = tag.toLowerCase();
        if (lowerTag === "mtllib") {
            // Nested material libraries are stripped; OBJ is rewritten to model.mtl.
            continue;
        }
        if (/^(map_\w+|bump|disp|decal|refl|norm)$/i.test(tag)) {
            const rest = parts.slice(1);
            if (!rest.length) continue;
            const candidate = rest[rest.length - 1];
            const lower = candidate.toLowerCase();
            if (
                lower.includes("://") ||
                lower.startsWith("file:") ||
                lower.startsWith("//") ||
                candidate.startsWith("/") ||
                /^[A-Za-z]:/.test(candidate) ||
                candidate.includes("..")
            ) {
                // Drop external / absolute / traversal texture references.
                continue;
            }
            const base = path.basename(candidate.replace(/\\/g, "/")).toLowerCase();
            const mapped = textureMapByBase.get(base);
            if (!mapped) {
                warnings.push(`Missing texture reference: ${base}`);
                continue;
            }
            output.push(`${tag} ${mapped}`);
            continue;
        }
        if (line.length > 512) {
            output.push(line.slice(0, 512));
        } else {
            output.push(line);
        }
    }
    return output.join("\n");
}

function rewriteObjMtlLines(objText, hasMtl) {
    const lines = [];
    for (const rawLine of objText.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (/^mtllib(\s|$)/i.test(trimmed)) {
            if (hasMtl) {
                lines.push("mtllib model.mtl");
            }
            continue;
        }
        lines.push(rawLine);
    }
    return lines.join("\n");
}

async function validateObjZip(filePath, outputDir, limits) {
    const maxUncompressedBytes = limits.maxUncompressedBytes;
    const maxTriangles = limits.maxTriangles;
    const maxTexturePixels = limits.maxTexturePixels;
    const maxJobTexturePixels = limits.maxJobTexturePixels;
    const maxEntries = limits.maxEntries || MODEL_ZIP_MAX_ENTRIES;

    const entries = await listZipEntries(filePath, {
        maxEntries,
        maxUncompressedBytes
    });
    if (!entries.length) {
        fail("model_empty_archive", "The ZIP archive contains no usable files.");
    }
    const extractDir = await fsp.mkdtemp(path.join(os.tmpdir(), "aae-zip-"));
    const tracker = { bytes: 0 };
    try {
        const zip = await openZip(filePath);
        const files = [];
        try {
            let index = 0;
            for (const item of entries) {
                index += 1;
                const dest = path.join(extractDir, `entry-${index}${item.ext}`);
                await extractZipEntry(zip, item.entry, dest, tracker, maxUncompressedBytes);
                const stat = await fsp.stat(dest);
                files.push({
                    path: item.path,
                    ext: item.ext,
                    tempPath: dest,
                    size: stat.size
                });
            }
        } finally {
            try { zip.close(); } catch { /* ignore */ }
        }

        const objFiles = files.filter((file) => file.ext === ".obj");
        if (objFiles.length === 0) {
            fail("model_missing_obj", "The ZIP archive must contain an .obj file.");
        }
        if (objFiles.length > 1) {
            fail("model_ambiguous_obj", "The ZIP archive must contain exactly one .obj file.");
        }
        const objFile = objFiles[0];
        const objText = await fsp.readFile(objFile.tempPath, "utf8");
        const geometry = parseObjGeometry(objText, maxTriangles);

        const warnings = [];
        const mtlFiles = files.filter((file) => file.ext === ".mtl");
        const objDir = path.posix.dirname(objFile.path);
        const referencedMtls = [];
        for (const rawLine of objText.split(/\r?\n/)) {
            const trimmed = rawLine.trim();
            if (/^mtllib(\s|$)/i.test(trimmed)) {
                const ref = trimmed.split(/\s+/).slice(1).join(" ");
                for (const token of ref.split(/\s+/).filter(Boolean)) {
                    if (token.includes("://") || token.startsWith("/") || token.includes("..")) {
                        warnings.push("Removed external or unsafe mtllib reference.");
                        continue;
                    }
                    const base = path.posix.basename(token.replace(/\\/g, "/")).toLowerCase();
                    referencedMtls.push(base);
                }
            }
        }
        const mtlByBase = new Map();
        for (const file of mtlFiles) {
            const base = path.posix.basename(file.path).toLowerCase();
            if (!mtlByBase.has(base)) {
                mtlByBase.set(base, file);
            }
        }
        let selectedMtl = null;
        for (const base of referencedMtls) {
            if (mtlByBase.has(base)) {
                selectedMtl = mtlByBase.get(base);
                break;
            }
        }
        if (!selectedMtl && referencedMtls.length) {
            warnings.push("Referenced MTL file was not found in the archive.");
        }
        if (!selectedMtl && mtlFiles.length === 1) {
            selectedMtl = mtlFiles[0];
        } else if (!selectedMtl && mtlFiles.length > 1) {
            warnings.push("Multiple MTL files were present; no material library was selected.");
        }

        await fsp.mkdir(outputDir, { recursive: true });
        const texturesDir = path.join(outputDir, "textures");
        await fsp.mkdir(texturesDir, { recursive: true });

        const imageFiles = files.filter((file) => file.ext !== ".obj" && file.ext !== ".mtl");
        const usedNames = new Set();
        const textureMapByBase = new Map();
        const textureMapByPath = new Map();
        let texturePixels = 0;
        let textures = 0;

        for (const imageFile of imageFiles) {
            const buffer = await fsp.readFile(imageFile.tempPath);
            const validated = await validateTextureBuffer(buffer, imageFile.ext, {
                maxTexturePixels,
                maxDimension: IMAGE_MAX_DIMENSION
            });
            texturePixels += validated.pixels;
            if (texturePixels > maxJobTexturePixels) {
                fail("model_texture_budget", "Textures exceed the per-job pixel budget.");
            }
            const safeName = sanitizeTextureName(imageFile.path, usedNames);
            await fsp.writeFile(path.join(texturesDir, safeName), validated.buffer);
            textures += 1;
            const rel = `textures/${safeName}`;
            const base = path.posix.basename(imageFile.path).toLowerCase();
            if (!textureMapByBase.has(base)) {
                textureMapByBase.set(base, rel);
            }
            textureMapByPath.set(imageFile.path.toLowerCase(), rel);
        }

        let mtlText = null;
        if (selectedMtl) {
            const rawMtl = await fsp.readFile(selectedMtl.tempPath, "utf8");
            mtlText = await sanitizeMtlText(rawMtl, textureMapByBase, warnings);
            await fsp.writeFile(path.join(outputDir, "model.mtl"), mtlText, "utf8");
        }

        const rewrittenObj = rewriteObjMtlLines(objText, Boolean(mtlText));
        await fsp.writeFile(path.join(outputDir, "model.obj"), rewrittenObj, "utf8");

        return {
            sourceFormat: "obj",
            triangles: geometry.triangles,
            vertices: geometry.vertices,
            meshes: 1,
            textures,
            bounds: geometry.bounds,
            warnings
        };
    } finally {
        await fsp.rm(extractDir, { recursive: true, force: true }).catch(() => {});
    }
}

function parseDataUri(uri) {
    const match = /^data:([a-zA-Z0-9.+/-]+)?(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(uri || ""));
    if (!match) {
        return null;
    }
    try {
        return {
            mime: (match[1] || "").toLowerCase(),
            buffer: Buffer.from(match[2].replace(/\s+/g, ""), "base64")
        };
    } catch {
        return null;
    }
}

function rejectExternalUri(uri, kind) {
    if (typeof uri !== "string" || !uri) {
        fail("model_external_uri", `Invalid ${kind} URI.`);
    }
    const lower = uri.trim().toLowerCase();
    if (
        lower.startsWith("http://") ||
        lower.startsWith("https://") ||
        lower.startsWith("file://") ||
        lower.startsWith("//") ||
        uri.includes("..") ||
        uri.startsWith("/") ||
        /^[A-Za-z]:/.test(uri)
    ) {
        fail("model_external_uri", `External ${kind} URIs are not allowed.`);
    }
}

function readAccessorFloats(json, binChunk, accessor, bufferViews, buffers) {
    const viewIndex = accessor.bufferView;
    if (viewIndex === undefined || viewIndex === null) {
        return null;
    }
    const view = bufferViews[viewIndex];
    if (!view) {
        fail("model_invalid_glb", "Accessor references a missing bufferView.");
    }
    const buffer = buffers[view.buffer];
    if (!buffer) {
        fail("model_invalid_glb", "BufferView references a missing buffer.");
    }
    const compType = Number(accessor.componentType);
    const type = String(accessor.type || "");
    const components = type === "VEC3" ? 3 : type === "VEC2" ? 2 : type === "VEC4" ? 4 : type === "SCALAR" ? 1 : 0;
    const count = Number(accessor.count) || 0;
    if (!components || count <= 0) {
        fail("model_invalid_geometry", "Accessor has an invalid type or count.");
    }
    const compSize = compType === 5126 ? 4 : compType === 5125 || compType === 5124 ? 4 : compType === 5123 || compType === 5122 ? 2 : 1;
    const stride = Number(view.byteStride) || components * compSize;
    const baseOffset = (Number(view.byteOffset) || 0) + (Number(accessor.byteOffset) || 0);
    const required = baseOffset + (count - 1) * stride + components * compSize;
    const viewEnd = (Number(view.byteOffset) || 0) + (Number(view.byteLength) || 0);
    if (baseOffset < (Number(view.byteOffset) || 0) || required > viewEnd) {
        fail("model_invalid_glb", "Accessor reads outside its bufferView.");
    }
    if (buffer.uri) {
        // Data-URI buffers are not decoded into binChunk here; bounds still use min/max.
        return null;
    }
    if (compType !== 5126) {
        return null;
    }
    if (!binChunk || required > binChunk.length) {
        fail("model_invalid_glb", "Accessor reads outside the binary chunk.");
    }
    const values = new Float32Array(count * components);
    const dv = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
    for (let i = 0; i < count; i += 1) {
        const offset = baseOffset + i * stride;
        for (let c = 0; c < components; c += 1) {
            const value = dv.getFloat32(offset + c * 4, true);
            if (!Number.isFinite(value)) {
                fail("model_invalid_geometry", "GLB contains NaN or Infinity coordinates.");
            }
            values[i * components + c] = value;
        }
    }
    return { values, components, count };
}

async function validateGlb(filePath, outputDir, limits) {
    const buffer = await fsp.readFile(filePath);
    const maxTriangles = limits.maxTriangles;
    const maxTexturePixels = limits.maxTexturePixels;
    const maxJobTexturePixels = limits.maxJobTexturePixels;

    if (buffer.length < 20) {
        fail("model_invalid_glb", "GLB file is too small.");
    }
    if (buffer.readUInt32LE(0) !== 0x46546c67) {
        fail("model_invalid_glb", "GLB magic header is invalid.");
    }
    if (buffer.readUInt32LE(4) !== 2) {
        fail("model_invalid_glb", "Only glTF 2.0 binary (.glb) is supported.");
    }
    const totalLength = buffer.readUInt32LE(8);
    if (totalLength !== buffer.length) {
        fail("model_invalid_glb", "GLB length header does not match file size.");
    }

    let offset = 12;
    let jsonChunk = null;
    let binChunk = null;
    let chunkIndex = 0;
    while (offset < buffer.length) {
        if (offset + 8 > buffer.length) {
            fail("model_invalid_glb", "GLB chunk header is truncated.");
        }
        const chunkLength = buffer.readUInt32LE(offset);
        const chunkType = buffer.readUInt32LE(offset + 4);
        const dataStart = offset + 8;
        const dataEnd = dataStart + chunkLength;
        if (dataEnd > buffer.length) {
            fail("model_invalid_glb", "GLB chunk extends past end of file.");
        }
        const data = buffer.subarray(dataStart, dataEnd);
        if (chunkIndex === 0) {
            if (chunkType !== 0x4e4f534a) {
                fail("model_invalid_glb", "GLB first chunk must be JSON.");
            }
            if (chunkLength > MODEL_GLB_MAX_JSON_BYTES) {
                fail("model_glb_json_too_large", "GLB JSON chunk exceeds the size cap.");
            }
            jsonChunk = data;
        } else if (chunkType === 0x004e4942) {
            if (binChunk) {
                fail("model_invalid_glb", "GLB contains multiple binary chunks.");
            }
            binChunk = data;
        } else {
            fail("model_invalid_glb", "GLB contains an unsupported chunk type.");
        }
        chunkIndex += 1;
        offset = dataEnd;
    }
    if (!jsonChunk) {
        fail("model_invalid_glb", "GLB is missing its JSON chunk.");
    }
    let json;
    try {
        json = JSON.parse(jsonChunk.toString("utf8"));
    } catch {
        fail("model_invalid_glb", "GLB JSON chunk is not valid JSON.");
    }
    if (!json || typeof json !== "object" || Array.isArray(json)) {
        fail("model_invalid_glb", "GLB JSON root must be an object.");
    }
    if (!json.asset || typeof json.asset.version !== "string" || !json.asset.version.startsWith("2")) {
        fail("model_invalid_glb", "GLB asset.version must be 2.x.");
    }

    const buffers = Array.isArray(json.buffers) ? json.buffers : [];
    const bufferViews = Array.isArray(json.bufferViews) ? json.bufferViews : [];
    const accessors = Array.isArray(json.accessors) ? json.accessors : [];

    let decodedBufferSizes = [];
    for (let i = 0; i < buffers.length; i += 1) {
        const entry = buffers[i];
        if (!entry || typeof entry !== "object") {
            fail("model_invalid_glb", "GLB buffer entry is invalid.");
        }
        const byteLength = Number(entry.byteLength) || 0;
        if (byteLength <= 0) {
            fail("model_invalid_glb", "GLB buffer has an invalid byteLength.");
        }
        if (entry.uri !== undefined) {
            rejectExternalUri(entry.uri, "buffer");
            const parsed = parseDataUri(entry.uri);
            if (!parsed || parsed.mime !== "application/octet-stream") {
                fail("model_external_uri", "Buffer URI must be an embedded GLB buffer or application/octet-stream data URI.");
            }
            decodedBufferSizes.push(parsed.buffer.length);
            if (parsed.buffer.length < byteLength) {
                fail("model_invalid_glb", "Buffer byteLength exceeds decoded data.");
            }
        } else {
            if (i !== 0 || !binChunk) {
                fail("model_invalid_glb", "Embedded buffer requires the GLB binary chunk.");
            }
            if (byteLength > binChunk.length) {
                fail("model_invalid_glb", "Buffer byteLength exceeds the binary chunk.");
            }
            decodedBufferSizes.push(binChunk.length);
        }
    }

    for (const view of bufferViews) {
        if (!view || typeof view !== "object") {
            fail("model_invalid_glb", "GLB bufferView entry is invalid.");
        }
        const bufferIndex = Number(view.buffer);
        if (!Number.isInteger(bufferIndex) || bufferIndex < 0 || bufferIndex >= buffers.length) {
            fail("model_invalid_glb", "BufferView references a missing buffer.");
        }
        const byteOffset = Number(view.byteOffset) || 0;
        const byteLength = Number(view.byteLength) || 0;
        if (byteOffset < 0 || byteLength <= 0 || byteOffset + byteLength > decodedBufferSizes[bufferIndex]) {
            fail("model_invalid_glb", "BufferView extends outside its buffer.");
        }
    }

    const images = Array.isArray(json.images) ? json.images : [];
    let texturePixels = 0;
    for (const image of images) {
        if (!image || typeof image !== "object") {
            fail("model_invalid_glb", "GLB image entry is invalid.");
        }
        let imageBuffer = null;
        if (image.uri !== undefined) {
            rejectExternalUri(image.uri, "image");
            const parsed = parseDataUri(image.uri);
            if (!parsed || !["image/png", "image/jpeg", "image/webp"].includes(parsed.mime)) {
                fail(
                    "model_external_uri",
                    "Image URIs must be embedded data:image/(png|jpeg|webp) URIs."
                );
            }
            imageBuffer = parsed.buffer;
        } else if (image.bufferView !== undefined) {
            const view = bufferViews[Number(image.bufferView)];
            if (!view) {
                fail("model_invalid_glb", "Image references a missing bufferView.");
            }
            const bufferIndex = Number(view.buffer);
            if (buffers[bufferIndex] && buffers[bufferIndex].uri) {
                const parsed = parseDataUri(buffers[bufferIndex].uri);
                imageBuffer = parsed
                    ? parsed.buffer.subarray(Number(view.byteOffset) || 0, (Number(view.byteOffset) || 0) + Number(view.byteLength))
                    : null;
            } else {
                const start = Number(view.byteOffset) || 0;
                imageBuffer = binChunk
                    ? binChunk.subarray(start, start + Number(view.byteLength))
                    : null;
            }
            if (!imageBuffer) {
                fail("model_invalid_glb", "Image buffer could not be read.");
            }
        } else {
            fail("model_invalid_glb", "Image has neither a URI nor a bufferView.");
        }
        if (looksLikeSvg(imageBuffer)) {
            fail("model_invalid_texture", "SVG textures are not allowed.");
        }
        const detected = detectImageFormat(imageBuffer);
        if (!detected) {
            fail("model_invalid_texture", "Embedded texture must be PNG, JPEG, or WebP.");
        }
        let metadata;
        try {
            metadata = await sharp(imageBuffer, {
                failOn: "error",
                limitInputPixels: false,
                animated: false
            }).metadata();
        } catch {
            fail("model_invalid_texture", "Embedded texture could not be decoded.");
        }
        const width = Number(metadata && metadata.width) || 0;
        const height = Number(metadata && metadata.height) || 0;
        if (
            width <= 0 ||
            height <= 0 ||
            width > IMAGE_MAX_DIMENSION ||
            height > IMAGE_MAX_DIMENSION ||
            width * height > maxTexturePixels
        ) {
            fail("model_invalid_texture", "Embedded texture dimensions exceed the pixel budget.");
        }
        texturePixels += width * height;
        if (texturePixels > maxJobTexturePixels) {
            fail("model_texture_budget", "Textures exceed the per-job pixel budget.");
        }
    }

    const meshes = Array.isArray(json.meshes) ? json.meshes : [];
    if (!meshes.length) {
        fail("model_empty_geometry", "GLB contains no meshes.");
    }
    const bounds = {
        min: [Infinity, Infinity, Infinity],
        max: [-Infinity, -Infinity, -Infinity]
    };
    let vertices = 0;
    let triangles = 0;
    let primitiveCount = 0;
    for (const mesh of meshes) {
        const primitives = Array.isArray(mesh && mesh.primitives) ? mesh.primitives : [];
        if (!primitives.length) {
            fail("model_empty_geometry", "GLB mesh contains no primitives.");
        }
        for (const primitive of primitives) {
            if (!primitive || typeof primitive !== "object") {
                fail("model_invalid_glb", "GLB primitive is invalid.");
            }
            primitiveCount += 1;
            const positionIndex = primitive.attributes && primitive.attributes.POSITION;
            const positionAccessor = accessors[Number(positionIndex)];
            if (!positionAccessor || typeof positionAccessor !== "object") {
                fail("model_empty_geometry", "GLB primitive has no POSITION accessor.");
            }
            if (positionAccessor.type !== "VEC3") {
                fail("model_invalid_geometry", "POSITION accessor must be VEC3.");
            }
            const positionCount = Number(positionAccessor.count) || 0;
            if (positionCount <= 0) {
                fail("model_empty_geometry", "POSITION accessor is empty.");
            }
            vertices += positionCount;
            const decoded = readAccessorFloats(json, binChunk, positionAccessor, bufferViews, buffers);
            if (decoded) {
                for (let i = 0; i < decoded.count; i += 1) {
                    for (let c = 0; c < 3; c += 1) {
                        const value = decoded.values[i * 3 + c];
                        bounds.min[c] = Math.min(bounds.min[c], value);
                        bounds.max[c] = Math.max(bounds.max[c], value);
                    }
                }
            } else {
                const min = positionAccessor.min;
                const max = positionAccessor.max;
                if (
                    !Array.isArray(min) || !Array.isArray(max) ||
                    min.length < 3 || max.length < 3 ||
                    min.slice(0, 3).some((v) => !Number.isFinite(Number(v))) ||
                    max.slice(0, 3).some((v) => !Number.isFinite(Number(v)))
                ) {
                    fail("model_invalid_geometry", "GLB POSITION bounds are missing or non-finite.");
                }
                for (let c = 0; c < 3; c += 1) {
                    bounds.min[c] = Math.min(bounds.min[c], Number(min[c]));
                    bounds.max[c] = Math.max(bounds.max[c], Number(max[c]));
                }
            }

            const mode = primitive.mode === undefined ? 4 : Number(primitive.mode);
            let indexCount = positionCount;
            if (primitive.indices !== undefined) {
                const indexAccessor = accessors[Number(primitive.indices)];
                if (!indexAccessor || typeof indexAccessor !== "object") {
                    fail("model_invalid_geometry", "GLB primitive references a missing index accessor.");
                }
                indexCount = Number(indexAccessor.count) || 0;
                if (indexCount <= 0) {
                    fail("model_empty_geometry", "Index accessor is empty.");
                }
                readAccessorFloats(json, binChunk, indexAccessor, bufferViews, buffers);
            }
            let primTriangles = 0;
            if (mode === 4) {
                if (indexCount < 3) {
                    fail("model_empty_geometry", "GLB triangle primitive has fewer than 3 vertices.");
                }
                primTriangles = Math.floor(indexCount / 3);
            } else if (mode === 5 || mode === 6) {
                primTriangles = Math.max(0, indexCount - 2);
            } else {
                primTriangles = 0;
            }
            triangles += primTriangles;
            if (triangles > maxTriangles) {
                fail(
                    "model_too_many_triangles",
                    `Model exceeds the ${maxTriangles} triangle budget.`
                );
            }
        }
    }
    if (triangles <= 0) {
        fail("model_empty_geometry", "GLB contains no usable triangles.");
    }
    if (bounds.min.some((v) => !Number.isFinite(v)) || bounds.max.some((v) => !Number.isFinite(v))) {
        fail("model_invalid_geometry", "GLB bounds are not finite.");
    }

    await fsp.mkdir(outputDir, { recursive: true });
    await fsp.writeFile(path.join(outputDir, "source.glb"), buffer);

    return {
        sourceFormat: "glb",
        triangles,
        vertices,
        meshes: meshes.length,
        primitives: primitiveCount,
        textures: images.length,
        bounds,
        warnings: []
    };
}

async function validateModelUpload(job) {
    const inputPath = job.inputPath;
    const filename = String(job.filename || "");
    const outputDir = job.outputDir;
    const limits = {
        maxBytes: Number(job.maxBytes) || 15728640,
        maxUncompressedBytes: Number(job.maxUncompressedBytes) || 52428800,
        maxTriangles: Number(job.maxTriangles) || 100000,
        maxTexturePixels: Number(job.maxTexturePixels) || DEFAULT_TEXTURE_MAX_PIXELS,
        maxJobTexturePixels: Number(job.maxJobTexturePixels) || DEFAULT_JOB_TEXTURE_MAX_PIXELS,
        maxEntries: Number(job.maxEntries) || MODEL_ZIP_MAX_ENTRIES
    };

    let stat;
    try {
        stat = await fsp.stat(inputPath);
    } catch {
        fail("model_missing_file", "Uploaded model file is missing.");
    }
    if (stat.size <= 0) {
        fail("model_empty_file", "Uploaded model file is empty.");
    }
    if (stat.size > limits.maxBytes) {
        fail("model_too_large", "Uploaded model exceeds the maximum compressed size.");
    }

    const ext = path.extname(filename).toLowerCase();
    if (ext !== ".zip" && ext !== ".glb") {
        fail("model_invalid_format", "Model uploads must be .zip (OBJ/MTL/textures) or .glb.");
    }
    const head = Buffer.alloc(12);
    const fd = await fsp.open(inputPath, "r");
    try {
        await fd.read(head, 0, 12, 0);
    } finally {
        await fd.close();
    }
    const isGlbMagic = head.readUInt32LE(0) === 0x46546c67;
    if (ext === ".glb" && !isGlbMagic) {
        fail("model_invalid_glb", "File extension .glb does not match GLB magic bytes.");
    }
    if (ext === ".zip" && isGlbMagic) {
        fail("model_invalid_zip", "File extension .zip does not match GLB magic bytes.");
    }

    await fsp.mkdir(outputDir, { recursive: true });
    try {
        const inputBuffer = await fsp.readFile(inputPath);
        const sha256 = sha256Hex(inputBuffer);
        const result = ext === ".zip"
            ? await validateObjZip(inputPath, outputDir, limits)
            : await validateGlb(inputPath, outputDir, limits);
        const manifest = {
            ...result,
            sha256,
            fileSizeBytes: stat.size,
            warnings: Array.isArray(result.warnings) ? result.warnings : []
        };
        await fsp.writeFile(
            path.join(outputDir, "manifest.json"),
            JSON.stringify(manifest, null, 2),
            "utf8"
        );
        return manifest;
    } catch (error) {
        await fsp.rm(outputDir, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
}

async function runValidationJob(job) {
    if (!job || typeof job !== "object") {
        fail("validation_invalid_job", "Invalid validation job.");
    }
    if (job.kind === "image") {
        const result = await validateImageFile(job.inputPath, {
            maxBytes: job.maxBytes,
            maxDimension: job.maxDimension,
            maxPixels: job.maxPixels,
            resizeMax: job.resizeMax,
            filename: job.filename,
            mimetype: job.mimetype,
            label: job.label || "image"
        });
        return result;
    }
    if (job.kind === "model") {
        return validateModelUpload(job);
    }
    fail("validation_invalid_job", "Unknown validation job kind.");
}

function serializeError(error) {
    return {
        name: error && error.name ? error.name : "Error",
        message: error && error.message ? error.message : String(error),
        code: error && error.code ? error.code : "validation_failed",
        errors: error && Array.isArray(error.errors) ? error.errors : undefined
    };
}

function deserializeError(info) {
    const error = new ValidationError(
        (info && info.code) || "validation_failed",
        (info && info.message) || "Validation failed",
        info && Array.isArray(info.errors) ? info.errors : undefined
    );
    if (info && info.name) {
        error.name = info.name;
    }
    return error;
}

/**
 * Run a validation job in a dedicated worker thread. Worker env is empty on
 * purpose: validation limits travel in the job payload and no server secrets
 * (DB_*, SESSION_*, STORAGE_*, etc.) reach the worker.
 */
function validateInWorker(job, options = {}) {
    const { Worker } = require("worker_threads");
    const workerPath = path.join(__dirname, "worker", "upload-worker.js");
    const timeoutMs = Number(options.timeoutMs) || 60000;
    return new Promise((resolve, reject) => {
        let settled = false;
        const worker = new Worker(workerPath, {
            workerData: job,
            env: {}
        });
        const finish = (error, result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            worker.terminate().catch(() => {});
            if (error) reject(error);
            else resolve(result);
        };
        const timer = setTimeout(() => {
            finish(new ValidationError("validation_timeout", "Upload validation timed out."));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        worker.on("message", (message) => {
            if (!message || typeof message !== "object") {
                finish(new ValidationError("validation_failed", "Validation worker returned an invalid response."));
                return;
            }
            if (!message.ok) {
                finish(deserializeError(message.error));
                return;
            }
            const result = message.result || {};
            if (result.buffer && !Buffer.isBuffer(result.buffer)) {
                result.buffer = Buffer.from(result.buffer);
            }
            finish(null, result);
        });
        worker.on("error", (error) => {
            finish(new ValidationError("validation_failed", error && error.message ? error.message : "Validation worker failed."));
        });
        worker.on("exit", (code) => {
            if (!settled) {
                finish(new ValidationError("validation_failed", `Validation worker exited (${code}).`));
            }
        });
    });
}

module.exports = {
    ValidationError,
    IMAGE_MAX_DIMENSION,
    IMAGE_MAX_PIXELS,
    MODEL_ZIP_MAX_ENTRIES,
    MODEL_GLB_MAX_JSON_BYTES,
    detectImageFormat,
    looksLikeSvg,
    validateImageBuffer,
    validateImageFile,
    validateModelUpload,
    validateTextureBuffer,
    runValidationJob,
    validateInWorker,
    serializeError,
    deserializeError
};
