"use strict";

/**
 * File logging for the AAE backend.
 *
 * Tees every console.log / warn / error / info call to a log file while
 * leaving the terminal output untouched (colors and all). The file copy is
 * cleaned of ANSI escape codes so it stays readable in any editor.
 *
 * Configuration (environment variables):
 *   AAE_LOG_FILE   Path to the log file. Defaults to <backend>/aae.log.
 *                  Set to "false" / "0" / "off" to disable file logging.
 *   AAE_LOG_LEVEL  Minimum level to write to the file: debug|info|warn|error.
 *                  Defaults to "info". Console output is not filtered.
 *   AAE_LOG_MAX_BYTES  Rotate the log when it grows past this size.
 *                  Defaults to 10 MiB. Set to "0" to disable rotation.
 *   AAE_LOG_MAX_FILES  Number of rotated files to keep (default 3).
 *
 * The logger is a thin wrapper: it patches the global console methods once and
 * keeps a write stream to the log file. Call initLogger() before anything else
 * logs (right after loading dotenv in server.js).
 */

const fs = require("fs");
const path = require("path");

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILES = 3;

const original = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug ? console.debug.bind(console) : console.log.bind(console)
};

let stream = null;
let filePath = null;
let minLevel = LEVELS.info;
let patched = false;
let maxBytes = DEFAULT_MAX_BYTES;
let maxFiles = DEFAULT_MAX_FILES;
let bytesWritten = 0;
let rotating = false;
let rotationPromise = null;
const pendingLines = [];

function parseLogLimit(value, fallback) {
    if (value === undefined || value === null || String(value).trim() === "") {
        return fallback;
    }

    const number = Number(value);

    return Number.isFinite(number) && number >= 0 ? number : fallback;
}

/**
 * Shift `path` and its numbered backups (`path.1`, `path.2`, ...), keeping at
 * most `keep` rotated files. The current file becomes `path.1`.
 */
function rotateLogFile(targetPath, keep = DEFAULT_MAX_FILES) {
    const keepCount = Math.max(0, Math.floor(keep));

    if (keepCount === 0) {
        fs.rmSync(targetPath, { force: true });
        return;
    }

    // Remove backups beyond the configured retention first, including ones
    // left behind by a previous, larger AAE_LOG_MAX_FILES value.
    const directory = path.dirname(targetPath);
    const baseName = path.basename(targetPath);

    try {
        for (const entry of fs.readdirSync(directory)) {
            const match = entry.match(new RegExp(`^${escapeRegExp(baseName)}\\.(\\d+)$`));

            if (match && Number(match[1]) > keepCount) {
                fs.rmSync(path.join(directory, entry), { force: true });
            }
        }
    } catch {
        // A missing/unreadable directory is handled by the caller.
    }

    for (let i = keepCount; i >= 1; i--) {
        const source = i === 1 ? targetPath : `${targetPath}.${i - 1}`;
        const destination = `${targetPath}.${i}`;

        if (i === keepCount) {
            fs.rmSync(destination, { force: true });
        }

        if (fs.existsSync(source)) {
            fs.renameSync(source, destination);
        }
    }
}

function openStream() {
    // Create the file synchronously so a rotation check can always see it,
    // even before the write stream's asynchronous open completes.
    try {
        fs.closeSync(fs.openSync(filePath, "a", 0o600));
        // Existing files keep their old mode unless explicitly corrected.
        fs.chmodSync(filePath, 0o600);
    } catch {
        // createWriteStream below will surface the real error.
    }

    const currentStream = fs.createWriteStream(filePath, { flags: "a", mode: 0o600 });
    currentStream.on("error", () => {
        // If the log file becomes unwritable, fall back to console only.
        // A retired stream must never clear a newer active stream.
        if (stream === currentStream) {
            stream = null;
        }
    });
    stream = currentStream;

    try {
        bytesWritten = fs.statSync(filePath).size;
    } catch {
        bytesWritten = 0;
    }
}

