"use strict";

// Process-wide conversion worker pool shared by conversion, parts analysis,
// FBX head detection, and cache-first rig metadata reads. One pool means the
// bounded worker count also bounds all background parsing work.

const { ConversionPool } = require("./conversion-pool");
const { parsePositiveNumber } = require("../config");

let sharedPool = null;

function getSharedPool() {
    if (!sharedPool) {
        sharedPool = new ConversionPool({
            size: parsePositiveNumber(process.env.MAX_CONCURRENT_CONVERSIONS, 2),
            recycleAfter: parsePositiveNumber(process.env.MAX_WORKER_RECYCLE_JOBS, 50),
            resourceLimits: {
                maxOldGenerationSizeMb: parsePositiveNumber(process.env.MAX_WORKER_HEAP_MB, 512)
            }
        });
    }
    return sharedPool;
}

function closeSharedPool() {
    if (sharedPool) {
        const pool = sharedPool;
        sharedPool = null;
        pool.close();
    }
}

module.exports = {
    getSharedPool,
    closeSharedPool
};
