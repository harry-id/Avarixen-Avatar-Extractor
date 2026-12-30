"use strict";

// Dedicated worker thread for Roblox Converter parsing and export. Spawned
// with an empty env so DB/auth/session/secret variables never reach the
// worker; all paths, limits, filters and options travel in workerData.

const { parentPort, workerData } = require("worker_threads");
const { runConverterJob } = require("../roblox-converter-core");

function serializeError(error) {
    return {
        name: error && error.name ? error.name : "Error",
        code: error && error.code ? error.code : "converter_failed",
        message: error && error.message ? error.message : String(error),
        status: error && Number.isFinite(error.status) ? error.status : undefined,
        details: error && error.details ? error.details : undefined
    };
}

runConverterJob(workerData)
    .then((result) => {
        parentPort.postMessage({ ok: true, result });
    })
    .catch((error) => {
        parentPort.postMessage({ ok: false, error: serializeError(error) });
    });