// Wait for a stream's buffered writes to reach the file before rotating. The
// error/close listeners and timeout guard guarantee rotation cannot hang.
function endStream(target) {
    return new Promise((resolve) => {
        if (!target || target.destroyed) {
            resolve();
            return;
        }

        let settled = false;
        let timer = null;
        const finish = () => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            target.removeListener("finish", finish);
            target.removeListener("error", finish);
            target.removeListener("close", finish);
            resolve();
        };

        target.once("finish", finish);
        target.once("error", finish);
        target.once("close", finish);
        timer = setTimeout(finish, 2000);
        if (typeof timer.unref === "function") {
            timer.unref();
        }

        try {
            target.end();
        } catch {
            finish();
        }
    });
}

function flushPendingLines() {
    if (rotating) {
        return;
    }

    while (pendingLines.length > 0) {
        if (!stream) {
            pendingLines.length = 0;
            return;
        }

        const entry = pendingLines[0];
        if (rotateIfNeeded(entry.lineBytes)) {
            // Rotation is now in flight; keep this line queued so it is written
            // to the freshly opened file in order.
            return;
        }

        pendingLines.shift();
        try {
            stream.write(entry.line);
            bytesWritten += entry.lineBytes;
        } catch {
            // Never let logging crash the server.
        }
    }
}

function startRotation() {
    if (rotating) {
        return rotationPromise;
    }

    rotating = true;
    const oldStream = stream;
    const promise = (async () => {
        try {
            // Let the old stream flush all buffered writes before renaming.
            await endStream(oldStream);
            rotateLogFile(filePath, maxFiles);
            openStream();
        } catch {
            // Rotation must never break request handling. If it fails, restart
            // the stream in append mode and keep logging to the current file.
            try {
                openStream();
            } catch {
                stream = null;
            }
        } finally {
            rotating = false;
            rotationPromise = null;
            flushPendingLines();
        }
    })();

    rotationPromise = promise;
    return promise;
}

function rotateIfNeeded(extraBytes = 0) {
    // Never rotate while the stream is still opening: buffered writes have
    // not reached the file yet, so renaming here would lose them. The next
    // log line (after the stream is open) will perform the rotation.
    if (!stream || maxBytes <= 0 || rotating || stream.pending) {
        return false;
    }

    if (bytesWritten + extraBytes <= maxBytes) {
        return false;
    }

    startRotation();
    return true;
}

function stripAnsi(value) {
    return String(value).replace(ANSI_PATTERN, "");
}

