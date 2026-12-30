import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
const css = fs.readFileSync(path.join(root, "styles.css"), "utf8");

test("Settings page no longer renders the empty GENERAL placeholder", () => {
    assert.doesNotMatch(html, /No general settings yet\./);
    assert.doesNotMatch(html, /settingsGeneral/);
    assert.doesNotMatch(html, /settings-placeholder/);
    assert.doesNotMatch(css, /\.settings-placeholder\b/);
    assert.match(html, /data-i18n="settingsTheme"/);
    assert.match(html, /data-i18n="settingsPreferences"/);
});

test("sidebar active navigation toggles is-active and aria-current for Admin too", () => {
    assert.match(app, /function setActiveNavItem\(viewName\)/);
    assert.match(app, /item\.setAttribute\("aria-current", "page"\)/);
    assert.match(app, /item\.removeAttribute\("aria-current"\)/);
    assert.match(app, /setActiveNavItem\("admin"\)/);
    assert.match(html, /data-view="exporter" aria-current="page"/);
    assert.match(html, /id="navAdmin" data-view="admin"/);
});

test("Edit Profile is a default-closed details section grouping avatar controls with profile fields", () => {
    assert.match(app, /editProfileOpen: false/);
    assert.match(
        app,
        /<details class="account-section account-edit-profile" id="accountEditProfile"\$\{editProfileOpen \? " open" : ""\}>/
    );
    assert.match(app, /accountState\.editProfileOpen = false/);
    const start = app.indexOf("function renderOwnerOverviewContent");
    const end = app.indexOf("async function loadAuthProviders");
    assert.ok(start > -1 && end > start);
    const block = app.slice(start, end);
    assert.ok(block.indexOf('id="accountEditProfile"') < block.indexOf('id="accountAvatarEditor"'));
    assert.ok(block.indexOf('id="accountAvatarEditor"') < block.indexOf('id="accountProfileForm"'));
    assert.match(block, /id="accountAvatarErrors"/);
    assert.match(css, /\.account-edit-profile-body/);
});

test("avatar upload errors surface the backend message and validation list", () => {
    assert.match(app, /function setAccountAvatarError\(message, errors = \[\]\)/);
    assert.ok(app.includes('data && data.errors'));
    assert.match(app, /class="asset-validation-errors"/);
});
