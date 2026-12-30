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
    assert.equal(t("toastApiHealthOk", { version: "1.3.1" }), "Pemeriksaan API berhasil (v1.3.1).");
    assert.equal(t("toastApiHealthFailed"), "Pemeriksaan API gagal.");
    assert.equal(t("settingsAccent"), "Warna aksen");
    assert.equal(t("accentBlue"), "Biru");
    assert.equal(t("accentViolet"), "Ungu");
    assert.equal(t("accentCyan"), "Sian");
    assert.equal(t("accentEmerald"), "Zamrud");
    assert.equal(t("accentAmber"), "Amber");
    assert.equal(t("accentRose"), "Mawar");
    assert.equal(t("accentMono"), "Mono");
    setLang(DEFAULT_LANG);
});

test("API health toast strings are localized in English", () => {
    setLang("en");
    assert.equal(t("apiChecking"), "Checking...");
    assert.equal(t("toastApiHealthOk", { version: "1.3.1" }), "API health check succeeded (v1.3.1).");
    assert.equal(t("toastApiHealthFailed"), "API health check failed.");
});

test("accent color tile and preset labels are localized in both languages", () => {
    setLang("en");
    assert.equal(t("settingsAccent"), "Accent color");
    assert.equal(t("accentBlue"), "Blue");
    assert.equal(t("accentViolet"), "Violet");
    assert.equal(t("accentCyan"), "Cyan");
    assert.equal(t("accentEmerald"), "Emerald");
    assert.equal(t("accentAmber"), "Amber");
    assert.equal(t("accentRose"), "Rose");
    assert.equal(t("accentMono"), "Mono");
    setLang("id");
    for (const key of ["settingsAccent", "accentBlue", "accentViolet", "accentCyan", "accentEmerald", "accentAmber", "accentRose", "accentMono"]) {
        assert.notEqual(t(key), key, `expected Indonesian translation for ${key}`);
    }
    setLang("en");
});

test("API key and Admin strings are localized in English and Indonesian", () => {
    setLang("en");
    assert.equal(t("navAdmin"), "Admin");
    assert.equal(t("accountCreateApiKey"), "Create API key");
    assert.equal(t("accountApiKeyCreatedTitle"), "API key created");
    assert.equal(t("adminUnauthorizedTitle"), "Administrator access required");
    assert.equal(t("adminAuditLogTab"), "Audit Log");
    assert.equal(t("adminSystemHealthTab"), "System Health");
    setLang("id");
    for (const key of [
        "navAdmin",
        "accountCreateApiKey",
        "accountApiKeyCreatedTitle",
        "adminUnauthorizedTitle",
        "adminAuditLogTab",
        "adminSystemHealthTab"
    ]) {
        assert.notEqual(t(key), key, `expected Indonesian translation for ${key}`);
    }
    setLang("en");
});

test("Passkey and Discord OAuth strings are localized in English and Indonesian", () => {
    setLang("en");
    assert.equal(t("authPasskeySignIn"), "Sign in with Passkey");
    assert.equal(t("authDiscordContinue"), "Continue with Discord");
    assert.equal(t("accountPasskeysTitle"), "Passkeys");
    assert.equal(t("accountOauthTitle"), "Connected Accounts");
    assert.match(t("oauthErrorDiscordEmailInUse"), /Security → Connected Accounts/);
    setLang("id");
    for (const key of [
        "authPasskeySignIn",
        "authDiscordContinue",
        "accountPasskeysTitle",
        "accountOauthTitle",
        "oauthErrorDiscordEmailInUse",
        "oauthErrorInvalidState"
    ]) {
        assert.notEqual(t(key), key, `expected Indonesian translation for ${key}`);
    }
    setLang("en");
});

test("Published Assets and Community strings are localized in English and Indonesian", () => {
    setLang("en");
    assert.equal(t("communityTitle"), "Community Assets");
    assert.equal(t("communityPublish"), "Publish Avatar");
    assert.equal(t("accountAssetStatusHidden"), "Hidden by Admin");
    assert.equal(t("adminAssetsTab"), "Assets");
    setLang("id");
    for (const key of [
        "communityTitle",
        "communityPublish",
        "accountAssetStatusHidden",
        "accountPublishedAssetsHint",
        "adminAssetsTab",
        "assetModalTitleCreate"
    ]) {
        assert.notEqual(t(key), key, `expected Indonesian translation for ${key}`);
    }
    setLang("en");
});

