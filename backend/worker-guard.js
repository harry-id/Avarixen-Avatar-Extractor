"use strict";

// Worker / IP guard middleware for /api/roblox.
//
// Blocks Cloudflare Worker requests (cf-worker header) and requests from IPs
// listed in BLOCKED_IPS, with optional trace-only logging. Defaults are off /
// empty so existing self-hosters and tests are unaffected. Mounted before every
// /api/roblox route module so download/convert/parts/profile are covered.
//
// A valid API key (req.apiKey, set by the API key resolver) bypasses
// BLOCK_CF_WORKERS but never BLOCKED_IPS. Invalid keys are rejected by the
// resolver before this middleware runs, so they cannot spoof a bypass.

function parseBlockedIps(value) {
    if (!value) {
        return new Set();
    }
    return new Set(
        String(value)
            .split(",")
            .map((ip) => ip.trim().toLowerCase())
            .filter(Boolean)
    );
}

function normalizeIp(ip) {
    return String(ip || "").trim().toLowerCase().replace(/^::ffff:/, "");
}

function createWorkerGuard(options = {}) {
    const blockCfWorkers = Boolean(options.blockCfWorkers);
    const traceBlockedRequests = options.traceBlockedRequests !== false;
    const blockedIps = options.blockedIps instanceof Set
        ? options.blockedIps
        : parseBlockedIps(options.blockedIps);
    const getClientIp = typeof options.getClientIp === "function"
        ? options.getClientIp
        : (req) => req.ip || "";
    const log = typeof options.log === "function"
        ? options.log
        : (entry) => process.stderr.write(`[worker-guard] ${JSON.stringify(entry)}\n`);
    const guardMessage = typeof options.guardMessage === "function"
        ? options.guardMessage
        : () => "Automated or Worker requests are not permitted.";

    function logGuard(entry) {
        if (!traceBlockedRequests) {
            return;
        }
        log(entry);
    }

    return function workerGuardMiddleware(req, res, next) {
        if (req.method === "OPTIONS") {
            return next();
        }

        const ip = normalizeIp(getClientIp(req));
        const cfWorker = Boolean(req.headers["cf-worker"]);
        const cfRay = req.get("cf-ray") || "-";
        const origin = req.get("origin") || "-";
        const referer = req.get("referer") || "-";
        const ua = req.get("user-agent") || "-";
        const blockedIp = blockedIps.has(ip);
        // BLOCKED_IPS always wins; a valid API key only bypasses BLOCK_CF_WORKERS.
        const action = blockedIp ? "blocked-ip" : cfWorker ? "worker" : null;

        if (!action) {
            return next();
        }

        if (action === "worker" && !blockCfWorkers) {
            // Trace only: a Cloudflare Worker is present but blocking is disabled.
            logGuard({
                action: "traced",
                method: req.method,
                path: req.originalUrl,
                ip,
                cfRay,
                cfWorker: true,
                origin,
                referer,
                ua
            });
            return next();
        }

        if (action === "worker" && blockCfWorkers && req.apiKey) {
            // Valid API key: allowed through the Cloudflare Worker block.
            return next();
        }

        // Blocked: either cf-worker + BLOCK_CF_WORKERS, or IP in BLOCKED_IPS.
        logGuard({
            action: "blocked",
            method: req.method,
            path: req.originalUrl,
            ip,
            cfRay,
            cfWorker: cfWorker || false,
            origin,
            referer,
            ua
        });

        return res.status(403).json({
            success: false,
            message: guardMessage(req)
        });
    };
}

module.exports = {
    parseBlockedIps,
    normalizeIp,
    createWorkerGuard
};
