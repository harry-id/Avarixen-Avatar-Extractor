import { test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_LANG, LANG, getCurrentLang, setLang, t } from "../i18n.mjs";

test("existing translation lookup returns English values", () => {
    assert.equal(t("appTitle"), "Avarixen");
    assert.equal(t("appSubtitle"), "Roblox Avatar Downloader & 3D Exporter");
    assert.equal(t("statusWaiting"), "Enter a Roblox username to load 3D preview.");
});

test("indonesian translations are preserved for the id language", () => {
    setLang("id");
    assert.equal(t("statusWaiting"), "Masukkan username Roblox untuk memuat pratinjau 3D.");
    assert.equal(t("appTitle"), "Avarixen");
    assert.equal(t("apiChecking"), "Memeriksa...");
    assert.equal(t("toastApiHealthOk", { version: "1.3.1-beta" }), "Pemeriksaan API berhasil (v1.3.1-beta).");
    assert.equal(t("toastApiHealthFailed"), "Pemeriksaan API gagal.");
    setLang(DEFAULT_LANG);
});

test("API health toast strings are localized in English", () => {
    setLang("en");
    assert.equal(t("apiChecking"), "Checking...");
    assert.equal(t("toastApiHealthOk", { version: "1.3.1-beta" }), "API health check succeeded (v1.3.1-beta).");
    assert.equal(t("toastApiHealthFailed"), "API health check failed.");
});

test("missing translation keys fall back to the key itself", () => {
    assert.equal(t("definitelyMissingKey"), "definitelyMissingKey");
});

test("dynamic interpolation replaces placeholders with provided values", () => {
    assert.equal(t("errorOccurred", { message: "boom" }), "An error occurred: boom");
    assert.equal(t("errorZipFetch", { file: "avatar.obj" }), "Failed to fetch avatar.obj");
    assert.equal(t("statusConverting", { format: "GLB" }), "Converting model to GLB...");
});

test("dynamic interpolation keeps placeholders when no value is provided", () => {
    assert.equal(t("errorOccurred", {}), "An error occurred: {{message}}");
});

test("default language is english", () => {
    assert.equal(DEFAULT_LANG, "en");
    assert.equal(getCurrentLang(), "en");
});

test("setLang updates the current language", () => {
    setLang("id");
    assert.equal(getCurrentLang(), "id");
    setLang(DEFAULT_LANG);
    assert.equal(getCurrentLang(), "en");
});

test("module boots in the default language when localStorage throws", async () => {
    const previous = globalThis.localStorage;
    globalThis.localStorage = {
        getItem() {
            throw new Error("storage blocked");
        },
        setItem() {
            throw new Error("storage blocked");
        }
    };

    try {
        const fresh = await import(`../i18n.mjs?blocked-storage=${Date.now()}-${Math.random()}`);
        assert.equal(fresh.DEFAULT_LANG, "en");
        assert.equal(fresh.getCurrentLang(), "en");
        assert.equal(fresh.t("appSubtitle"), "Roblox Avatar Downloader & 3D Exporter");
        assert.doesNotThrow(() => fresh.setLang("id"));
        assert.equal(fresh.getCurrentLang(), "id");
    } finally {
        if (previous === undefined) {
            delete globalThis.localStorage;
        } else {
            globalThis.localStorage = previous;
        }
    }
});