test("beta.6 upload, avatar, preview, and review queue strings are localized", () => {
    setLang("en");
    assert.equal(t("accountProfilePicture"), "Profile Picture");
    assert.equal(t("assetModeUpload"), "Upload 3D Model");
    assert.equal(t("adminReviewQueueTab"), "Review Queue");
    assert.equal(t("accountAssetStatusPending"), "Pending Review");
    setLang("id");
    for (const key of [
        "accountProfilePicture",
        "accountAvatarHint",
        "assetModePreset",
        "assetModeUpload",
        "assetUploadPendingNotice",
        "accountAssetStatusPending",
        "accountAssetStatusRejected",
        "communityPreview3d",
        "adminReviewQueueTab",
        "adminReviewApprove",
        "adminReviewReject"
    ]) {
        assert.notEqual(t(key), key, `expected Indonesian translation for ${key}`);
    }
    setLang("en");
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

test("User Lookup strings are localized in English and Indonesian", () => {
    setLang("en");
    assert.equal(t("lookupSearchButton"), "Search User");
    assert.equal(t("lookupPlaceholder"), "Enter Roblox username or user ID...");
    assert.equal(t("lookupEmptyState"), "Search a Roblox username or user ID to view profile details.");
    assert.equal(t("lookupFriends"), "Friends");
    assert.equal(t("lookupFollowers"), "Followers");
    assert.equal(t("lookupFollowing"), "Following");
    assert.equal(t("lookupJoined"), "Joined");
    assert.equal(t("lookupNoBio"), "No bio.");
    assert.equal(t("lookupCopied"), "Copied");
    assert.equal(t("lookupOpenInExporter"), "Open in Avatar Exporter");
    assert.equal(t("lookupGroupsCount", { count: 3 }), "Groups (3)");
    assert.equal(t("lookupMembersCount", { count: "1,234" }), "1,234 members");
    assert.equal(t("lookupRankLabel", { rank: 255 }), "Rank 255");
    assert.equal(t("lookupEquippedCount", { count: 10 }), "Equipped Items (10)");
    assert.equal(t("lookupEquippedUnavailable"), "Could not load equipped items.");
    assert.equal(t("lookupEquippedEmpty"), "No equipped items.");
    assert.equal(t("lookupEquippedNoMatches"), "No equipped items match your filter.");
    assert.equal(t("lookupEquippedFilterPlaceholder"), "Filter items or categories...");
    assert.equal(t("lookupEquippedNoThumbnail"), "No thumbnail");
    assert.equal(t("lookupEquippedUnknownName"), "Unknown item");
    assert.equal(t("lookupEquippedThumbAlt", { name: "Hat" }), "Hat thumbnail");
    assert.equal(t("lookupAssetTypeUnknown"), "Item");

    setLang("id");
    assert.equal(t("lookupSearchButton"), "Cari Pengguna");
    assert.equal(t("lookupFriends"), "Teman");
    assert.equal(t("lookupFollowers"), "Pengikut");
    assert.equal(t("lookupFollowing"), "Mengikuti");
    assert.equal(t("lookupJoined"), "Bergabung");
    assert.equal(t("lookupNoBio"), "Tidak ada bio.");
    assert.equal(t("lookupCopied"), "Tersalin");
    assert.equal(t("lookupOpenInExporter"), "Buka di Avatar Exporter");
    assert.equal(t("lookupGroupsCount", { count: 3 }), "Grup (3)");
    assert.equal(t("lookupNotFound"), "Akun Roblox tidak ditemukan.");
    assert.equal(t("lookupRateLimited"), "Terlalu banyak permintaan. Tunggu sebentar lalu coba lagi.");
    assert.equal(t("lookupOffline"), "API sedang offline. Coba lagi sesaat lagi.");
    assert.equal(t("lookupEquippedCount", { count: 10 }), "Item yang Dipakai (10)");
    assert.equal(t("lookupEquippedUnavailable"), "Tidak dapat memuat item yang dipakai.");
    assert.equal(t("lookupEquippedEmpty"), "Tidak ada item yang dipakai.");
    assert.equal(t("lookupEquippedNoMatches"), "Tidak ada item yang cocok dengan filter.");
    assert.equal(t("lookupEquippedFilterPlaceholder"), "Filter item atau kategori...");
    assert.equal(t("lookupEquippedNoThumbnail"), "Tidak ada thumbnail");
    assert.equal(t("lookupEquippedUnknownName"), "Item tidak dikenal");
    assert.equal(t("lookupEquippedThumbAlt", { name: "Hat" }), "Thumbnail Hat");
    assert.equal(t("lookupAssetTypeUnknown"), "Item");
    setLang("en");
});


test("v1.5.0 Roblox Converter strings are localized in EN and ID", () => {
    setLang("en");
    assert.equal(t("navConverter"), "Roblox Converter");
    assert.equal(t("converterTitle"), "Roblox Converter");
    assert.equal(t("converterStageBadge"), "Stage 1");
    assert.equal(t("converterExportBtn"), "Convert & Download");
    assert.equal(t("converterErrorInvalidMagic"), "This does not look like a valid Roblox file (corrupt or wrong format).");
    assert.equal(t("converterErrorExpired"), "This conversion session expired. Upload the file again.");
    assert.equal(t("converterSummarySkippedItem", { className: "MeshPart", reason: "MeshPart not supported", count: 2 }), "MeshPart — MeshPart not supported (2)");
    setLang("id");
    for (const key of [
        "navConverter",
        "converterTitle",
        "converterSubtitle",
        "converterStepUpload",
        "converterStepFilter",
        "converterStepExport",
        "converterDropTitle",
        "converterStageNote",
        "converterSkipTransparent",
        "converterSkipBaseplate",
        "converterCenterOrigin",
        "converterExportBtn",
        "converterPreviewBtn",
        "converterErrorInvalidMagic",
        "converterErrorXxe",
        "converterErrorTimeout",
        "converterErrorExpired",
        "converterSummaryIncluded",
        "converterReason_meshpart_not_supported"
    ]) {
        assert.notEqual(t(key), key, `expected Indonesian translation for ${key}`);
    }
    assert.equal(t("converterStepUpload"), "Unggah");
    setLang("en");
});
