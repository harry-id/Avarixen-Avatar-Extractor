"use strict";

// Stage 1 Roblox Converter API:
//   POST   /api/converter/inspect       multipart .rbxl/.rbxlx/.rbxm/.rbxmx
//   POST   /api/converter/export        { jobId, filters, options } -> file
//   DELETE /api/converter/:jobId        discard staged job early
//
// Guest-accessible with a dedicated per-IP limiter, optional session support,
// and all parsing/conversion executed inside an isolated worker thread.

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const Busboy = require("busboy");
const { getLang, t } = require("./i18n");
const { resolveConverterConfig, parsePositiveNumber } = require("./config");
const { createFixedWindowLimiter } = require("./rate-limit");
const { createStorage, CONVERTER_JOB_ID_RE, pathExists } = require("./storage");
const { parseCookies, isAllowedOrigin } = require("./auth");
const { ConverterError, extensionOf, fileFormatFromName } = require("./roblox-converter-core");

const CONVERTER_WORKER_ENV_ALLOWLIST = Object.freeze([]);
const CONVERTER_MAX_JOB_ID_LENGTH = 64;

function buildConverterWorkerEnv() {
    // Deliberately empty: limits and paths are passed via workerData.
    const env = {};
    for (const key of CONVERTER_WORKER_ENV_ALLOWLIST) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    return env;
}

function serializeConverterError(error) {
    return {
        name: error && error.name ? error.name : "Error",
        code: error && error.code ? error.code : "converter_failed",
        message: error && error.message ? error.message : String(error),
        status: error && Number.isFinite(error.status) ? error.status : undefined,
        details: error && error.details ? error.details : undefined
    };
}

function deserializeConverterError(info) {
    const error = new ConverterError(
        (info && info.code) || "converter_failed",
        (info && info.message) || "Conversion failed.",
        { status: (info && info.status) || 400, details: info && info.details }
    );
    if (info && info.name) error.name = info.name;
    return error;
}

function converterErrorStatus(error) {
    if (error && Number.isFinite(error.status)) return error.status;
    const code = String((error && error.code) || "");
    if (code === "converter_too_large") return 413;
    if (code === "converter_too_many_triangles") return 422;
    if (code === "converter_job_not_found") return 404;
    if (code === "converter_job_expired") return 410;
    if (code === "converter_timeout") return 504;
    return 400;
}

function converterErrorMessage(lang, error) {
    const code = String((error && error.code) || "converter_failed");
    const key = code.startsWith("converter_")
        ? `converter.${code.slice("converter_".length)}`
        : "converter.failed";
    const translated = t(lang, key);
    if (translated && translated !== key) return translated;
    return (error && error.message) || t(lang, "converter.failed");
}

