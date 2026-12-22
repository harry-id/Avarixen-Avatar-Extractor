"use strict";

// Lightweight backend profiler for conversion pipeline stage timing.
//
// Enabled only when the AAE_PROFILE_STAGES environment flag is truthy
// (parsed via the shared config parser; disabled by default). Uses Node
// built-ins only (AsyncLocalStorage, process.hrtime.bigint, process.cpuUsage,
// process.memoryUsage) and adds no dependencies.
//
// Each request runs inside its own AsyncLocalStorage context, so concurrent
// conversions keep independent active/finished span lists and cannot mix or
// clear each other's stage timings. Calls made outside runInContext() use a
// process-default context for backwards compatibility and unit tests.

const { AsyncLocalStorage } = require("node:async_hooks");
const { parseBoolean } = require("./config");

let enabled = parseBoolean(process.env.AAE_PROFILE_STAGES, false);

const storage = new AsyncLocalStorage();

function createContext() {
    return {
        active: new Map(),
        finished: []
    };
}

let defaultContext = createContext();
let spanSeq = 0;

function getContext() {
    return storage.getStore() || defaultContext;
}

function resetProfilingState() {
    defaultContext = createContext();
}

function configureProfiling(enabledValue) {
    enabled = parseBoolean(enabledValue, false);
    resetProfilingState();
}

function resetProfiling() {
    resetProfilingState();
}

function isProfilingEnabled() {
    return enabled;
}

function begin(name, meta = {}) {
    if (!enabled) {
        return null;
    }

    const context = getContext();
    const id = `span-${++spanSeq}`;
    context.active.set(id, {
        name,
        meta,
        start: process.hrtime.bigint(),
        cpuStart: process.cpuUsage(),
        rssStart: process.memoryUsage().rss
    });

    return id;
}

function end(id) {
    if (!id) {
        return null;
    }

    const context = getContext();
    const span = context.active.get(id);
    if (!span) {
        return null;
    }

    context.active.delete(id);

    const endCpu = process.cpuUsage();
    const durationMs = Number(process.hrtime.bigint() - span.start) / 1e6;
    // process.cpuUsage() deltas are in microseconds on this runtime; convert
    // to milliseconds for the reported cpuDurationMs field.
    const cpuDurationMs =
        (endCpu.user - span.cpuStart.user) / 1000 +
        (endCpu.system - span.cpuStart.system) / 1000;
    const rssBytes = process.memoryUsage().rss;

    const record = {
        stage: span.name,
        durationMs,
        cpuDurationMs,
        rssBytes,
        ...span.meta
    };

    context.finished.push(record);

    return record;
}

async function run(name, fn, meta = {}) {
    const id = enabled ? begin(name, meta) : null;

    try {
        const result = await fn();
        if (id) {
            end(id);
        }
        return result;
    } catch (error) {
        if (id) {
            end(id);
        }
        throw error;
    }
}

function finishSpans() {
    const context = getContext();
    return context.finished.splice(0);
}

/**
 * Run `fn` inside an isolated profiler context. The context propagates across
 * awaits/async resources created by `fn`, so every stage begun inside belongs
 * to this request only.
 */
function runInContext(fn, context = createContext()) {
    return storage.run(context, fn);
}

module.exports = {
    configureProfiling,
    isProfilingEnabled,
    resetProfilingState,
    begin,
    end,
    run,
    finishSpans,
    runInContext,
    createContext
};