function isDisabled(value) {
    return value === "false" || value === "0" || value === "off";
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatArg(arg) {
    if (typeof arg === "string") {
        return arg;
    }
    if (arg instanceof Error) {
        return arg.stack || `${arg.name}: ${arg.message}`;
    }
    if (typeof arg === "object" && arg !== null) {
        try {
            return JSON.stringify(arg);
        } catch {
            return String(arg);
        }
    }
    return String(arg);
}

function timestamp() {
    const d = new Date();
    const pad = (n, width = 2) => String(n).padStart(width, "0");
    return (
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
        `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.` +
        `${pad(d.getMilliseconds(), 3)}`
    );
}

function levelFor(method) {
    switch (method) {
        case "error": return "error";
        case "warn": return "warn";
        case "debug": return "debug";
        default: return "info";
    }
}

function sanitizeLogMessage(value) {
    return stripAnsi(value)
        .replace(/\r/g, "\\r")
        .replace(/\n/g, "\\n");
}

function writeLine(level, args) {
    if (LEVELS[level] < minLevel) {
        return;
    }

    const message = args.map(formatArg).join(" ");
    const line = `[${timestamp()}] [${level.toUpperCase()}] ${sanitizeLogMessage(message)}\n`;
    const lineBytes = Buffer.byteLength(line);

    // While rotating, queue lines so they land in the new file in order and
    // never interleave with the old stream being flushed/renamed.
    if (rotating) {
        pendingLines.push({ line, lineBytes });
        return;
    }

    if (!stream) {
        return;
    }

    if (rotateIfNeeded(lineBytes)) {
        pendingLines.push({ line, lineBytes });
        return;
    }

    if (!stream) {
        return;
    }

    try {
        stream.write(line);
        bytesWritten += lineBytes;
    } catch {
        // Never let logging crash the server.
    }
}

function patchConsole() {
    if (patched) {
        return;
    }
    patched = true;

    const methods = ["log", "info", "warn", "error", "debug"];

    for (const method of methods) {
        const originalFn = original[method] || original.log;

        console[method] = (...args) => {
            originalFn(...args);
            writeLine(levelFor(method), args);
        };
    }
}

/**
 * Initialise file logging. Safe to call multiple times; only the first call
 * takes effect.
 *
 * @param {object} [options]
 * @param {string} [options.file] - Explicit log file path (overrides env).
 * @returns {{ filePath: string|null, enabled: boolean }}
 */
function initLogger(options = {}) {
    if (stream) {
        return { filePath, enabled: true };
    }

    const envFile = process.env.AAE_LOG_FILE;
    const requested = options.file || envFile;

    if (isDisabled(requested)) {
        return { filePath: null, enabled: false };
    }

    const levelName = String(process.env.AAE_LOG_LEVEL || "info").toLowerCase();
    minLevel = LEVELS[levelName] !== undefined ? LEVELS[levelName] : LEVELS.info;

    maxBytes = parseLogLimit(process.env.AAE_LOG_MAX_BYTES, DEFAULT_MAX_BYTES);
    maxFiles = parseLogLimit(process.env.AAE_LOG_MAX_FILES, DEFAULT_MAX_FILES);

    filePath = requested
        ? path.resolve(requested)
        : path.join(__dirname, "aae.log");

    try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });

        // Rotate an oversized file from a previous run before appending.
        if (maxBytes > 0) {
            try {
                if (fs.statSync(filePath).size >= maxBytes) {
                    rotateLogFile(filePath, maxFiles);
                }
            } catch {
                // Missing file is expected on first run.
            }
        }

        rotating = false;
        rotationPromise = null;
        pendingLines.length = 0;
        openStream();
    } catch {
        stream = null;
        return { filePath: null, enabled: false };
    }

    patchConsole();

    return { filePath, enabled: true };
}

async function drainPendingAndRotations() {
    for (;;) {
        const pendingRotation = rotationPromise;
        if (pendingRotation) {
            await pendingRotation.catch(() => {});
            continue;
        }
        if (rotating) {
            // Defensive: a rotation flag without a promise should not occur.
            await new Promise((resolve) => setImmediate(resolve));
            continue;
        }
        flushPendingLines();
        if (rotationPromise) {
            continue;
        }
        return;
    }
}

/**
 * Flush all buffered log lines (including any in-flight rotation) without
 * closing the stream. Await this during graceful shutdown.
 */
async function flush() {
    await drainPendingAndRotations();

    const target = stream;
    if (!target) {
        return;
    }

    await new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = () => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            target.removeListener("error", finish);
            target.removeListener("close", finish);
            resolve();
        };

        target.once("error", finish);
        target.once("close", finish);
        timer = setTimeout(finish, 2000);
        if (typeof timer.unref === "function") {
            timer.unref();
        }

        try {
            // An empty write is a barrier: its callback fires after prior
            // buffered writes have been handed to the OS.
            target.write("", finish);
        } catch {
            finish();
        }
    });
}

/**
 * Flush pending lines and close the active log stream. Safe to call multiple
 * times. Await this during graceful shutdown so final log lines are not lost.
 */
async function close() {
    await drainPendingAndRotations();

    const target = stream;
    stream = null;
    pendingLines.length = 0;

    if (target) {
        await endStream(target);
    }
}

module.exports = {
    initLogger,
    flush,
    close,
    flushLogger: flush,
    closeLogger: close,
    parseLogLimit,
    rotateLogFile,
    stripAnsi,
    sanitizeLogMessage
};