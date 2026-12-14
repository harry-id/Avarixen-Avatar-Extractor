"use strict";

// Explicit .env loading for the server entry point.
//
// server.js must load this BEFORE requiring dev-preset or any module that
// reads process.env at require() time (limiters, profiler, budgets), so
// file values are visible to every consumer.
//
// Precedence (highest first):
//   1. Real process environment (shell, panel, Docker/compose `environment:`)
//   2. The env file (this loader; dotenv's default no-override semantics)
//   3. Built-in defaults in config.js / server.js
//
// The file path is resolved next to this module (backend/.env), NOT from
// process.cwd(): `dotenv.config()` with no path looks for ./.env in the
// launch directory, so `node backend/server.js` from the repo root silently
// ignored backend/.env and every tuning variable fell back to its default.
// Set AAE_ENV_FILE to load a different file (absolute, or relative to cwd).

const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");

function resolveEnvFile(env = process.env, backendDir = __dirname) {
    const explicit =
        env && env.AAE_ENV_FILE ? String(env.AAE_ENV_FILE).trim() : "";
    if (explicit) {
        return path.resolve(explicit);
    }
    return path.join(backendDir, ".env");
}

/**
 * Load the env file into `env` (default process.env) without overriding
 * keys already present there. A missing file is not an error: it simply
 * leaves the process environment and code defaults in charge.
 *
 * Returns { loaded, filePath, appliedKeys, parsed } where appliedKeys are
 * the keys the file actually contributed (useful for startup logging that
 * never prints values, which may include secrets).
 */
function loadEnvFile({ env = process.env, dir = __dirname, envFile } = {}) {
    const filePath = envFile
        ? path.resolve(envFile)
        : resolveEnvFile(env, dir);

    if (!fs.existsSync(filePath)) {
        return { loaded: false, filePath, appliedKeys: [], parsed: {} };
    }

    const before = new Set(Object.keys(env));
    const result = dotenv.config({
        path: filePath,
        processEnv: env,
        quiet: true
    });
    const parsed = result.parsed || {};
    const appliedKeys = Object.keys(parsed).filter(
        (key) => !before.has(key) && env[key] !== undefined
    );

    return { loaded: true, filePath, appliedKeys, parsed };
}

module.exports = { loadEnvFile, resolveEnvFile };
