"use strict";

// Optional Cloudflare Tunnel support for the backend-only deployment.
//
// When CLOUDFLARE_TUNNEL_TOKEN is set, a `cloudflared` child process is started
// alongside the HTTP server so the container can be exposed through a Cloudflare
// Tunnel without opening a public port. When the token is unset or empty this
// module does nothing: it never downloads the cloudflared binary and never spawns
// a process (so `npm test` and plain local runs stay side-effect free).
//
// The token is only ever passed to the child through its environment
// (TUNNEL_TOKEN); it is never placed in CLI arguments or logged.

const fs = require("fs");
const { spawn } = require("child_process");

const VALID_PROTOCOLS = ["auto", "http2", "quic"];
const DEFAULT_PROTOCOL = "http2";
const RESTART_BACKOFF_MS = 2000;

/**
 * Parse tunnel settings from an environment object.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ token: string, protocol: string, enabled: boolean }}
 */
function parseTunnelConfig(env = process.env) {
    const token = String((env && env.CLOUDFLARE_TUNNEL_TOKEN) || "").trim();
    const rawProtocol = String(
        (env && env.CLOUDFLARE_TUNNEL_PROTOCOL) || DEFAULT_PROTOCOL
    ).trim().toLowerCase();
    const protocol = VALID_PROTOCOLS.includes(rawProtocol)
        ? rawProtocol
        : DEFAULT_PROTOCOL;

    return { token, protocol, enabled: token.length > 0 };
}

/**
 * Start the tunnel when configured. Returns a handle with a stop() method.
 * With no token configured this returns { enabled: false } and does nothing.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {(level: string, args: any[]) => void} [options.log]
 * @returns {{ enabled: boolean, stop: () => void }}
 */
function startTunnel(options = {}) {
    const env = options.env || process.env;
    const config = parseTunnelConfig(env);

    if (!config.enabled) {
        return { enabled: false, stop() {} };
    }

    // Lazy-require so the dependency (and any binary check) is only touched
    // when a token is actually configured.
    const cloudflared = require("cloudflared");
    const bin = cloudflared.bin;
    const install = cloudflared.install;

    const log = options.log || ((level, args) => {
        if (level === "error") console.error(...args);
        else console.log(...args);
    });

    let child = null;
    let shuttingDown = false;
    let restartTimer = null;

    // Redact the token from anything we are about to print.
    const redact = (text) => {
        const str = String(text);
        return config.token ? str.split(config.token).join("***") : str;
    };

    const prefixLines = (stream, tag) => {
        if (!stream) return;
        let buffer = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk) => {
            buffer += chunk;
            let idx;
            while ((idx = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 1);
                if (line.length) log("info", [`[cloudflared] ${redact(line)}`]);
            }
        });
        stream.on("end", () => {
            if (buffer.length) log("info", [`[cloudflared] ${redact(buffer)}`]);
        });
    };

    const spawnChild = () => {
        child = spawn(bin, ["tunnel", "--no-autoupdate", "--protocol", config.protocol, "run"], {
            env: { ...process.env, TUNNEL_TOKEN: config.token },
            stdio: ["ignore", "pipe", "pipe"]
        });

        prefixLines(child.stdout, "stdout");
        prefixLines(child.stderr, "stderr");

        child.on("error", (err) => {
            log("error", [`[cloudflared] failed to start: ${redact(err && err.message)}`]);
        });

        child.on("exit", (code, signal) => {
            child = null;
            if (shuttingDown) return;
            if (code === 0 || signal) {
                // Clean exit or signal-driven termination: do not restart.
                return;
            }
            log("error", [`[cloudflared] exited with code ${code}; restarting in ${RESTART_BACKOFF_MS}ms`]);
            restartTimer = setTimeout(spawnChild, RESTART_BACKOFF_MS);
            if (restartTimer.unref) restartTimer.unref();
        });
    };

    const ensureBinary = async () => {
        if (!fs.existsSync(bin)) {
            log("info", ["[cloudflared] binary not cached; downloading..."]);
            await install(bin);
        }
    };

    const stop = () => {
        shuttingDown = true;
        if (restartTimer) {
            clearTimeout(restartTimer);
            restartTimer = null;
        }
        if (child) {
            try {
                child.kill("SIGTERM");
            } catch {
                /* ignore */
            }
            child = null;
        }
    };

    // Kick off asynchronously so startTunnel() is non-blocking.
    ensureBinary()
        .then(spawnChild)
        .catch((err) => {
            log("error", [`[cloudflared] install failed: ${redact(err && err.message)}`]);
        });

    const onSignal = () => stop();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    return {
        enabled: true,
        stop() {
            process.removeListener("SIGINT", onSignal);
            process.removeListener("SIGTERM", onSignal);
            stop();
        }
    };
}

module.exports = { parseTunnelConfig, startTunnel, VALID_PROTOCOLS, DEFAULT_PROTOCOL };