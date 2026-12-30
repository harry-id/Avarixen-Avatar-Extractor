"use strict";

// Dedicated worker thread for upload validation. Spawned with an empty env so
// storage/upload/secret variables never reach the worker; all limits are
// passed explicitly in workerData.

const { parentPort, workerData } = require("worker_threads");
const { runValidationJob, serializeError } = require("../upload-validator");

runValidationJob(workerData)
    .then((result) => {
        parentPort.postMessage({ ok: true, result });
    })
    .catch((error) => {
        parentPort.postMessage({ ok: false, error: serializeError(error) });
    });