function runConverterInWorker(job, options = {}) {
    const { Worker } = require("worker_threads");
    const workerPath = path.join(__dirname, "worker", "roblox-converter-worker.js");
    const timeoutMs = Number(options.timeoutMs) || 30000;
    return new Promise((resolve, reject) => {
        let settled = false;
        const worker = new Worker(workerPath, {
            workerData: job,
            env: buildConverterWorkerEnv()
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
            finish(new ConverterError("converter_timeout", "Conversion timed out.", { status: 504 }));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        worker.on("message", (message) => {
            if (!message || typeof message !== "object") {
                finish(new ConverterError("converter_failed", "Converter worker returned an invalid response.", { status: 500 }));
                return;
            }
            if (!message.ok) {
                finish(deserializeConverterError(message.error));
                return;
            }
            finish(null, message.result || {});
        });
        worker.on("error", (error) => {
            finish(new ConverterError(
                "converter_failed",
                error && error.message ? error.message : "Converter worker failed.",
                { status: 500 }
            ));
        });
        worker.on("exit", (code) => {
            if (!settled) {
                finish(new ConverterError("converter_failed", `Converter worker exited (${code}).`, { status: 500 }));
            }
        });
    });
}

async function resolveOptionalUser(req, repository, config, now) {
    try {
        if (!repository || !config || !config.available) return null;
        const cookies = parseCookies(req.headers && req.headers.cookie);
        const rawToken = cookies[config.sessionCookieName || "aae_session"];
        if (!rawToken) return null;
        const sessionId = crypto.createHash("sha256").update(String(rawToken)).digest("hex");
        const found = await repository.findSessionWithUser(sessionId);
        if (!found || !found.session || !found.user) return null;
        const expiresAt = new Date(found.session.expiresAt).getTime();
        if (!Number.isFinite(expiresAt) || expiresAt <= now().getTime()) return null;
        if (found.user.status !== "active") return null;
        return found.user;
    } catch {
        return null;
    }
}

async function parseSingleMultipartFile(req, { storage, maxFileBytes }) {
    if (!req.is("multipart/form-data")) {
        throw new ConverterError("converter_invalid_content_type", "Upload must use multipart/form-data.", { status: 415 });
    }
    await storage.ensureDirs();
    const tempPath = storage.tmpFile("converter-upload");
    let file = null;
    let parseError = null;
    let writePromise = null;
    try {
        await new Promise((resolve, reject) => {
            let finished = false;
            const finish = (error) => {
                if (finished) return;
                finished = true;
                if (error) reject(error);
                else resolve();
            };
            let busboy;
            try {
                busboy = Busboy({
                    headers: req.headers,
                    defParamCharset: "utf8",
                    limits: {
                        fileSize: maxFileBytes,
                        files: 1,
                        fields: 0,
                        parts: 2
                    }
                });
            } catch {
                finish(new ConverterError("converter_invalid_multipart", "Invalid multipart request."));
                return;
            }
            busboy.on("field", () => {
                parseError = new ConverterError("converter_invalid_request", "Unexpected form field.");
            });
            busboy.on("file", (name, stream, info) => {
                if (name !== "file" || file) {
                    parseError = new ConverterError("converter_invalid_request", "Unexpected file field.");
                    stream.resume();
                    return;
                }
                const out = fs.createWriteStream(tempPath);
                let size = 0;
                let truncated = false;
                stream.on("data", (chunk) => {
                    size += chunk.length;
                });
                stream.on("limit", () => {
                    truncated = true;
                });
                stream.on("error", () => {
                    out.destroy();
                    parseError = new ConverterError("converter_invalid_multipart", "Invalid multipart file stream.");
                });
                out.on("error", () => {
                    parseError = new ConverterError("converter_failed", "Could not write uploaded file.", { status: 500 });
                });
                out.on("finish", () => {
                    if (truncated) {
                        parseError = new ConverterError("converter_too_large", "File exceeds the converter upload size limit.", { status: 413 });
                    } else {
                        file = {
                            path: tempPath,
                            filename: info && info.filename ? String(info.filename) : "",
                            mimetype: info && info.mimeType ? String(info.mimeType) : "",
                            size
                        };
                    }
                });
                stream.pipe(out);
                writePromise = new Promise((resolveWrite) => {
                    out.on("finish", resolveWrite);
                    out.on("error", resolveWrite);
                    out.on("close", resolveWrite);
                });
            });
            busboy.on("filesLimit", () => {
                parseError = new ConverterError("converter_invalid_request", "Only one file is allowed.");
            });
            busboy.on("fieldsLimit", () => {
                parseError = new ConverterError("converter_invalid_request", "Unexpected form fields.");
            });
            busboy.on("partsLimit", () => {
                parseError = new ConverterError("converter_invalid_request", "Too many multipart parts.");
            });
            busboy.on("error", () => {
                finish(new ConverterError("converter_invalid_multipart", "Invalid multipart request."));
            });
            req.on("aborted", () => {
                finish(new ConverterError("converter_invalid_multipart", "Upload aborted."));
            });
            busboy.on("close", () => {
                Promise.resolve(writePromise)
                    .then(() => {
                        if (parseError) finish(parseError);
                        else finish();
                    })
                    .catch(() => finish(parseError || new ConverterError("converter_failed", "Upload failed.", { status: 500 })));
            });
            req.pipe(busboy);
        });
        if (!file) {
            throw new ConverterError("converter_file_missing", "Choose a Roblox file to upload.", { status: 400 });
        }
        return { file, tempPath };
    } catch (error) {
        await fsp.rm(tempPath, { force: true }).catch(() => {});
        throw error;
    }
}

function createConverterService(options = {}) {
    const converterConfig = options.converterConfig || resolveConverterConfig(process.env);
    const storage = options.storage || createStorage(options.storageConfig || {});
    const now = typeof options.now === "function" ? options.now : () => new Date();
    const log = typeof options.log === "function" ? options.log : () => {};
    const jobTimers = new Map();
    let maintenanceTimer = null;

    const limitsForWorker = () => ({
        maxDecompressedBytes: converterConfig.maxDecompressedBytes,
        maxInstances: converterConfig.maxInstances,
        maxOutputTriangles: converterConfig.maxOutputTriangles,
        maxTreeNodes: converterConfig.maxTreeNodes,
        maxTreeDepth: converterConfig.maxTreeDepth
    });

    function clearJobTimer(jobId) {
        const timer = jobTimers.get(jobId);
        if (timer) {
            clearTimeout(timer);
            jobTimers.delete(jobId);
        }
    }

    function scheduleJobCleanup(jobId, expiresAtMs) {
        clearJobTimer(jobId);
        const delay = Math.max(0, Number(expiresAtMs) - now().getTime());
        const timer = setTimeout(() => {
            jobTimers.delete(jobId);
            storage.removePath(storage.converterJobDir(jobId)).catch(() => {});
        }, Math.min(delay, 2 ** 31 - 1));
        if (typeof timer.unref === "function") timer.unref();
        jobTimers.set(jobId, timer);
    }

    async function discardJob(jobId) {
        if (typeof jobId !== "string" || !CONVERTER_JOB_ID_RE.test(jobId)) {
            throw new ConverterError("converter_invalid_job_id", "Invalid conversion job ID.", { status: 400 });
        }
        clearJobTimer(jobId);
        const jobDir = storage.converterJobDir(jobId);
        const existed = await pathExists(jobDir);
        if (existed) {
            await storage.removePath(jobDir);
        }
        return { discarded: existed };
    }

    async function pruneExpiredJobs() {
        let removed = 0;
        let entries;
        try {
            entries = await fsp.readdir(storage.dirs.converter, { withFileTypes: true });
        } catch {
            return 0;
        }
        const nowMs = now().getTime();
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const jobId = entry.name;
            if (!CONVERTER_JOB_ID_RE.test(jobId)) continue;
            const jobDir = storage.converterJobDir(jobId);
            let expired = false;
            try {
                const raw = await fsp.readFile(path.join(jobDir, "session.json"), "utf8");
                const session = JSON.parse(raw);
                if (session && Number.isFinite(Number(session.expiresAt))) {
                    expired = nowMs > Number(session.expiresAt);
                } else {
                    const stat = await fsp.lstat(jobDir);
                    expired = nowMs - stat.mtimeMs > converterConfig.jobTtlMs;
                }
            } catch {
                try {
                    const stat = await fsp.lstat(jobDir);
                    expired = nowMs - stat.mtimeMs > converterConfig.jobTtlMs;
                } catch {
                    expired = false;
                }
            }
            if (expired) {
                clearJobTimer(jobId);
                await storage.removePath(jobDir).catch(() => {});
                removed += 1;
            }
        }
        return removed;
    }

    function startMaintenance() {
        if (maintenanceTimer) return;
        pruneExpiredJobs().catch(() => {});
        maintenanceTimer = setInterval(() => {
            pruneExpiredJobs().catch(() => {});
        }, 60_000);
        if (typeof maintenanceTimer.unref === "function") maintenanceTimer.unref();
    }

    function stopMaintenance() {
        if (maintenanceTimer) {
            clearInterval(maintenanceTimer);
            maintenanceTimer = null;
        }
        for (const timer of jobTimers.values()) clearTimeout(timer);
        jobTimers.clear();
    }

    async function inspect(req, res) {
        const lang = getLang(req);
        let parsed = null;
        let jobDir = null;
        try {
            parsed = await parseSingleMultipartFile(req, {
                storage,
                maxFileBytes: converterConfig.uploadMaxBytes
            });
            const file = parsed.file;
            if (!file || !file.size) {
                throw new ConverterError("converter_empty_file", "File is empty.", { status: 400 });
            }
            if (file.size > converterConfig.uploadMaxBytes) {
                throw new ConverterError("converter_too_large", "File exceeds the converter upload size limit.", { status: 413 });
            }
            const extension = extensionOf(file.filename);
            const fileFormat = fileFormatFromName(file.filename);
            if (!fileFormat) {
                throw new ConverterError("converter_invalid_type", "Unsupported file extension.", { status: 400 });
            }
            const jobId = crypto.randomBytes(18).toString("base64url");
            jobDir = storage.converterJobDir(jobId);
            await fsp.mkdir(jobDir, { recursive: true });
            const expiresAtMs = now().getTime() + converterConfig.jobTtlMs;
            const result = await runConverterInWorker({
                action: "inspect",
                inputPath: file.path,
                jobDir,
                fileName: file.filename,
                extension,
                expiresAt: expiresAtMs,
                limits: limitsForWorker()
            }, { timeoutMs: converterConfig.workerTimeoutMs });
            scheduleJobCleanup(jobId, expiresAtMs);
            return res.json({
                success: true,
                jobId,
                fileName: file.filename,
                fileFormat: result.fileFormat || fileFormat,
                totalInstances: result.totalInstances,
                classCounts: result.classCounts,
                tree: result.tree,
                skippedSummary: result.skippedSummary,
                expiresAt: new Date(expiresAtMs).toISOString(),
                treeTruncated: Boolean(result.treeTruncated)
            });
        } catch (error) {
            if (jobDir) await storage.removePath(jobDir).catch(() => {});
            if (error instanceof ConverterError) {
                return res.status(converterErrorStatus(error)).json({
                    success: false,
                    code: error.code,
                    message: converterErrorMessage(lang, error)
                });
            }
            log("[converter] inspect failed:", error && error.message);
            return res.status(500).json({
                success: false,
                code: "converter_failed",
                message: t(lang, "converter.failed")
            });
        } finally {
            if (parsed) await fsp.rm(parsed.tempPath, { force: true }).catch(() => {});
        }
    }

    async function exportJob(req, res) {
        const lang = getLang(req);
        try {
            const body = req.body && typeof req.body === "object" ? req.body : {};
            const jobId = String(body.jobId || "").trim();
            if (!jobId || jobId.length > CONVERTER_MAX_JOB_ID_LENGTH || !CONVERTER_JOB_ID_RE.test(jobId)) {
                throw new ConverterError("converter_invalid_job_id", "Invalid conversion job ID.", { status: 400 });
            }
            const jobDir = storage.converterJobDir(jobId);
            const sessionPath = path.join(jobDir, "session.json");
            let session;
            try {
                session = JSON.parse(await fsp.readFile(sessionPath, "utf8"));
            } catch {
                throw new ConverterError("converter_job_not_found", "Conversion job was not found.", { status: 404 });
            }
            if (session && session.expiresAt && now().getTime() > Number(session.expiresAt)) {
                clearJobTimer(jobId);
                await storage.removePath(jobDir).catch(() => {});
                throw new ConverterError("converter_job_expired", "Conversion job expired.", { status: 410 });
            }
            const result = await runConverterInWorker({
                action: "export",
                jobDir,
                filters: body.filters || {},
                options: body.options || {},
                limits: limitsForWorker()
            }, { timeoutMs: converterConfig.workerTimeoutMs });
            if (result.dryRun) {
                return res.json({
                    success: true,
                    dryRun: true,
                    summary: result.summary,
                    report: result.report
                });
            }
            const outputFile = String(result.outputFile || "");
            if (!["output.zip", "output.obj"].includes(outputFile)) {
                throw new ConverterError("converter_failed", "Invalid converter output.", { status: 500 });
            }
            const outputPath = storage.converterFilePath(jobId, outputFile);
            if (!(await pathExists(outputPath))) {
                throw new ConverterError("converter_failed", "Converter output was not found.", { status: 500 });
            }
            res.setHeader("X-Content-Type-Options", "nosniff");
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Content-Type", result.contentType || "application/octet-stream");
            res.setHeader("Content-Disposition", `attachment; filename="${result.downloadName}"`);
            const stat = await fsp.stat(outputPath);
            res.setHeader("Content-Length", String(stat.size));
            const stream = fs.createReadStream(outputPath);
            stream.on("error", (error) => {
                log("[converter] stream failed:", error && error.message);
                if (!res.headersSent) {
                    res.status(500).json({
                        success: false,
                        code: "converter_failed",
                        message: t(lang, "converter.failed")
                    });
                } else {
                    res.destroy();
                }
            });
            stream.pipe(res);
            return undefined;
        } catch (error) {
            if (res.headersSent) {
                res.destroy();
                return undefined;
            }
            if (error instanceof ConverterError) {
                return res.status(converterErrorStatus(error)).json({
                    success: false,
                    code: error.code,
                    message: converterErrorMessage(lang, error)
                });
            }
            log("[converter] export failed:", error && error.message);
            return res.status(500).json({
                success: false,
                code: "converter_failed",
                message: t(lang, "converter.failed")
            });
        }
    }

    async function discard(req, res) {
        const lang = getLang(req);
        try {
            const result = await discardJob(req.params.jobId);
            return res.json({ success: true, discarded: result.discarded });
        } catch (error) {
            if (error instanceof ConverterError) {
                return res.status(converterErrorStatus(error)).json({
                    success: false,
                    code: error.code,
                    message: converterErrorMessage(lang, error)
                });
            }
            log("[converter] discard failed:", error && error.message);
            return res.status(500).json({
                success: false,
                code: "converter_failed",
                message: t(lang, "converter.failed")
            });
        }
    }

    return {
        config: converterConfig,
        storage,
        inspect,
        exportJob,
        discard,
        discardJob,
        pruneExpiredJobs,
        startMaintenance,
        stopMaintenance,
        scheduleJobCleanup
    };
}

function createConverterRouter(options = {}) {
    const service = options.service || createConverterService(options);
    const {
        repository = null,
        config = {},
        corsOrigins = [],
        production = false,
        getClientIp,
        clientIdentityMode = "none",
        now = () => new Date()
    } = options;
    const router = express.Router();
    const converterConfig = service.config || resolveConverterConfig(process.env);

    const limiter = createFixedWindowLimiter({
        max: parsePositiveNumber(converterConfig.rateLimitMax, 30),
        windowMs: parsePositiveNumber(converterConfig.rateLimitWindowMs, 900000),
        keyFn(req) {
            const userId = req.converterUser && req.converterUser.id;
            if (userId !== null && userId !== undefined) return `converter-user:${userId}`;
            const ip = typeof getClientIp === "function"
                ? getClientIp(req, clientIdentityMode)
                : req.ip;
            return `converter-ip:${ip || "unknown"}`;
        },
        onLimit(req) {
            return {
                status: 429,
                body: {
                    success: false,
                    code: "converter_rate_limited",
                    message: t(getLang(req), "converter.rate_limited")
                }
            };
        }
    });

    const optionalSession = async (req, res, next) => {
        try {
            req.converterUser = await resolveOptionalUser(req, repository, config, now);
        } catch {
            req.converterUser = null;
        }
        return next();
    };

    const csrfGuard = (req, res, next) => {
        if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
            return next();
        }
        const origin = req.get("origin");
        if (origin && !isAllowedOrigin(origin, corsOrigins, { production })) {
            return res.status(403).json({
                success: false,
                code: "auth_csrf_failed",
                message: t(getLang(req), "auth.csrf_failed")
            });
        }
        return next();
    };

    const chain = [optionalSession, csrfGuard, limiter];
    router.post("/inspect", ...chain, (req, res) => service.inspect(req, res));
    router.post("/export", ...chain, (req, res) => service.exportJob(req, res));
    router.delete("/:jobId", ...chain, (req, res) => service.discard(req, res));
    return router;
}

module.exports = {
    CONVERTER_WORKER_ENV_ALLOWLIST,
    buildConverterWorkerEnv,
    runConverterInWorker,
    createConverterService,
    createConverterRouter,
    parseSingleMultipartFile
};
