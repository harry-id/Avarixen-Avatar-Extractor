"use strict";

// fetch() helpers for upstream Roblox/CDN requests.
//
// The important detail is that a timeout must cover the response *body* too.
// A plain `fetch()` promise resolves as soon as headers arrive, so clearing a
// timer at that point leaves `response.json()` / `response.arrayBuffer()`
// able to hang forever on a stalled connection. These helpers keep the abort
// signal alive for the lifetime of the response and translate timeout errors
// (including the body-read `TimeoutError` from AbortSignal.timeout) into the
// `AbortError` shape the route handlers already map to HTTP 504.

function normalizeTimeoutError(error, timeoutMs) {
    if (
        error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
        const timeoutError = new Error(`Request timed out after ${timeoutMs}ms`);
        timeoutError.name = "AbortError";
        timeoutError.code = "ETIMEDOUT";
        timeoutError.cause = error;
        return timeoutError;
    }

    return error;
}

function createTimeoutSignal(timeoutMs) {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        return AbortSignal.timeout(timeoutMs);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    // Never keep the process alive just to fire a request timeout.
    if (timer && typeof timer.unref === "function") {
        timer.unref();
    }

    return controller.signal;
}

function combineSignals(signals) {
    const available = signals.filter(Boolean);

    if (available.length === 0) {
        return undefined;
    }

    if (available.length === 1) {
        return available[0];
    }

    if (typeof AbortSignal.any === "function") {
        return AbortSignal.any(available);
    }

    // Older Node versions: the request timeout is the important signal here.
    return available[available.length - 1];
}

// Wrap the body-consuming methods so a timeout while reading the body is
// reported with the same AbortError name as a header timeout.
function wrapResponse(response, timeoutMs) {
    const bodyMethods = new Set(["arrayBuffer", "blob", "formData", "json", "text"]);

    return new Proxy(response, {
        get(target, property, receiver) {
            const value = Reflect.get(target, property, target);

            if (bodyMethods.has(property) && typeof value === "function") {
                return async (...args) => {
                    try {
                        return await value.apply(target, args);
                    } catch (error) {
                        throw normalizeTimeoutError(error, timeoutMs);
                    }
                };
            }

            return value;
        }
    });
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
    const { signal: callerSignal, ...init } = options;
    const timeoutSignal = createTimeoutSignal(timeoutMs);
    const signal = combineSignals([callerSignal, timeoutSignal]);

    let response;

    try {
        response = await fetch(url, { ...init, signal });
    } catch (error) {
        throw normalizeTimeoutError(error, timeoutMs);
    }

    return wrapResponse(response, timeoutMs);
}

function isTimeoutError(error) {
    return Boolean(
        error &&
        (error.name === "AbortError" ||
            error.name === "TimeoutError" ||
            error.code === "ETIMEDOUT")
    );
}


const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

class ResponseBodyTooLargeError extends Error {
    constructor(maxBytes) {
        super(`Response body exceeds the ${maxBytes}-byte limit`);
        this.name = "ResponseBodyTooLargeError";
        this.code = "ETOOLARGE";
        this.maxBytes = maxBytes;
    }
}

async function readBodyLimited(response, maxBytes = DEFAULT_MAX_BODY_BYTES) {
    const limit = Number.isFinite(maxBytes) && maxBytes > 0
        ? maxBytes
        : DEFAULT_MAX_BODY_BYTES;

    if (response && response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = Buffer.from(value);
                total += chunk.length;
                if (total > limit) {
                    throw new ResponseBodyTooLargeError(limit);
                }
                chunks.push(chunk);
            }
        } catch (error) {
            await reader.cancel().catch(() => {});
            throw error;
        }

        return Buffer.concat(chunks, total);
    }

    if (response && typeof response.arrayBuffer === "function") {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > limit) {
            throw new ResponseBodyTooLargeError(limit);
        }
        return buffer;
    }

    if (response && typeof response.text === "function") {
        const text = await response.text();
        if (Buffer.byteLength(text, "utf8") > limit) {
            throw new ResponseBodyTooLargeError(limit);
        }
        return Buffer.from(text, "utf8");
    }

    throw new TypeError("Response body is not readable");
}

async function readJsonLimited(response, maxBytes = DEFAULT_MAX_BODY_BYTES) {
    if (
        response &&
        !response.body &&
        typeof response.arrayBuffer !== "function" &&
        typeof response.text !== "function" &&
        typeof response.json === "function"
    ) {
        const data = await response.json();
        const encoded = Buffer.from(JSON.stringify(data), "utf8");
        if (encoded.length > maxBytes) {
            throw new ResponseBodyTooLargeError(maxBytes);
        }
        return data;
    }

    const buffer = await readBodyLimited(response, maxBytes);
    return JSON.parse(buffer.toString("utf8"));
}

module.exports = {
    DEFAULT_MAX_BODY_BYTES,
    ResponseBodyTooLargeError,
    fetchWithTimeout,
    isTimeoutError,
    normalizeTimeoutError,
    readBodyLimited,
    readJsonLimited
};
