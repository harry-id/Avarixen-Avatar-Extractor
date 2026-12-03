"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { parseTunnelConfig, startTunnel, VALID_PROTOCOLS } = require("../tunnel");

test("parseTunnelConfig disables the tunnel when no token is set", () => {
    const config = parseTunnelConfig({});
    assert.equal(config.enabled, false);
    assert.equal(config.token, "");
    assert.equal(config.protocol, "http2");
});

test("parseTunnelConfig treats a blank/whitespace token as disabled", () => {
    assert.equal(parseTunnelConfig({ CLOUDFLARE_TUNNEL_TOKEN: "" }).enabled, false);
    assert.equal(parseTunnelConfig({ CLOUDFLARE_TUNNEL_TOKEN: "   " }).enabled, false);
});

test("parseTunnelConfig trims the token and defaults the protocol", () => {
    const config = parseTunnelConfig({ CLOUDFLARE_TUNNEL_TOKEN: "  abc123  " });
    assert.equal(config.enabled, true);
    assert.equal(config.token, "abc123");
    assert.equal(config.protocol, "http2");
});

test("parseTunnelConfig accepts each valid protocol", () => {
    for (const protocol of VALID_PROTOCOLS) {
        const config = parseTunnelConfig({
            CLOUDFLARE_TUNNEL_TOKEN: "t",
            CLOUDFLARE_TUNNEL_PROTOCOL: protocol
        });
        assert.equal(config.protocol, protocol);
    }
});

test("parseTunnelConfig falls back to http2 for an invalid protocol", () => {
    const config = parseTunnelConfig({
        CLOUDFLARE_TUNNEL_TOKEN: "t",
        CLOUDFLARE_TUNNEL_PROTOCOL: "bogus"
    });
    assert.equal(config.protocol, "http2");
});

test("startTunnel is a no-op (no spawn, no download) without a token", () => {
    const handle = startTunnel({ env: {} });
    assert.equal(handle.enabled, false);
    assert.equal(typeof handle.stop, "function");
    // stop() must be safe to call.
    handle.stop();
});