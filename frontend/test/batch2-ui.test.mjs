import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_LANG, setLang, t } from "../i18n.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(root, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
const css = fs.readFileSync(path.join(root, "styles.css"), "utf8");

test("beta.7 shell includes announcement, maintenance, auth-paused, and upload-paused notice hooks", () => {
    assert.match(html, /id="siteAnnouncement"/);
    assert.match(html, /id="siteMaintenanceNotice"/);
    assert.match(html, /id="authSiteNotice"/);
    assert.match(html, /id="assetUploadPausedNotice"/);
    assert.match(html, /v1\.4\.0-beta\.7/);
});

test("beta.7 frontend wires site status, trusted role, inspector, site controls, and asset power tools", () => {
    assert.match(app, /\/api\/site\/status/);
    assert.match(app, /function loadSiteStatus\(\)/);
    assert.match(app, /function renderSiteStatus\(\)/);
    assert.match(app, /accountRoleTrusted/);
    assert.match(app, /function renderAdminSiteControlsContent\(\)/);
    assert.match(app, /function renderAdminInspectorSection\(profile\)/);
    assert.match(app, /function loadAdminInspector\(username\)/);
    assert.match(app, /data-admin-asset-select/);
    assert.match(app, /adminAssetBulkAction/);
    assert.match(app, /adminSaveAssetEdit/);
    assert.match(app, /adminTransferAsset/);
    assert.match(app, /adminDeleteAsset/);
    assert.match(app, /adminPruneSite/);
    assert.match(app, /adminFlushSiteCache/);
    assert.match(css, /\.site-announcement\b/);
    assert.match(css, /\.admin-bulk-bar\b/);
    assert.match(css, /\.admin-inspector-facts\b/);
    assert.match(css, /\.admin-site-toggle-grid\b/);
});

test("beta.7 English and Indonesian strings exist for roles, site controls, inspector, and asset tools", () => {
    setLang("en");
    assert.equal(t("accountRoleTrusted"), "Trusted");
    assert.equal(t("adminSiteControlsTab"), "Site Controls");
    assert.equal(t("adminInspectorTitle"), "User Inspector");
    assert.equal(t("adminAssetBulkApply"), "Apply to selected");
    assert.match(t("siteMaintenanceMode"), /Maintenance mode/);
    assert.equal(t("aboutVersionValue"), "v1.4.0-beta.7");
    setLang("id");
    for (const key of [
        "accountRoleTrusted",
        "adminSiteControlsTab",
        "adminSiteRegistrationsPaused",
        "adminInspectorTitle",
        "adminInspectorDelete",
        "adminAssetBulkApply",
        "adminAssetTransfer",
        "siteRegistrationsPaused",
        "siteApiKeysFrozen",
        "siteUploadsPaused",
        "siteMaintenanceMode",
        "adminTransferInvalidTarget"
    ]) {
        assert.notEqual(t(key), key, `expected Indonesian translation for ${key}`);
    }
    setLang(DEFAULT_LANG);
});

test("beta.7 package and lockfile versions are bumped consistently", () => {
    for (const rel of [
        "package.json",
        "backend/package.json",
        "frontend/package.json",
        "package-lock.json",
        "backend/package-lock.json",
        "frontend/package-lock.json"
    ]) {
        const text = fs.readFileSync(path.join(repoRoot, rel), "utf8");
        assert.match(text, /1\.4\.0-beta\.7/, `${rel} should be 1.4.0-beta.7`);
    }
});
