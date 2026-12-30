import { test, expect } from "@playwright/test";

const BASE = "http://127.0.0.1:4599";

async function dismissChangelog(page) {
    const dismiss = page.locator("#changelogDismiss");
    if (await dismiss.isVisible({ timeout: 2000 })) {
        await dismiss.click();
        await page.waitForTimeout(200);
    }
}

function isApiError(text) {
    return text.includes("api.harrycore.web.id") ||
        text.includes("Failed to load resource") ||
        text.includes("net::ERR_FAILED");
}

test.describe("frontend refactor verification", () => {
    test("loads index.html with styles.css and app.js served with correct MIME types", async ({ page }) => {
        const statuses = [];
        const frontendErrors = [];

        page.on("response", (res) => {
            statuses.push({ url: res.url(), status: res.status() });
        });
        page.on("console", (msg) => {
            const text = msg.text();
            if (msg.type() === "error" && !isApiError(text)) {
                frontendErrors.push(text);
            }
        });
        page.on("pageerror", (err) => {
            frontendErrors.push(err.message);
        });

        const res = await page.goto(BASE, { waitUntil: "domcontentloaded" });
        expect(res.status()).toBe(200);

        // Zero 404s for frontend resources
        const notFound = statuses.filter((s) => s.status === 404);
        expect(notFound).toEqual([]);

        // Verify MIME types via headers
        const cssRes = await page.request.get(`${BASE}/styles.css`);
        expect(cssRes.headers()["content-type"]).toContain("text/css");
        const jsRes = await page.request.get(`${BASE}/app.js`);
        expect(jsRes.headers()["content-type"]).toContain("javascript");

        // Zero frontend console errors
        await page.waitForTimeout(500);
        expect(frontendErrors).toEqual([]);
    }, 30000);

    test("footer pinned to viewport bottom on short pages (Community Assets / About Website)", async ({ page }) => {
        const frontendErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                frontendErrors.push(msg.text());
            }
        });
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);

        const footer = page.locator("footer");

        // Try Community Assets first (shortest page), fall back to About Website
        const communityNav = page.locator('button.nav-item[data-view="community"]');
        await communityNav.click();
        await page.waitForTimeout(300);

        const fits = await page.evaluate(() => document.body.clientHeight <= window.innerHeight);
        if (fits) {
            const vp = await page.evaluate(() => window.innerHeight);
            const footerRect = await footer.boundingBox();
            expect(footerRect).toBeTruthy();
            const footerBottom = footerRect.y + footerRect.height;
            // Allow small tolerance for vh vs innerHeight rounding differences
            expect(Math.abs(footerBottom - vp)).toBeLessThanOrEqual(20);
        }

        // Also try About Website
        const aboutNav = page.locator('button.nav-item[data-view="about"]');
        await aboutNav.click();
        await page.waitForTimeout(300);

        const fits2 = await page.evaluate(() => document.body.clientHeight <= window.innerHeight);
        if (fits2) {
            const vp2 = await page.evaluate(() => window.innerHeight);
            const footerRect2 = await footer.boundingBox();
            expect(footerRect2).toBeTruthy();
            const footerBottom2 = footerRect2.y + footerRect2.height;
            expect(Math.abs(footerBottom2 - vp2)).toBeLessThanOrEqual(20);
        }

        await page.waitForTimeout(500);
        expect(frontendErrors).toEqual([]);
    }, 30000);

    test.describe("desktop 1280x800", () => {
        test.use({ viewport: { width: 1280, height: 800 } });

        test("debug closed shows ◇ diamond; open hides ◇ and shows ◆ header with zero overlap", async ({ page }) => {
            const frontendErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    frontendErrors.push(msg.text());
                }
            });
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);

            const toggle = page.locator("#viewerSidebarToggle");
            await expect(toggle).toBeVisible();
            await expect(toggle).toHaveText("◇");
            await expect(toggle).toHaveAttribute("title", "Open Debug Panel");

            // Click to open
            await toggle.click();
            await page.waitForTimeout(300);

            // ◇ button hidden when open
            await expect(toggle).toBeHidden();

            // ◆ close button visible in header
            const closeBtn = page.locator("#viewerSidebarClose");
            await expect(closeBtn).toBeVisible();
            await expect(closeBtn).toHaveText("◆");
            await expect(closeBtn).toHaveAttribute("title", "Close Debug Panel");

            // Zero overlap: DEBUG heading and ◆ close button in flex row
            const header = page.locator(".debug-header");
            await expect(header).toBeVisible();
            const heading = page.locator(".debug-heading");
            await expect(heading).toHaveText("DEBUG");

            // Compute positions: heading and close button should not overlap
            const headingBox = await heading.boundingBox();
            const closeBox = await closeBtn.boundingBox();
            expect(headingBox).toBeTruthy();
            expect(closeBox).toBeTruthy();
            const headingRight = headingBox.x + headingBox.width;
            const closeLeft = closeBox.x;
            expect(headingRight).toBeLessThanOrEqual(closeLeft + 1);

            // Close the panel
            await closeBtn.click();
            await page.waitForTimeout(300);
            await expect(toggle).toBeVisible();
            await expect(toggle).toHaveText("◇");

            await page.waitForTimeout(500);
            expect(frontendErrors).toEqual([]);
        }, 30000);

        test("sidebar shows Community Assets without WIP + About Website; zero Developer Mode", async ({ page }) => {
            const frontendErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    frontendErrors.push(msg.text());
                }
            });
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);

            const communityNav = page.locator('button.nav-item[data-view="community"]');
            await expect(communityNav).toBeVisible();
            await expect(communityNav.locator(".nav-badge")).toHaveCount(0);

            const aboutNav = page.locator('button.nav-item[data-view="about"]');
            await expect(aboutNav).toBeVisible();

            // No Developer Mode anywhere
            const devText = page.locator("text=Developer Mode");
            await expect(devText).toHaveCount(0);

            await communityNav.click();
            await page.waitForTimeout(300);
            await expect(page.locator("#view-community")).toBeVisible();
            await expect(page.locator("#communityPublishBtn")).toBeVisible();
            const locked = page.locator("#communityLocked");
            await expect(locked).toHaveCount(0);

            await page.waitForTimeout(500);
            expect(frontendErrors).toEqual([]);
        }, 30000);

        test("Settings tiles render across Theme/Preferences/Advanced with Apply+Unset", async ({ page }) => {
            const frontendErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    frontendErrors.push(msg.text());
                }
            });
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);

            const settingsNav = page.locator('button.nav-item[data-view="settings"]');
            await settingsNav.click();
            await page.waitForTimeout(300);

            // Section headings (use h3 for the heading to avoid conflict with strong)
            await expect(page.locator("h3:text('Theme')")).toBeVisible();
            await expect(page.locator("h3:text('Preferences')")).toBeVisible();
            await expect(page.locator("h3:text('Advanced')")).toBeVisible();
            // The empty GENERAL placeholder was removed from Settings.
            await expect(page.locator("#view-settings")).not.toContainText("No general settings yet.");
            await expect(page.locator("#view-settings .settings-placeholder")).toHaveCount(0);
            await expect(page.locator("#view-settings .settings-section h3", { hasText: /^General$/ })).toHaveCount(0);

            // Tiles
            await expect(page.locator("#settingsTheme")).toBeVisible();
            await expect(page.locator("#settingsPreferredFormat")).toBeVisible();
            await expect(page.locator("#settingsPreferredSubdivision")).toBeVisible();
            await expect(page.locator("#settingsPreferredRigVersion")).toBeVisible();
            await expect(page.locator("#settingsBendAllByDefault")).toBeVisible();
            await expect(page.locator("#settingsExportName")).toBeVisible();
            await expect(page.locator("#applyExportName")).toBeVisible();
            await expect(page.locator("#settingsApiBaseUrl")).toBeVisible();
            await expect(page.locator("#applyApiBaseUrl")).toBeVisible();
            await expect(page.locator("#unsetApiBaseUrl")).toBeVisible();

            // No Developer Mode / Changelog in Settings
            await expect(page.locator("text=Developer Mode")).toHaveCount(0);
            await expect(page.locator("#settingsChangelogBtn")).toHaveCount(0);

            await page.waitForTimeout(500);
            expect(frontendErrors).toEqual([]);
        }, 30000);

        test("theme switching changes body bg/text colors (dark→light→blue)", async ({ page }) => {
            const frontendErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    frontendErrors.push(msg.text());
                }
            });
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const settingsNav = page.locator('button.nav-item[data-view="settings"]');
            await settingsNav.click();
            await page.waitForTimeout(300);

            const themeSelect = page.locator("#settingsTheme");
            const body = page.locator("body");

            // Default dark (Obsidian): #09090b bg, #e4e4e7 text
            await expect(body).toHaveCSS("background-color", /rgb\(9, 9, 11\)/);
            await expect(body).toHaveCSS("color", /rgb\(228, 228, 231\)/);

            // Switch to light (Daylight): #f4f4f5 bg, #18181b text
            await themeSelect.selectOption("light");
            await page.waitForTimeout(100);
            await expect(body).toHaveCSS("background-color", /rgb\(244, 244, 245\)/);
            await expect(body).toHaveCSS("color", /rgb\(24, 24, 27\)/);

            // Switch to blue (Midnight): #0b1220 bg, #e2e8f0 text
            await themeSelect.selectOption("blue");
            await page.waitForTimeout(100);
            await expect(body).toHaveCSS("background-color", /rgb\(11, 18, 32\)/);
            await expect(body).toHaveCSS("color", /rgb\(226, 232, 240\)/);

            await page.waitForTimeout(500);
            expect(frontendErrors).toEqual([]);
        }, 30000);

        test("zero horizontal overflow on desktop", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
            const innerWidth = await page.evaluate(() => window.innerWidth);
            expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
        }, 30000);

        test("footer width fills main column, 1px border, zero left margin", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const communityNav = page.locator('button.nav-item[data-view="community"]');
            await communityNav.click();
            await page.waitForTimeout(300);
            const collapseBtn = page.locator("#sidebarCollapse");
            if (await collapseBtn.isVisible()) {
                await collapseBtn.click();
                await page.waitForTimeout(300);
            }
            const footer = page.locator("footer");
            const parentRect = await page.evaluate(() => {
                const footer = document.querySelector("footer");
                const main = document.querySelector(".app-main");
                return { footerWidth: footer.getBoundingClientRect().width, parentWidth: main.getBoundingClientRect().width };
            });
            expect(Math.abs(parentRect.footerWidth - parentRect.parentWidth)).toBeLessThanOrEqual(2);
            const computedFooter = await page.evaluate(() => {
                const footer = document.querySelector("footer");
                const cs = getComputedStyle(footer);
                return { borderTopWidth: cs.borderTopWidth, marginLeft: cs.marginLeft };
            });
            expect(computedFooter.borderTopWidth).toBe("1px");
            expect(computedFooter.marginLeft).toBe("0px");
        }, 30000);

        test("View Changelog button stays compact next to version", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const settingsNav = page.locator('button.nav-item[data-view="settings"]');
            await settingsNav.click();
            await page.waitForTimeout(300);
            const changelogBtn = page.locator("#footerChangelogBtn");
            await expect(changelogBtn).toBeVisible();
            const btnBox = await changelogBtn.boundingBox();
            expect(btnBox).toBeTruthy();
            expect(btnBox.height).toBeLessThanOrEqual(26);
        }, 30000);

        test("disabled Separate assets checkbox has visible border and opacity", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const settingsNav = page.locator('button.nav-item[data-view="settings"]');
            await settingsNav.click();
            await page.waitForTimeout(300);
            await page.locator("#settingsPreferredFormat").selectOption("obj");
            await page.waitForTimeout(200);
            const separateCb = page.locator("#separateAssets");
            await expect(separateCb).toBeDisabled();
            const computed = await page.evaluate(() => {
                const cb = document.querySelector("#separateAssets");
                const cs = getComputedStyle(cb);
                return { borderTopWidth: cs.borderTopWidth, opacity: cs.opacity };
            });
            expect(computed.borderTopWidth).not.toBe("0px");
            expect(parseFloat(computed.opacity)).toBeGreaterThanOrEqual(0.5);
        }, 30000);

        test("sidebar toggle buttons appear on all pages", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);

            // On Settings page the sidebar open button must still exist in DOM
            const settingsNav = page.locator('button.nav-item[data-view="settings"]');
            await settingsNav.click();
            await page.waitForTimeout(300);

            const openBtn = page.locator("#sidebarOpenBtn");
            await expect(openBtn).toHaveCount(1);

            // Collapse button inside sidebar always present
            const collapseBtn = page.locator("#sidebarCollapse");
            await expect(collapseBtn).toHaveCount(1);

            // On mobile-sized sidebar closed, open button visible
            const collapseBtn2 = page.locator("#sidebarCollapse");
            if (await collapseBtn2.isVisible()) {
                await collapseBtn2.click();
                await page.waitForTimeout(300);
                await expect(openBtn).toBeVisible();
            }
        }, 30000);

        test("sidebar Settings nav item has no WIP badge", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const settingsNav = page.locator('button.nav-item[data-view="settings"]');
            await expect(settingsNav).toBeVisible();
            const wipBadge = settingsNav.locator(".nav-badge");
            await expect(wipBadge).toHaveCount(0);
        }, 30000);
    });

    test.describe("mobile 390x844", () => {
        test.use({ viewport: { width: 390, height: 844 } });

        test("footer pinned to viewport bottom on short pages (Community Assets)", async ({ page }) => {
            const frontendErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    frontendErrors.push(msg.text());
                }
            });
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);

            // On mobile the sidebar is closed; open it and go to Community Assets
            const openBtn = page.locator("#sidebarOpenBtn");
            if (await openBtn.isVisible()) {
                await openBtn.click();
                await page.waitForTimeout(300);
            }
            const communityNav = page.locator('button.nav-item[data-view="community"]');
            await communityNav.click();
            await page.waitForTimeout(300);

            const footer = page.locator("footer");
            const fits = await page.evaluate(() => document.body.clientHeight <= window.innerHeight);
            if (fits) {
                const vp = await page.evaluate(() => window.innerHeight);
                const footerRect = await footer.boundingBox();
                expect(footerRect).toBeTruthy();
                const footerBottom = footerRect.y + footerRect.height;
                expect(Math.abs(footerBottom - vp)).toBeLessThanOrEqual(20);
            }

            expect(frontendErrors).toEqual([]);
        }, 30000);

        test("zero horizontal overflow on mobile", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
            const innerWidth = await page.evaluate(() => window.innerWidth);
            expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
        }, 30000);

        test("footer width fills main column, 1px border, zero left margin (mobile)", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const openBtn = page.locator("#sidebarOpenBtn");
            if (await openBtn.isVisible()) {
                await openBtn.click();
                await page.waitForTimeout(300);
            }
            const communityNav = page.locator('button.nav-item[data-view="community"]');
            await communityNav.click();
            await page.waitForTimeout(300);
            const footer = page.locator("footer");
            const parentRect = await page.evaluate(() => {
                const footer = document.querySelector("footer");
                const main = document.querySelector(".app-main");
                return { footerWidth: footer.getBoundingClientRect().width, parentWidth: main.getBoundingClientRect().width };
            });
            expect(Math.abs(parentRect.footerWidth - parentRect.parentWidth)).toBeLessThanOrEqual(2);
            const computedFooter = await page.evaluate(() => {
                const footer = document.querySelector("footer");
                const cs = getComputedStyle(footer);
                return { borderTopWidth: cs.borderTopWidth, marginLeft: cs.marginLeft };
            });
            expect(computedFooter.borderTopWidth).toBe("1px");
            expect(computedFooter.marginLeft).toBe("0px");
        }, 30000);

        test("View Changelog button stays compact next to version (mobile)", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const openBtn = page.locator("#sidebarOpenBtn");
            if (await openBtn.isVisible()) {
                await openBtn.click();
                await page.waitForTimeout(300);
            }
            const settingsNav = page.locator('button.nav-item[data-view="settings"]');
            await settingsNav.click();
            await page.waitForTimeout(300);
            const changelogBtn = page.locator("#footerChangelogBtn");
            await expect(changelogBtn).toBeVisible();
            const btnBox = await changelogBtn.boundingBox();
            expect(btnBox).toBeTruthy();
            expect(btnBox.height).toBeLessThanOrEqual(26);
        }, 30000);

        test("disabled Separate assets checkbox has visible border and opacity (mobile)", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const openBtn = page.locator("#sidebarOpenBtn");
            if (await openBtn.isVisible()) {
                await openBtn.click();
                await page.waitForTimeout(300);
            }
            const settingsNav = page.locator('button.nav-item[data-view="settings"]');
            await settingsNav.click();
            await page.waitForTimeout(300);
            await page.locator("#settingsPreferredFormat").selectOption("obj");
            await page.waitForTimeout(200);
            const separateCb = page.locator("#separateAssets");
            await expect(separateCb).toBeDisabled();
            const computed = await page.evaluate(() => {
                const cb = document.querySelector("#separateAssets");
                const cs = getComputedStyle(cb);
                return { borderTopWidth: cs.borderTopWidth, opacity: cs.opacity };
            });
            expect(computed.borderTopWidth).not.toBe("0px");
            expect(parseFloat(computed.opacity)).toBeGreaterThanOrEqual(0.5);
        }, 30000);

        test("sidebar Settings nav item has no WIP badge (mobile)", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const openBtn = page.locator("#sidebarOpenBtn");
            if (await openBtn.isVisible()) {
                await openBtn.click();
                await page.waitForTimeout(300);
            }
            const settingsNav = page.locator('button.nav-item[data-view="settings"]');
            await expect(settingsNav).toBeVisible();
            const wipBadge = settingsNav.locator(".nav-badge");
            await expect(wipBadge).toHaveCount(0);
        }, 30000);

        test("sidebar toggle buttons appear on all pages (mobile)", async ({ page }) => {
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            const openBtn = page.locator("#sidebarOpenBtn");
            if (await openBtn.isVisible()) {
                await openBtn.click();
                await page.waitForTimeout(300);
            }
            const settingsNav = page.locator('button.nav-item[data-view="settings"]');
            await settingsNav.click();
            await page.waitForTimeout(300);
            const openBtn2 = page.locator("#sidebarOpenBtn");
            await expect(openBtn2).toHaveCount(1);
            const collapseBtn = page.locator("#sidebarCollapse");
            await expect(collapseBtn).toHaveCount(1);
        }, 30000);
    });
});

// ---- Batch 2 regression coverage ----

const MOCK_OBJ = [
    "v 0 0 0",
    "v 1 0 0",
    "v 0 1 0",
    "vt 0 0",
    "vt 1 0",
    "vt 0 1",
    "vn 0 0 -1",
    "usemtl cloth",
    "o Head",
    "g Head",
    "f 1/1/1 2/2/1 3/3/1",
    ""
].join("\n");

const MOCK_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z0ZkAAAAASUVORK5CYII=",
    "base64"
);

function mockProfiles() {
    return {
        layered: {
            id: "111",
            username: "layered",
            displayName: "Layered",
            rigType: "R15",
            compatibility: {
                status: "compatible",
                matched: 15,
                expected: 15,
                missing: [],
                hasLayeredClothing: true
            }
        },
        classic: {
            id: "222",
            username: "classic",
            displayName: "Classic",
            rigType: "R6",
            compatibility: {
                status: "compatible",
                matched: 6,
                expected: 6,
                missing: [],
                hasLayeredClothing: false
            }
        },
        model: {
            id: "333",
            username: "model",
            displayName: "Model",
            rigType: "R15",
            compatibility: {
                status: "compatible",
                matched: 15,
                expected: 15,
                missing: [],
                hasLayeredClothing: false
            }
        }
    };
}

async function installMockApi(page, {
    profiles = mockProfiles(),
    obj = MOCK_OBJ,
    mtl = "newmtl cloth\nKd 1 1 1\n",
    onAsset = null,
    onConvert = null
} = {}) {
    const byId = new Map(Object.values(profiles).map((p) => [p.id, p]));
    const byUsername = new Map(Object.values(profiles).map((p) => [p.username, p]));

    await page.route("**/api/health", async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ status: "ok", version: "test" })
        });
    });
    await page.route("**/api/auth/me", async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ success: true, authenticated: false, user: null })
        });
    });
    await page.route("**/api/auth/providers", async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                authEnabled: false,
                passkeys: false,
                discord: false
            })
        });
    });
    await page.route("**/api/site/status", async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                registrationsPaused: false,
                apiKeysFrozen: false,
                uploadsPaused: false,
                queuesPaused: false,
                maintenanceMode: false,
                announcement: { enabled: false, level: "info", message: "" }
            })
        });
    });
    await page.route(/\/api\/community\/assets(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ success: true, assets: [], total: 0, page: 1, limit: 12 })
        });
    });
    await page.route("**/api/roblox/user", async (route) => {
        let username = "";
        try {
            username = route.request().postDataJSON()?.username || "";
        } catch {
            username = "";
        }
        const profile = byUsername.get(username) || profiles.model;
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                user: {
                    id: profile.id,
                    username: profile.username,
                    displayName: profile.displayName
                }
            })
        });
    });
    await page.route("**/api/roblox/download/**", async (route) => {
        const id = decodeURIComponent(
            route.request().url().split("/download/")[1].split(/[?#]/)[0]
        );
        const profile = byId.get(id) || profiles.model;
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                files: ["avatar.obj", "avatar.mtl"],
                totalSize: obj.length + mtl.length,
                textureCount: 0,
                rigType: profile.rigType,
                compatibility: profile.compatibility
            })
        });
    });
    await page.route("**/api/roblox/parts/**", async (route) => {
        const id = decodeURIComponent(
            route.request().url().split("/parts/")[1].split(/[?#]/)[0]
        );
        const profile = byId.get(id) || profiles.model;
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                rigType: profile.rigType,
                compatibility: profile.compatibility,
                groups: [],
                bones: []
            })
        });
    });
    await page.route("**/assets/**", async (route) => {
        const clean = route.request().url().split(/[?#]/)[0];
        if (onAsset && await onAsset(route, clean)) {
            return;
        }
        if (clean.endsWith("/avatar.mtl")) {
            await route.fulfill({ status: 200, contentType: "text/plain", body: mtl });
        } else if (clean.endsWith("/avatar.obj")) {
            await route.fulfill({ status: 200, contentType: "text/plain", body: obj });
        } else if (/\/texture\d+\.png$/i.test(clean)) {
            await route.fulfill({ status: 200, contentType: "image/png", body: MOCK_PNG });
        } else {
            await route.fulfill({ status: 404, body: "" });
        }
    });
    await page.route("**/api/roblox/convert/**", async (route) => {
        if (onConvert) {
            await onConvert(route);
            return;
        }
        await route.fulfill({
            status: 200,
            contentType: "model/gltf-binary",
            body: Buffer.from("glb")
        });
    });
}

async function searchFor(page, username) {
    await page.locator("#searchInput").fill(username);
    await page.locator("#searchButton").click();
    await expect(page.locator("#status")).toContainText("3D model loaded successfully!", {
        timeout: 15000
    });
}

async function patchThreeTextureDispose(page) {
    await page.evaluate(async () => {
        const THREE = await import("https://cdn.jsdelivr.net/npm/three@0.180.0/build/three.module.js");
        window.__disposedTextures = 0;
        const original = THREE.Texture.prototype.dispose;
        THREE.Texture.prototype.dispose = function (...args) {
            window.__disposedTextures += 1;
            return original.apply(this, args);
        };
    });
}

test.describe("batch 2 regressions", () => {
    test("bounding box toggle, live FPS, and flipped-normals badge stay synced", async ({ page }) => {
        await installMockApi(page);
        await page.goto(`${BASE}/?debug=1`, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#apiStatusText")).toContainText("API Online", { timeout: 15000 });

        await searchFor(page, "model");
        await expect(page.locator("#flipWarning")).toBeVisible();

        await page.locator("#viewerSidebarToggle").click();
        await expect(page.locator("#viewerSidebar")).toBeVisible();

        // Live FPS uses the real HTML id.
        await expect(page.locator("#sidebarDbgFps")).toHaveText(/^\d+$/, { timeout: 5000 });

        // Bounding-box toggle actually creates/removes the helper.
        const bbox = page.locator("#sidebarDebugBBox");
        await bbox.check();
        await expect.poll(() => page.evaluate(() => window.__AAE_DEBUG__.state().boundingBox)).toBe(true);
        await bbox.uncheck();
        await expect.poll(() => page.evaluate(() => window.__AAE_DEBUG__.state().boundingBox)).toBe(false);

        // Close the drawer so the warning badge is clickable, then verify the
        // sidebar checkbox stays synced with the warning-badge toggle.
        await page.locator("#viewerSidebarClose").click();
        const backface = page.locator("#sidebarBackfaceCulling");
        await expect(backface).toBeChecked();
        await page.locator("#flipWarning").click();
        await expect(backface).not.toBeChecked();
        expect(await page.evaluate(() => window.__AAE_DEBUG__.state().backfaceCulling)).toBe(false);
        await page.locator("#flipWarning").click();
        await expect(backface).toBeChecked();
    }, 30000);

    test("settings persistence keeps sequential changes and restores export name", async ({ page }) => {
        await installMockApi(page);
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#apiStatusText")).toContainText("API Online", { timeout: 15000 });

        await page.locator('button.nav-item[data-view="settings"]').click();
        await page.locator("#settingsPreferredFormat").selectOption("fbx");
        await page.locator("#settingsPreferredSubdivision").selectOption("2");
        const prefs = await page.evaluate(() => JSON.parse(localStorage.getItem("aae_prefs") || "{}"));
        expect(prefs.format).toBe("fbx");
        expect(prefs.subdivision).toBe("2");

        await page.locator("#settingsExportName").fill("saved_export");
        await page.locator("#applyExportName").click();
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(page.locator("#apiStatusText")).toContainText("API Online", { timeout: 15000 });
        await page.locator('button.nav-item[data-view="settings"]').click();
        await expect(page.locator("#settingsExportName")).toHaveValue("saved_export");
        await expect(page.locator("#exportName")).toHaveValue("saved_export");
    }, 30000);

    test("export filename uses {userId}, migrates legacy {user-id}, and preview avoids duplicate ID", async ({ page }) => {
        await installMockApi(page);
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await page.evaluate(() => {
            localStorage.setItem("aae_prefs", JSON.stringify({ exportName: "{username}_{user-id}" }));
        });
        await page.reload({ waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await page.locator('button.nav-item[data-view="settings"]').click();

        const input = page.locator("#settingsExportName");
        await expect(input).toHaveValue("{username}_{userId}");
        await expect(input).toHaveAttribute("placeholder", "{username}_{userId}");
        await expect(page.locator("#exportName")).toHaveValue("{username}_{userId}");
        await expect(page.locator('[data-i18n="settingsFilenameTip"]')).toContainText("{userId}");
        await expect(page.locator('[data-i18n="settingsFilenameTip"]')).not.toContainText("{user-id}");
        await expect(page.locator("#settingsFilenamePreview")).toHaveText("0xHarry_4437958744.glb");
        await expect(page.locator("#settingsFilenamePreview")).not.toContainText("4437958744_4437958744");
        expect(await page.evaluate(() =>
            JSON.parse(localStorage.getItem("aae_prefs") || "{}").exportName
        )).toBe("{username}_{userId}");

        await page.locator("#settingsPreferredFormat").selectOption("fbx");
        await expect(page.locator("#settingsFilenamePreview")).toHaveText("0xHarry_4437958744.fbx");
        await input.fill("0xHarry_4437958744");
        await expect(page.locator("#settingsFilenamePreview")).toHaveText("0xHarry_4437958744.fbx");
        await page.locator("#settingsPreferredFormat").selectOption("obj");
        await expect(page.locator("#settingsFilenamePreview")).toHaveText("0xHarry_4437958744.zip");
    }, 30000);

    test("Unset switches back to the default API and reloads", async ({ page }) => {
        const healthUrls = [];
        await page.route("**/api/health", async (route) => {
            healthUrls.push(route.request().url());
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ version: "1" })
            });
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#apiStatusText")).toContainText("API Online", { timeout: 15000 });

        await page.evaluate(() => {
            localStorage.setItem("aae_api_base_url", "https://custom.example.test");
        });
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect.poll(() => healthUrls.some((u) => u.includes("custom.example.test"))).toBe(true);

        await page.locator('button.nav-item[data-view="settings"]').click();
        await expect(page.locator('[data-i18n="settingsApiBaseUrlHint"]')).toContainText("reload the page");
        const beforeUnset = healthUrls.length;
        await Promise.all([
            page.waitForNavigation({ waitUntil: "domcontentloaded" }),
            page.locator("#unsetApiBaseUrl").click()
        ]);
        await expect.poll(() =>
            healthUrls.slice(beforeUnset).some((u) => u === `${BASE}/api/health`)
        ).toBe(true);
        expect(await page.evaluate(() => localStorage.getItem("aae_api_base_url"))).toBeNull();
    }, 30000);

    test("non-JSON 200 health response is treated as offline", async ({ page }) => {
        await page.route("**/api/health", async (route) => {
            await route.fulfill({
                status: 200,
                contentType: "text/html",
                body: "<html><body>captive portal</body></html>"
            });
        });
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#apiStatusText")).toHaveText("API Offline", { timeout: 15000 });
        await expect(page.locator("#status")).toHaveText("API Offline");
        await expect(page.locator("#apiStatus")).toHaveClass(/offline/);
    }, 30000);

    test("Bend accessories resets when switching from layered to classic", async ({ page }) => {
        await installMockApi(page);
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#apiStatusText")).toContainText("API Online", { timeout: 15000 });

        await searchFor(page, "layered");
        await expect(page.locator("#bendAccessories")).toBeChecked();
        await searchFor(page, "classic");
        await expect(page.locator("#bendAccessories")).not.toBeChecked();
    }, 30000);

    test("failed OBJ load disposes loaded MTL textures", async ({ page }) => {
        await installMockApi(page, {
            mtl: "newmtl cloth\nKd 1 1 1\nmap_Kd texture1.png\n",
            onAsset: async (route, clean) => {
                if (clean.endsWith("/avatar.obj")) {
                    await route.fulfill({ status: 500, contentType: "text/plain", body: "boom" });
                    return true;
                }
                return false;
            }
        });
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#apiStatusText")).toContainText("API Online", { timeout: 15000 });
        await patchThreeTextureDispose(page);

        await page.locator("#searchInput").fill("model");
        await page.locator("#searchButton").click();
        await expect(page.locator("#status")).toContainText("Failed to load OBJ model.", { timeout: 15000 });
        await expect.poll(() => page.evaluate(() => window.__disposedTextures)).toBeGreaterThan(0);
    }, 30000);

    test("superseded model load disposes stale MTL textures", async ({ page }) => {
        let releaseFirstObj;
        const firstObjGate = new Promise((resolve) => { releaseFirstObj = resolve; });
        let markFirstObjStarted;
        const firstObjStarted = new Promise((resolve) => { markFirstObjStarted = resolve; });

        await installMockApi(page, {
            mtl: "newmtl cloth\nKd 1 1 1\nmap_Kd texture1.png\n",
            onAsset: async (route, clean) => {
                if (clean.includes("/assets/333/avatar.obj")) {
                    markFirstObjStarted();
                    await firstObjGate;
                    await route.fulfill({ status: 200, contentType: "text/plain", body: MOCK_OBJ });
                    return true;
                }
                return false;
            }
        });
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#apiStatusText")).toContainText("API Online", { timeout: 15000 });
        await patchThreeTextureDispose(page);

        await page.locator("#searchInput").fill("model");
        await page.locator("#searchButton").click();
        await firstObjStarted;
        await expect(page.locator("#searchButton")).toBeEnabled({ timeout: 15000 });

        await page.locator("#searchInput").fill("classic");
        await page.locator("#searchButton").click();
        await expect(page.locator("#status")).toContainText("3D model loaded successfully!", { timeout: 15000 });

        releaseFirstObj();
        await expect.poll(() => page.evaluate(() => window.__disposedTextures)).toBeGreaterThan(0);
    }, 30000);

    test("WebGL context restore replays status interpolation params", async ({ page }) => {
        let releaseConvert;
        const convertGate = new Promise((resolve) => { releaseConvert = resolve; });
        let markConvertStarted;
        const convertStarted = new Promise((resolve) => { markConvertStarted = resolve; });

        await installMockApi(page, {
            onConvert: async (route) => {
                markConvertStarted();
                await convertGate;
                await route.fulfill({
                    status: 200,
                    contentType: "model/gltf-binary",
                    body: Buffer.from("glb")
                });
            }
        });
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#apiStatusText")).toContainText("API Online", { timeout: 15000 });
        await searchFor(page, "model");

        await page.locator("#downloadToggle").click();
        await page.locator('.dropdown-item[data-format="glb"]').click();
        await page.locator("#downloadButton").click();
        await convertStarted;
        await expect(page.locator("#status")).toContainText("Converting model to GLB...");

        await page.evaluate(() => {
            const canvas = document.querySelector("#viewer canvas");
            canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
            canvas.dispatchEvent(new Event("webglcontextrestored"));
        });
        await expect(page.locator("#status")).toContainText("Converting model to GLB...");
        await expect(page.locator("#status")).not.toContainText("{{format}}");
        releaseConvert();
    }, 30000);
});

// ---- Batch 4 regression coverage ----

test.describe("batch 4 regressions", () => {
    test("CSP header allows CDN modules and produces zero policy violations", async ({ page }) => {
        await page.addInitScript(() => {
            window.__cspViolations = [];
            document.addEventListener("securitypolicyviolation", (event) => {
                window.__cspViolations.push({
                    directive: event.violatedDirective,
                    blockedURI: event.blockedURI,
                    sourceFile: event.sourceFile
                });
            });
        });
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });

        const res = await page.goto(BASE, { waitUntil: "domcontentloaded" });
        expect(res.status()).toBe(200);
        const csp = res.headers()["content-security-policy"] || "";
        expect(csp).toContain("script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net");
        expect(csp).toContain("img-src 'self' data: blob: https: http://localhost:* http://127.0.0.1:*");
        expect(csp).toContain("connect-src 'self' https: http://localhost:* http://127.0.0.1:*");

        // Wait for module imports from jsDelivr to execute.
        await page.waitForTimeout(1500);
        const violations = await page.evaluate(() => window.__cspViolations || []);
        expect(violations).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 30000);

    test("pending API test flag shows a localized health toast", async ({ page }) => {
        await page.route("**/api/health", async (route) => {
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ status: "online", version: "1.3.1" })
            });
        });
        await page.addInitScript(() => {
            localStorage.setItem("aae_api_pending_test", "1");
            localStorage.setItem("aae_lang", "id");
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#toasts .toast")).toContainText(
            "Pemeriksaan API berhasil (v1.3.1).",
            { timeout: 15000 }
        );
    }, 30000);

    test("statusDownloaded uses the success class instead of is-waiting", async ({ page }) => {
        await installMockApi(page);
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#apiStatusText")).toContainText("API Online", { timeout: 15000 });
        await searchFor(page, "model");

        await page.locator("#downloadButton").click();
        const statusEl = page.locator("#status");
        await expect(statusEl).toContainText("Assets downloaded! Loading 3D preview...", {
            timeout: 15000
        });
        await expect(statusEl).toHaveClass(/is-success/);
        await expect(statusEl).not.toHaveClass(/is-waiting/);
    }, 30000);

    test("mobile sidebar syncs aria-expanded, closes on Escape/backdrop, and locks scroll", async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);

        const openBtn = page.locator("#sidebarOpenBtn");
        const collapseBtn = page.locator("#sidebarCollapse");
        const backdrop = page.locator("#sidebarBackdrop");
        const body = page.locator("body");

        await expect(openBtn).toBeVisible();
        await expect(openBtn).toHaveAttribute("aria-expanded", "false");
        await expect(collapseBtn).toHaveAttribute("aria-expanded", "false");
        await expect(backdrop).toBeHidden();

        await openBtn.click();
        await expect(body).toHaveClass(/sidebar-open/);
        await expect(openBtn).toHaveAttribute("aria-expanded", "true");
        await expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
        await expect(backdrop).toBeVisible();
        expect(await body.evaluate((el) => getComputedStyle(el).overflowY)).toBe("hidden");

        await page.keyboard.press("Escape");
        await expect(body).not.toHaveClass(/sidebar-open/);
        await expect(openBtn).toHaveAttribute("aria-expanded", "false");
        await expect(collapseBtn).toHaveAttribute("aria-expanded", "false");
        await expect(backdrop).toBeHidden();

        await openBtn.click();
        await expect(backdrop).toBeVisible();
        await page.mouse.click(350, 400);
        await expect(body).not.toHaveClass(/sidebar-open/);
        await expect(openBtn).toHaveAttribute("aria-expanded", "false");
        await expect(backdrop).toBeHidden();
    }, 30000);
});

// ---- Batch 5 regression coverage: mobile account card, themes, accents ----

function parseRgb(color) {
    const match = String(color).match(/rgba?\(([^)]+)\)/);
    if (!match) {
        throw new Error(`unsupported color format: ${color}`);
    }
    const parts = match[1].split(",").map((part) => Number(part.trim()));
    return parts.slice(0, 3);
}

function relativeLuminance(rgb) {
    const [r, g, b] = rgb.map((channel) => {
        const value = channel / 255;
        return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(foreground, background) {
    const a = relativeLuminance(parseRgb(foreground));
    const b = relativeLuminance(parseRgb(background));
    const light = Math.max(a, b);
    const dark = Math.min(a, b);
    return (light + 0.05) / (dark + 0.05);
}

const LONG_DISPLAY_NAME = "SuperLongDisplayNameWithoutSpaces".repeat(5);
const LONG_USERNAME = "very_long_username_segment_".repeat(5);

test.describe("batch 5 regressions", () => {
    const accountViewports = [
        { name: "desktop 1280x800", width: 1280, height: 800 },
        { name: "mobile 390x844", width: 390, height: 844 },
        { name: "mobile 360x740", width: 360, height: 740 }
    ];

    for (const viewport of accountViewports) {
        test(`account card stays inside preview and avoids Debug toggle (${viewport.name})`, async ({ page }) => {
            await page.setViewportSize({ width: viewport.width, height: viewport.height });
            const longProfile = {
                id: "999888777",
                username: LONG_USERNAME,
                displayName: LONG_DISPLAY_NAME,
                rigType: "R15",
                compatibility: {
                    status: "compatible",
                    matched: 15,
                    expected: 15,
                    missing: [],
                    hasLayeredClothing: false
                }
            };
            await installMockApi(page, { profiles: { long: longProfile } });
            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await searchFor(page, LONG_USERNAME);

            const card = page.locator("#accountInfo");
            await expect(card).toBeVisible();
            await expect(card).toContainText("Account Information");
            await expect(card).toContainText(LONG_DISPLAY_NAME);
            await expect(card).toContainText("Compatible");

            const geometry = await page.evaluate(() => {
                const cardRect = document.querySelector("#accountInfo").getBoundingClientRect();
                const viewerRect = document.querySelector("#viewer").getBoundingClientRect();
                const toggleRect = document.querySelector("#viewerSidebarToggle").getBoundingClientRect();
                const rect = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
                return {
                    card: rect(cardRect),
                    viewer: rect(viewerRect),
                    toggle: rect(toggleRect),
                    scrollWidth: document.documentElement.scrollWidth,
                    innerWidth: window.innerWidth
                };
            });

            expect(geometry.card.left).toBeGreaterThanOrEqual(geometry.viewer.left - 1);
            expect(geometry.card.top).toBeGreaterThanOrEqual(geometry.viewer.top - 1);
            expect(geometry.card.right).toBeLessThanOrEqual(geometry.viewer.right + 1);
            expect(geometry.card.bottom).toBeLessThanOrEqual(geometry.viewer.bottom + 1);

            const overlapsToggle = !(
                geometry.card.right <= geometry.toggle.left ||
                geometry.card.left >= geometry.toggle.right ||
                geometry.card.bottom <= geometry.toggle.top ||
                geometry.card.top >= geometry.toggle.bottom
            );
            expect(overlapsToggle).toBe(false);
            expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.innerWidth);

            if (viewport.width < 768) {
                await page.locator("#viewerSidebarToggle").click();
                await expect(page.locator("#viewerSidebar")).toBeVisible();
                await expect(card).toBeHidden();
                await page.locator("#viewerSidebarClose").click();
                await expect(page.locator("#viewerSidebar")).toBeHidden();
                await expect(card).toBeVisible();
            }
        }, 45000);
    }

    test("all three themes apply coherent surface palettes, contrast, and color-scheme", async ({ page }) => {
        await page.goto(`${BASE}/?debug=1`, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await page.locator('button.nav-item[data-view="settings"]').click();

        const themeSelect = page.locator("#settingsTheme");
        const expected = {
            dark: {
                bodyBg: "rgb(9, 9, 11)",
                panel: "rgb(17, 17, 20)",
                sidebar: "rgb(17, 17, 20)",
                explorer: "rgb(17, 17, 20)",
                inputBg: "rgb(24, 24, 27)",
                footerBorder: "rgb(39, 39, 42)",
                modal: "rgb(17, 17, 20)",
                debugBg: "rgba(9, 9, 11, 0.96)",
                colorScheme: "dark",
                text: "rgb(228, 228, 231)",
                muted: "rgb(161, 161, 170)",
                sceneBackground: "#09090b",
                gridCenter: "#3f3f46",
                gridColor: "#27272a"
            },
            light: {
                bodyBg: "rgb(244, 244, 245)",
                panel: "rgb(255, 255, 255)",
                sidebar: "rgb(255, 255, 255)",
                explorer: "rgb(255, 255, 255)",
                inputBg: "rgb(255, 255, 255)",
                footerBorder: "rgb(212, 212, 216)",
                modal: "rgb(255, 255, 255)",
                debugBg: "rgba(255, 255, 255, 0.97)",
                colorScheme: "light",
                text: "rgb(24, 24, 27)",
                muted: "rgb(82, 82, 91)",
                sceneBackground: "#0f172a",
                gridCenter: "#64748b",
                gridColor: "#334155"
            },
            blue: {
                bodyBg: "rgb(11, 18, 32)",
                panel: "rgb(16, 26, 46)",
                sidebar: "rgb(16, 26, 46)",
                explorer: "rgb(16, 26, 46)",
                inputBg: "rgb(22, 35, 60)",
                footerBorder: "rgb(35, 53, 84)",
                modal: "rgb(16, 26, 46)",
                debugBg: "rgba(11, 18, 32, 0.97)",
                colorScheme: "dark",
                text: "rgb(226, 232, 240)",
                muted: "rgb(148, 163, 184)",
                sceneBackground: "#0b1220",
                gridCenter: "#35527c",
                gridColor: "#1e3354"
            }
        };

        for (const [theme, palette] of Object.entries(expected)) {
            await themeSelect.selectOption(theme);
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

            const styles = await page.evaluate(() => {
                const css = (selector, prop) => getComputedStyle(document.querySelector(selector))[prop];
                return {
                    htmlColorScheme: getComputedStyle(document.documentElement).colorScheme,
                    bodyBg: css("body", "backgroundColor"),
                    bodyColor: css("body", "color"),
                    sidebarBg: css("#sidebar", "backgroundColor"),
                    sidebarColor: css("#sidebar", "color"),
                    settingsTileBg: css(".settings-tile", "backgroundColor"),
                    settingsTileColor: css(".settings-tile .tile-label", "color"),
                    explorerBg: css("#explorer", "backgroundColor"),
                    explorerText: css("#explorer .explorer-header", "color"),
                    inputBg: css("#settingsPreferredFormat", "backgroundColor"),
                    inputColor: css("#settingsPreferredFormat", "color"),
                    footerBorder: css("footer", "borderTopColor"),
                    modalBg: css(".modal-card", "backgroundColor"),
                    modalText: css(".modal-card h2", "color"),
                    debugBg: css("#viewerSidebar", "backgroundColor"),
                    debugText: css("#viewerSidebar .viewer-sidebar-row", "color"),
                    probeInputColor: (() => {
                        const probe = document.createElement("input");
                        probe.type = "text";
                        document.body.appendChild(probe);
                        const color = getComputedStyle(probe).color;
                        probe.remove();
                        return color;
                    })(),
                    debugState: window.__AAE_DEBUG__ ? window.__AAE_DEBUG__.state() : null
                };
            });

            expect(styles.htmlColorScheme).toBe(palette.colorScheme);
            expect(styles.bodyBg).toBe(palette.bodyBg);
            expect(styles.bodyColor).toBe(palette.text);
            expect(styles.probeInputColor).toBe(palette.text);
            expect(styles.sidebarBg).toBe(palette.sidebar);
            expect(styles.settingsTileBg).toBe(palette.panel);
            expect(styles.explorerBg).toBe(palette.explorer);
            expect(styles.inputBg).toBe(palette.inputBg);
            expect(styles.footerBorder).toBe(palette.footerBorder);
            expect(styles.modalBg).toBe(palette.modal);
            expect(styles.debugBg).toBe(palette.debugBg);
            expect(styles.debugState.sceneBackground).toBe(palette.sceneBackground);
            expect(styles.debugState.gridCenter).toBe(palette.gridCenter);
            expect(styles.debugState.gridColor).toBe(palette.gridColor);

            expect(contrastRatio(styles.bodyColor, styles.bodyBg)).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(styles.settingsTileColor, styles.settingsTileBg)).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(styles.sidebarColor, styles.sidebarBg)).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(styles.explorerText, styles.explorerBg)).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(styles.inputColor, styles.inputBg)).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(styles.modalText, styles.modalBg)).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(styles.debugText, styles.debugBg)).toBeGreaterThanOrEqual(4.5);

            if (theme !== "dark") {
                const staleNeutral = new Set(["rgb(17, 17, 20)", "rgb(9, 9, 11)", "rgb(24, 24, 27)"]);
                for (const surface of [
                    styles.sidebarBg,
                    styles.settingsTileBg,
                    styles.explorerBg,
                    styles.inputBg,
                    styles.modalBg
                ]) {
                    expect(staleNeutral.has(surface)).toBe(false);
                }
            }
        }
    }, 45000);

    test("accent presets update tokens and controls, persist across reload, and keep CSP clean", async ({ page }) => {
        await installMockApi(page);
        await page.addInitScript(() => {
            window.__cspViolations = [];
            document.addEventListener("securitypolicyviolation", (event) => {
                window.__cspViolations.push({
                    directive: event.violatedDirective,
                    blockedURI: event.blockedURI
                });
            });
        });
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await page.locator('button.nav-item[data-view="settings"]').click();

        const violetButton = page.locator('.accent-swatch[data-accent-choice="violet"]');
        await expect(violetButton).toHaveAttribute("aria-pressed", "false");
        await expect(violetButton).toHaveAttribute("aria-label", "Violet");
        await violetButton.click();
        await expect(page.locator("html")).toHaveAttribute("data-accent", "violet");
        await expect(violetButton).toHaveAttribute("aria-pressed", "true");

        const darkState = await page.evaluate(() => {
            const checkbox = document.querySelector("#settingsAutoRigByDefault");
            checkbox.checked = true;
            const rootStyle = getComputedStyle(document.documentElement);
            const activeNav = document.querySelector(".nav-item.is-active");
            return {
                accent: rootStyle.getPropertyValue("--accent").trim(),
                accentContrast: rootStyle.getPropertyValue("--accent-contrast").trim(),
                checkboxBg: getComputedStyle(checkbox).backgroundColor,
                checkboxBorder: getComputedStyle(checkbox).borderColor,
                activeBorder: getComputedStyle(activeNav).borderColor,
                activeShadow: getComputedStyle(activeNav).boxShadow,
                prefs: JSON.parse(localStorage.getItem("aae_prefs") || "{}")
            };
        });
        expect(darkState.accent).toBe("#a78bfa");
        expect(darkState.accentContrast).toBe("#1a1030");
        expect(darkState.checkboxBg).toBe("rgb(167, 139, 250)");
        expect(darkState.checkboxBorder).toBe("rgb(167, 139, 250)");
        expect(darkState.activeShadow).toContain("rgb(167, 139, 250)");
        expect(darkState.prefs.accent).toBe("violet");

        // Switching to Daylight automatically selects the darker violet ink.
        await page.locator("#settingsTheme").selectOption("light");
        await expect.poll(() => page.evaluate(() =>
            getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()
        )).toBe("#7c3aed");
        expect(await page.evaluate(() =>
            getComputedStyle(document.querySelector("#settingsAutoRigByDefault")).backgroundColor
        )).toBe("rgb(124, 58, 237)");

        // Both theme and accent persist across a reload.
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(page.locator("html")).toHaveAttribute("data-accent", "violet");
        await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
        await expect.poll(() => page.evaluate(() =>
            getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()
        )).toBe("#7c3aed");
        await page.locator('button.nav-item[data-view="settings"]').click();
        await expect(page.locator('.accent-swatch[data-accent-choice="violet"]')).toHaveAttribute("aria-pressed", "true");

        await page.waitForTimeout(400);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 45000);

    test("theme persists in aae_prefs and migrates legacy aae_theme fallback", async ({ page }) => {
        await installMockApi(page);
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await page.evaluate(() => {
            localStorage.clear();
            localStorage.setItem("aae_theme", "blue");
        });
        await page.reload({ waitUntil: "domcontentloaded" });

        await expect(page.locator("html")).toHaveAttribute("data-theme", "blue");
        await expect.poll(() => page.evaluate(() =>
            JSON.parse(localStorage.getItem("aae_prefs") || "{}").theme
        )).toBe("blue");

        await dismissChangelog(page);
        await page.locator('button.nav-item[data-view="settings"]').click();
        await page.locator("#settingsTheme").selectOption("light");
        let prefs = await page.evaluate(() => JSON.parse(localStorage.getItem("aae_prefs") || "{}"));
        expect(prefs.theme).toBe("light");
        expect(prefs.accent).toBe("blue");

        await page.locator('.accent-swatch[data-accent-choice="amber"]').click();
        prefs = await page.evaluate(() => JSON.parse(localStorage.getItem("aae_prefs") || "{}"));
        expect(prefs.theme).toBe("light");
        expect(prefs.accent).toBe("amber");

        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
        await expect(page.locator("html")).toHaveAttribute("data-accent", "amber");
    }, 30000);

    test("boots with default theme when localStorage is blocked", async ({ page }) => {
        const pageErrors = [];
        page.on("pageerror", (err) => pageErrors.push(err.message));
        await installMockApi(page);
        await page.addInitScript(() => {
            const blocked = () => {
                throw new DOMException("blocked", "SecurityError");
            };
            Storage.prototype.getItem = blocked;
            Storage.prototype.setItem = blocked;
            Storage.prototype.removeItem = blocked;
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
        await expect(page.locator("html")).toHaveAttribute("data-accent", "blue");
        expect(pageErrors).toEqual([]);
    }, 30000);
});

// ---- Batch 6 regression coverage: preview textures/lights + split button ----

function hexToRgbString(hex) {
    const value = String(hex).replace("#", "");
    const num = parseInt(value, 16);
    return `rgb(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255})`;
}

function colorAlpha(color) {
    const text = String(color);
    const rgba = text.match(/rgba?\([^)]*,\s*([\d.]+)\)/);
    if (rgba) {
        return Number(rgba[1]);
    }
    const slash = text.match(/\/\s*([\d.]+)\s*\)/);
    if (slash) {
        return Number(slash[1]);
    }
    return 1;
}

async function readSplitState(page) {
    return await page.evaluate(() => {
        const button = document.querySelector("#downloadButton");
        const toggle = document.querySelector("#downloadToggle");
        const split = button.closest(".split-button");
        const buttonStyle = getComputedStyle(button);
        const toggleStyle = getComputedStyle(toggle);
        const buttonRect = button.getBoundingClientRect();
        const toggleRect = toggle.getBoundingClientRect();
        const rootStyle = getComputedStyle(document.documentElement);
        return {
            ready: split.classList.contains("is-ready"),
            accentToken: rootStyle.getPropertyValue("--accent").trim(),
            contrastToken: rootStyle.getPropertyValue("--accent-contrast").trim(),
            buttonBg: buttonStyle.backgroundColor,
            toggleBg: toggleStyle.backgroundColor,
            buttonColor: buttonStyle.color,
            toggleColor: toggleStyle.color,
            buttonBorderTop: buttonStyle.borderTopColor,
            toggleBorderTop: toggleStyle.borderTopColor,
            buttonBorderLeft: buttonStyle.borderLeftColor,
            toggleBorderLeft: toggleStyle.borderLeftColor,
            buttonBorderRight: buttonStyle.borderRightColor,
            toggleBorderRight: toggleStyle.borderRightColor,
            buttonBorderRightWidth: buttonStyle.borderRightWidth,
            buttonBorderLeftWidth: buttonStyle.borderLeftWidth,
            toggleBorderLeftWidth: toggleStyle.borderLeftWidth,
            toggleBorderRightWidth: toggleStyle.borderRightWidth,
            buttonHeight: buttonStyle.height,
            toggleHeight: toggleStyle.height,
            buttonRadius: buttonStyle.borderTopRightRadius,
            toggleRadius: toggleStyle.borderTopLeftRadius,
            buttonOuterRadius: buttonStyle.borderTopLeftRadius,
            toggleOuterRadius: toggleStyle.borderTopRightRadius,
            gap: Math.round(toggleRect.left - buttonRect.right),
            disabled: button.disabled || toggle.disabled
        };
    });
}

function assertValidLights(lights) {
    const types = lights.map((light) => light.type);
    expect(types).toContain("AmbientLight");
    expect(types).toContain("HemisphereLight");
    expect(types.filter((type) => type === "DirectionalLight").length).toBeGreaterThanOrEqual(3);
    for (const light of lights) {
        expect(light.visible).toBe(true);
        expect(light.intensity).toBeGreaterThan(0);
        expect(light.color).toMatch(/^#[0-9a-f]{6}$/);
        expect(light.color).not.toBe("#000000");
    }
}

test.describe("batch 6 regressions", () => {
    test("textured loopback avatar loads with valid lights/materials across all themes", async ({ page }) => {
        await page.addInitScript(() => {
            window.__AAE_BACKEND_URL__ = "http://127.0.0.1:3000";
            window.__cspViolations = [];
            document.addEventListener("securitypolicyviolation", (event) => {
                window.__cspViolations.push({
                    directive: event.violatedDirective,
                    blockedURI: event.blockedURI
                });
            });
        });
        const consoleErrors = [];
        const failedRequests = [];
        const textureResponses = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("requestfailed", (req) => {
            failedRequests.push({ url: req.url(), failure: req.failure()?.errorText });
        });
        page.on("response", (res) => {
            if (/\/texture\d+\.png$/i.test(res.url())) {
                textureResponses.push({ url: res.url(), status: res.status() });
            }
        });

        await installMockApi(page, {
            mtl: "newmtl cloth\nKd 1 1 1\nmap_Kd texture1.png\n"
        });
        const res = await page.goto(`${BASE}/?debug=1`, { waitUntil: "domcontentloaded" });
        const csp = res.headers()["content-security-policy"] || "";
        expect(csp).toContain("img-src 'self' data: blob: https: http://localhost:* http://127.0.0.1:*");
        expect(csp).toContain("connect-src 'self' https: http://localhost:* http://127.0.0.1:*");

        await dismissChangelog(page);
        assertValidLights(await page.evaluate(() => window.__AAE_DEBUG__.lights()));
        await searchFor(page, "model");
        await expect(page.locator("#status")).toContainText("3D model loaded successfully!");
        expect(await page.evaluate(() => window.__AAE_WEBGL_UNAVAILABLE__)).toBe(false);
        const canvasInfo = await page.evaluate(() => {
            const canvas = document.querySelector("#viewer canvas");
            return canvas ? { width: canvas.width, height: canvas.height } : null;
        });
        expect(canvasInfo).toBeTruthy();
        expect(canvasInfo.width).toBeGreaterThan(0);
        expect(canvasInfo.height).toBeGreaterThan(0);
        expect(textureResponses.some((entry) => entry.status === 200)).toBe(true);

        const sceneInfo = await page.evaluate(() => ({
            state: window.__AAE_DEBUG__.state(),
            memory: window.__AAE_DEBUG__.memory(),
            lights: window.__AAE_DEBUG__.lights(),
            materials: window.__AAE_DEBUG__.materials(),
            renderer: window.__AAE_DEBUG__.renderer()
        }));
        expect(sceneInfo.state.modelLoaded).toBe(true);
        expect(sceneInfo.memory.textures).toBeGreaterThan(0);
        expect(sceneInfo.materials.length).toBeGreaterThan(0);
        for (const material of sceneInfo.materials) {
            expect(material.color).toBe("#ffffff");
            expect(material.map).toBe(true);
            expect(material.mapHasImage).toBe(true);
            expect(material.mapColorSpace).toBe("srgb");
            expect(material.opacity).toBe(1);
        }
        assertValidLights(sceneInfo.lights);
        expect(sceneInfo.renderer.toneMappingExposure).toBeGreaterThan(0);
        expect(sceneInfo.renderer.outputColorSpace).toBe("srgb");
        expect(sceneInfo.renderer.environment).toBe(false);

        const themes = {
            dark: { sceneBackground: "#09090b", gridCenter: "#3f3f46", gridColor: "#27272a" },
            light: { sceneBackground: "#0f172a", gridCenter: "#64748b", gridColor: "#334155" },
            blue: { sceneBackground: "#0b1220", gridCenter: "#35527c", gridColor: "#1e3354" }
        };
        for (const [theme, expected] of Object.entries(themes)) {
            await page.evaluate((value) => {
                const select = document.querySelector("#settingsTheme");
                select.value = value;
                select.dispatchEvent(new Event("change", { bubbles: true }));
            }, theme);
            const afterTheme = await page.evaluate(() => ({
                state: window.__AAE_DEBUG__.state(),
                memory: window.__AAE_DEBUG__.memory(),
                lights: window.__AAE_DEBUG__.lights(),
                materials: window.__AAE_DEBUG__.materials()
            }));
            expect(afterTheme.state.sceneBackground).toBe(expected.sceneBackground);
            expect(afterTheme.state.gridCenter).toBe(expected.gridCenter);
            expect(afterTheme.state.gridColor).toBe(expected.gridColor);
            assertValidLights(afterTheme.lights);
            expect(afterTheme.memory.textures).toBeGreaterThan(0);
            expect(afterTheme.materials.every((material) => material.mapHasImage)).toBe(true);
        }

        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
        expect(failedRequests).toEqual([]);
    }, 60000);

    test("download split button has a single seam and accent ready state across themes/presets", async ({ page }) => {
        let releaseConvert;
        const convertGate = new Promise((resolve) => { releaseConvert = resolve; });
        let markConvertStarted;
        const convertStarted = new Promise((resolve) => { markConvertStarted = resolve; });

        const profiles = {
            ...mockProfiles(),
            broken: {
                id: "555",
                username: "broken",
                displayName: "Broken",
                rigType: "R15",
                compatibility: {
                    status: "compatible",
                    matched: 15,
                    expected: 15,
                    missing: [],
                    hasLayeredClothing: false
                }
            }
        };
        await installMockApi(page, {
            profiles,
            onAsset: async (route, clean) => {
                if (clean.includes("/555/avatar.obj")) {
                    await route.fulfill({ status: 500, contentType: "text/plain", body: "boom" });
                    return true;
                }
                return false;
            },
            onConvert: async (route) => {
                markConvertStarted();
                await convertGate;
                await route.fulfill({
                    status: 200,
                    contentType: "model/gltf-binary",
                    body: Buffer.from("glb")
                });
            }
        });
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);

        // Unloaded: neutral theme button style with one clean internal seam.
        const neutral = await readSplitState(page);
        expect(neutral.ready).toBe(false);
        expect(neutral.buttonBg).toBe("rgb(24, 24, 27)");
        expect(neutral.toggleBg).toBe(neutral.buttonBg);
        expect(neutral.buttonColor).toBe("rgb(228, 228, 231)");
        expect(neutral.toggleColor).toBe(neutral.buttonColor);
        expect(neutral.buttonBorderTop).toBe("rgb(39, 39, 42)");
        expect(neutral.toggleBorderTop).toBe(neutral.buttonBorderTop);
        expect(neutral.toggleBorderLeft).toBe(neutral.buttonBorderTop);
        expect(neutral.buttonBorderRightWidth).toBe("0px");
        expect(neutral.toggleBorderLeftWidth).toBe("1px");
        expect(neutral.buttonBorderLeftWidth).toBe("1px");
        expect(neutral.toggleBorderRightWidth).toBe("1px");
        expect(neutral.buttonHeight).toBe("38px");
        expect(neutral.toggleHeight).toBe("38px");
        expect(neutral.gap).toBe(0);
        expect(neutral.buttonRadius).toBe("0px");
        expect(neutral.toggleRadius).toBe("0px");

        await searchFor(page, "model");
        await expect(page.locator(".split-button")).toHaveClass(/is-ready/);

        const loaded = await readSplitState(page);
        const accentRgb = hexToRgbString(loaded.accentToken);
        const contrastRgb = hexToRgbString(loaded.contrastToken);
        expect(loaded.ready).toBe(true);
        expect(loaded.buttonBg).toBe(accentRgb);
        expect(loaded.toggleBg).toBe(accentRgb);
        expect(loaded.buttonColor).toBe(contrastRgb);
        expect(loaded.toggleColor).toBe(contrastRgb);
        expect(loaded.buttonBorderTop).toBe(accentRgb);
        expect(loaded.toggleBorderTop).toBe(accentRgb);
        expect(loaded.buttonBorderRightWidth).toBe("0px");
        expect(loaded.toggleBorderLeftWidth).toBe("1px");
        expect(loaded.toggleBorderLeft).not.toBe(accentRgb);
        expect(colorAlpha(loaded.toggleBorderLeft)).toBeGreaterThan(0.1);
        expect(colorAlpha(loaded.toggleBorderLeft)).toBeLessThan(0.5);
        expect(loaded.buttonHeight).toBe("38px");
        expect(loaded.toggleHeight).toBe("38px");
        expect(loaded.gap).toBe(0);

        // Hover uses accent-hover only on the hovered half; seam stays intact.
        const accentHoverRgb = "rgb(147, 197, 253)";
        await page.locator("#downloadButton").hover();
        const hoverButton = await readSplitState(page);
        expect(hoverButton.buttonBg).toBe(accentHoverRgb);
        expect(hoverButton.buttonBorderTop).toBe(accentHoverRgb);
        expect(hoverButton.toggleBg).toBe(accentRgb);
        expect(hoverButton.toggleBorderTop).toBe(accentRgb);
        expect(colorAlpha(hoverButton.toggleBorderLeft)).toBeGreaterThan(0.1);

        await page.locator("#downloadToggle").hover();
        const hoverToggle = await readSplitState(page);
        expect(hoverToggle.buttonBg).toBe(accentRgb);
        expect(hoverToggle.toggleBg).toBe(accentHoverRgb);
        expect(hoverToggle.toggleBorderTop).toBe(accentHoverRgb);
        expect(hoverToggle.toggleBorderLeft).not.toBe(accentHoverRgb);
        expect(colorAlpha(hoverToggle.toggleBorderLeft)).toBeGreaterThan(0.1);
        await page.mouse.move(0, 0);

        // Every theme + cyan/amber/mono (and blue) uses full accent on both halves.
        const combos = await page.evaluate(() => {
            const themes = ["dark", "light", "blue"];
            const accents = ["blue", "cyan", "amber", "mono"];
            const out = [];
            const setSelect = (selector, value) => {
                const select = document.querySelector(selector);
                select.value = value;
                select.dispatchEvent(new Event("change", { bubbles: true }));
            };
            const clickAccent = (accent) => {
                document.querySelector(`.accent-swatch[data-accent-choice="${accent}"]`).click();
            };
            for (const theme of themes) {
                for (const accent of accents) {
                    setSelect("#settingsTheme", theme);
                    clickAccent(accent);
                    const rootStyle = getComputedStyle(document.documentElement);
                    const button = document.querySelector("#downloadButton");
                    const toggle = document.querySelector("#downloadToggle");
                    const buttonStyle = getComputedStyle(button);
                    const toggleStyle = getComputedStyle(toggle);
                    out.push({
                        theme,
                        accent,
                        accentToken: rootStyle.getPropertyValue("--accent").trim(),
                        contrastToken: rootStyle.getPropertyValue("--accent-contrast").trim(),
                        buttonBg: buttonStyle.backgroundColor,
                        toggleBg: toggleStyle.backgroundColor,
                        buttonColor: buttonStyle.color,
                        toggleColor: toggleStyle.color,
                        buttonBorder: buttonStyle.borderTopColor,
                        toggleBorder: toggleStyle.borderTopColor,
                        seam: toggleStyle.borderLeftColor
                    });
                }
            }
            return out;
        });
        expect(combos).toHaveLength(12);
        for (const combo of combos) {
            const accentRgb = hexToRgbString(combo.accentToken);
            const contrastRgb = hexToRgbString(combo.contrastToken);
            expect(combo.buttonBg).toBe(accentRgb);
            expect(combo.toggleBg).toBe(accentRgb);
            expect(combo.buttonColor).toBe(contrastRgb);
            expect(combo.toggleColor).toBe(contrastRgb);
            expect(combo.buttonBorder).toBe(accentRgb);
            expect(combo.toggleBorder).toBe(accentRgb);
            expect(combo.seam).not.toBe(accentRgb);
            expect(colorAlpha(combo.seam)).toBeGreaterThan(0.1);
            expect(colorAlpha(combo.seam)).toBeLessThan(0.5);
        }

        // The opened format menu stays on the neutral elevated surface theme.
        await page.evaluate(() => {
            const select = document.querySelector("#settingsTheme");
            select.value = "dark";
            select.dispatchEvent(new Event("change", { bubbles: true }));
            document.querySelector('.accent-swatch[data-accent-choice="blue"]').click();
        });
        await page.locator("#downloadToggle").click();
        await expect(page.locator("#downloadDropdown")).toBeVisible();
        const dropdownStyles = await page.evaluate(() => {
            const menu = document.querySelector("#downloadDropdown");
            const item = menu.querySelector(".dropdown-item");
            const selected = menu.querySelector(".dropdown-item.selected");
            const rootStyle = getComputedStyle(document.documentElement);
            return {
                accent: rootStyle.getPropertyValue("--accent").trim(),
                menuBg: getComputedStyle(menu).backgroundColor,
                itemColor: getComputedStyle(item).color,
                selectedBg: getComputedStyle(selected).backgroundColor
            };
        });
        expect(dropdownStyles.menuBg).toBe("rgb(17, 17, 20)");
        expect(dropdownStyles.menuBg).not.toBe(hexToRgbString(dropdownStyles.accent));
        expect(dropdownStyles.itemColor).toBe("rgb(228, 228, 231)");
        expect(dropdownStyles.selectedBg).not.toBe(hexToRgbString(dropdownStyles.accent));
        await page.locator("#downloadToggle").click();

        // Disabled/exporting state drops back to neutral until re-enabled.
        await page.locator("#downloadToggle").click();
        await page.locator('.dropdown-item[data-format="glb"]').click();
        await page.locator("#downloadButton").click();
        await convertStarted;
        const disabled = await readSplitState(page);
        expect(disabled.disabled).toBe(true);
        expect(disabled.ready).toBe(false);
        expect(disabled.buttonBg).toBe("rgb(24, 24, 27)");
        expect(disabled.toggleBg).toBe("rgb(24, 24, 27)");
        releaseConvert();
        await expect(page.locator("#downloadButton")).toBeEnabled({ timeout: 15000 });
        await expect(page.locator(".split-button")).toHaveClass(/is-ready/);

        // Clear/error reverts to neutral and removes is-ready.
        await page.locator("#searchInput").fill("broken");
        await page.locator("#searchButton").click();
        await expect(page.locator("#status")).toContainText("Failed to load OBJ model.", { timeout: 15000 });
        await expect(page.locator(".split-button")).not.toHaveClass(/is-ready/);
        const afterError = await readSplitState(page);
        expect(afterError.buttonBg).toBe("rgb(24, 24, 27)");
        expect(afterError.toggleBg).toBe("rgb(24, 24, 27)");
        expect(afterError.buttonBorderTop).toBe("rgb(39, 39, 42)");
        expect(afterError.toggleBorderLeft).toBe("rgb(39, 39, 42)");
    }, 60000);
});


// ---- v1.4.0-beta.1: account panel route, guest exporter, mocked auth flows ----

function installAuthMocks(page, {
    users = [],
    session = { user: null },
    providers = { passkeys: true, discord: true },
    siteStatus: initialSiteStatus = {}
} = {}) {
    const accounts = users.map((entry) => ({ ...entry }));
    const siteStatus = {
        registrationsPaused: false,
        apiKeysFrozen: false,
        uploadsPaused: false,
        queuesPaused: false,
        maintenanceMode: false,
        announcement: { enabled: false, level: "info", message: "" },
        ...initialSiteStatus
    };
    const siteControlsPatches = [];
    const siteControlsPrunes = [];
    const siteControlsFlushes = [];
    const adminUserDeletes = [];
    const adminAssetTransfers = [];
    const prefsByUser = new Map(
        accounts.map((entry) => [entry.username.toLowerCase(), { ...(entry.prefs || {}) }])
    );
    const sessionsByUser = new Map();
    const passkeysByUser = new Map(
        accounts.map((entry) => [
            entry.username.toLowerCase(),
            (entry.passkeys || []).map((passkey) => ({ ...passkey }))
        ])
    );
    const oauthByUser = new Map(
        accounts.map((entry) => [
            entry.username.toLowerCase(),
            (entry.oauth || []).map((account) => ({ ...account }))
        ])
    );
    const prefsPuts = [];
    const profilePatches = [];
    const passwordPosts = [];
    const passkeyOptionsPosts = [];
    const passkeyVerifyPosts = [];
    const passkeyAdds = [];
    const passkeyRenames = [];
    const passkeyRemoves = [];
    const oauthUnlinks = [];
    let nextPasskeyIndex = 1;

    const assets = [];
    const assetCreates = [];
    const assetUpdates = [];
    const assetDeletes = [];
    const assetModerations = [];
    const assetLikes = [];
    let nextAssetIndex = 1;
    for (const account of accounts) {
        for (const entry of account.assets || []) {
            const ownerUsername = account.username.toLowerCase();
            assets.push({
                publicId: entry.publicId || `assetseed${String(nextAssetIndex).padStart(6, "0")}`,
                ownerUsername,
                title: entry.title || "Untitled",
                description: entry.description || "",
                tags: Array.isArray(entry.tags) ? [...entry.tags] : [],
                preset: entry.preset && typeof entry.preset === "object"
                    ? { ...entry.preset }
                    : { format: "glb", subdivision: "0", rigVersion: "classic", bendAll: false, autoRig: false },
                thumbnailUrl: entry.thumbnailUrl ?? null,
                robloxUserId: entry.robloxUserId !== undefined && entry.robloxUserId !== null
                    ? String(entry.robloxUserId)
                    : (account.robloxUserId ? String(account.robloxUserId) : "4437958744"),
                robloxUsername: entry.robloxUsername || account.username,
                visibility: entry.visibility || "public",
                moderationStatus: entry.moderationStatus || "active",
                moderationReason: entry.moderationReason ?? null,
                sourceType: entry.sourceType || "roblox_preset",
                reviewStatus: entry.reviewStatus || "approved",
                category: entry.category || "avatar",
                license: entry.license || "personal_use",
                sourceFormat: entry.sourceFormat || "roblox",
                thumbnailMediaUrl: entry.thumbnailMediaUrl ?? null,
                fileSha256: entry.fileSha256 ?? null,
                fileSizeBytes: Number(entry.fileSizeBytes) || 0,
                validation: entry.validation ?? null,
                reviewNote: entry.reviewNote ?? null,
                reviewedAt: entry.reviewedAt ?? null,
                likeCount: Number(entry.likeCount) || 0,
                likedBy: new Set((entry.likedByUsers || []).map((value) => String(value).toLowerCase())),
                createdAt: entry.createdAt || "2026-01-02T00:00:00.000Z",
                updatedAt: entry.updatedAt || entry.createdAt || "2026-01-02T00:00:00.000Z"
            });
            nextAssetIndex += 1;
        }
    }
    const assetOwner = (asset) => accounts.find(
        (account) => account.username.toLowerCase() === asset.ownerUsername
    );
    const assetShape = (asset, viewer = session.user, includeModeration = false) => {
        const owner = assetOwner(asset);
        const viewerKey = viewer && viewer.username ? viewer.username.toLowerCase() : "";
        const shape = {
            publicId: asset.publicId,
            title: asset.title,
            description: asset.description || "",
            tags: [...(asset.tags || [])],
            preset: asset.preset ? { ...asset.preset } : null,
            thumbnailUrl: asset.thumbnailUrl ?? null,
            thumbnailMediaUrl: asset.thumbnailMediaUrl ?? null,
            robloxUserId: asset.robloxUserId === null || asset.robloxUserId === undefined
                ? null
                : String(asset.robloxUserId),
            robloxUsername: asset.robloxUsername || "",
            visibility: asset.visibility,
            moderationStatus: asset.moderationStatus,
            sourceType: asset.sourceType || "roblox_preset",
            reviewStatus: asset.reviewStatus || "approved",
            category: asset.category || "avatar",
            license: asset.license || "personal_use",
            sourceFormat: asset.sourceFormat || "roblox",
            fileSizeBytes: Number(asset.fileSizeBytes) || 0,
            likeCount: Number(asset.likeCount) || 0,
            likedByMe: Boolean(viewerKey && asset.likedBy && asset.likedBy.has(viewerKey)),
            createdAt: asset.createdAt,
            updatedAt: asset.updatedAt,
            author: owner
                ? {
                    publicId: owner.publicId,
                    username: owner.username,
                    displayName: owner.displayName || owner.username,
                    avatarUrl: owner.avatarUrl || null,
                    ...(includeModeration ? { email: owner.email || null } : {})
                }
                : null
        };
        if (includeModeration) {
            shape.moderationReason = asset.moderationReason ?? null;
            shape.reviewNote = asset.reviewNote ?? null;
            shape.reviewedAt = asset.reviewedAt ?? null;
            shape.validation = asset.validation ?? null;
        }
        return shape;
    };
    const normalizeTags = (raw) => {
        if (!Array.isArray(raw)) return [];
        const out = [];
        for (const entry of raw) {
            const tag = String(entry).trim().toLowerCase();
            if (tag && !out.includes(tag)) out.push(tag);
        }
        return out;
    };
    const assetQueryMatches = (asset, q) => {
        if (!q) return true;
        const owner = assetOwner(asset);
        const haystack = [
            asset.title,
            asset.description,
            asset.robloxUsername,
            asset.publicId,
            (asset.tags || []).join(" "),
            owner ? owner.username : ""
        ].filter(Boolean).join(" ").toLowerCase();
        return haystack.includes(q.toLowerCase());
    };
    const sortAssetList = (list, sort = "newest") => list.slice().sort((a, b) => {
        if (sort === "popular" && b.likeCount !== a.likeCount) {
            return b.likeCount - a.likeCount;
        }
        const diff = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        if (diff !== 0) return diff;
        return b.publicId.localeCompare(a.publicId);
    });

    const defaultSessions = () => [
        {
            ref: "aaaaaaaaaaaaaaaa",
            userAgent: "Playwright Browser",
            ipPrefix: "203.0.113.0/24",
            createdAt: "2026-01-01T00:00:00.000Z",
            lastUsedAt: "2026-01-02T00:00:00.000Z",
            expiresAt: "2026-02-01T00:00:00.000Z",
            isCurrent: true
        },
        {
            ref: "bbbbbbbbbbbbbbbb",
            userAgent: "Second Device",
            ipPrefix: "198.51.100.0/24",
            createdAt: "2026-01-01T12:00:00.000Z",
            lastUsedAt: "2026-01-01T12:00:00.000Z",
            expiresAt: "2026-02-01T00:00:00.000Z",
            isCurrent: false
        },
        {
            ref: "cccccccccccccccc",
            userAgent: "Third Device",
            ipPrefix: "192.0.2.0/24",
            createdAt: "2026-01-01T18:00:00.000Z",
            lastUsedAt: "2026-01-01T18:00:00.000Z",
            expiresAt: "2026-02-01T00:00:00.000Z",
            isCurrent: false
        }
    ];

    const ensureSessions = (account) => {
        const key = account.username.toLowerCase();
        if (!sessionsByUser.has(key)) {
            const seeded = Array.isArray(account.sessions) && account.sessions.length
                ? account.sessions
                : defaultSessions();
            sessionsByUser.set(key, seeded.map((entry) => ({ ...entry })));
        }
        return sessionsByUser.get(key);
    };

    const findAccount = (identifier) => {
        const value = String(identifier || "").trim().toLowerCase();
        return accounts.find(
            (account) =>
                account.username.toLowerCase() === value ||
                (account.email && account.email.toLowerCase() === value)
        );
    };
    const findAccountByIdentifier = (identifier) => {
        const value = String(identifier || "").trim();
        if (!value) return null;
        return accounts.find((account) =>
            account.publicId === value ||
            account.username.toLowerCase() === value.toLowerCase() ||
            (account.email && account.email.toLowerCase() === value.toLowerCase())
        ) || null;
    };
    const adminInspectorSummary = (account) => {
        const owned = assets.filter((asset) => asset.ownerUsername === account.username.toLowerCase());
        const uploaded = owned.filter((asset) => (asset.sourceType || "roblox_preset") === "uploaded_model");
        const keys = keysFor(account);
        return {
            approvedUploads: uploaded.filter((asset) => (asset.reviewStatus || "approved") === "approved").length,
            rejectedUploads: uploaded.filter((asset) => asset.reviewStatus === "rejected").length,
            pendingUploads: uploaded.filter((asset) => asset.reviewStatus === "pending_review").length,
            hiddenAssets: owned.filter((asset) => asset.moderationStatus === "hidden").length,
            totalAssets: owned.length,
            activeApiKeys: keys.filter((key) => !key.revokedAt).length,
            revokedApiKeys: keys.filter((key) => Boolean(key.revokedAt)).length,
            passkeyCount: passkeysFor(account).length,
            oauthProviders: [...new Set(oauthFor(account).map((entry) => entry.provider).filter(Boolean))],
            accountAgeDays: 30,
            lastLoginAt: account.lastLoginAt || null
        };
    };

    const publicUser = (account) => ({
        publicId: account.publicId,
        username: account.username,
        displayName: account.displayName,
        bio: account.bio || "",
        avatarUrl: account.avatarUrl || null,
        robloxUserId: account.robloxUserId ?? null,
        createdAt: account.createdAt || "2026-01-01T00:00:00.000Z",
        role: account.role || "user"
    });

    const selfUser = (account) => ({
        ...publicUser(account),
        email: account.email || null,
        emailVerifiedAt: null,
        status: account.status || "active",
        lastLoginAt: account.lastLoginAt || null,
        hasPassword: account.hasPassword !== false
    });

    const passkeysFor = (account) => {
        const key = account.username.toLowerCase();
        if (!passkeysByUser.has(key)) passkeysByUser.set(key, []);
        return passkeysByUser.get(key);
    };
    const oauthFor = (account) => {
        const key = account.username.toLowerCase();
        if (!oauthByUser.has(key)) oauthByUser.set(key, []);
        return oauthByUser.get(key);
    };

    page.route("**/api/site/status", async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(siteStatus)
        });
    });

    page.route(/\/api\/admin\/site-controls(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Authentication required." })
            });
            return;
        }
        if (session.user.role !== "admin") {
            await route.fulfill({
                status: 403,
                contentType: "application/json",
                body: JSON.stringify({ success: false, code: "admin_forbidden", message: "Administrator access required." })
            });
            return;
        }
        const request = route.request();
        const url = new URL(request.url());
        const payload = () => ({
            success: true,
            settings: {
                registrationsPaused: Boolean(siteStatus.registrationsPaused),
                apiKeysFrozen: Boolean(siteStatus.apiKeysFrozen),
                uploadsPaused: Boolean(siteStatus.uploadsPaused),
                queuesPaused: Boolean(siteStatus.queuesPaused),
                maintenanceMode: Boolean(siteStatus.maintenanceMode),
                announcement: { ...siteStatus.announcement }
            },
            metadata: {
                registrationsPaused: { updatedAt: new Date().toISOString(), updatedByUsername: "admin" }
            },
            cache: { cached: true, ttlMs: 10000 },
            diskUsage: {
                avatars: 1024,
                modelsPending: 2048,
                modelsApproved: 4096,
                tmp: 512,
                downloads: 1024,
                storageDownloads: 0,
                totalBytes: 8704,
                storageMaxBytes: 1073741824
            }
        });
        if (request.method() === "GET" && url.pathname === "/api/admin/site-controls") {
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify(payload())
            });
            return;
        }
        if (request.method() === "PATCH" && url.pathname === "/api/admin/site-controls") {
            const body = request.postDataJSON() || {};
            siteControlsPatches.push(body);
            for (const key of ["registrationsPaused", "apiKeysFrozen", "uploadsPaused", "queuesPaused", "maintenanceMode"]) {
                if (typeof body[key] === "boolean") siteStatus[key] = body[key];
            }
            if (body.announcement && typeof body.announcement === "object") {
                siteStatus.announcement = {
                    enabled: Boolean(body.announcement.enabled),
                    level: body.announcement.level === "warn" ? "warn" : "info",
                    message: String(body.announcement.message || "").slice(0, 240)
                };
            }
            addAudit("admin_site_controls_updated", "site", "controls", { changedKeys: Object.keys(body) });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ ...payload(), message: "Site controls updated." })
            });
            return;
        }
        if (request.method() === "POST" && url.pathname === "/api/admin/site-controls/prune") {
            siteControlsPrunes.push(true);
            const counts = {
                rejectedUploadsDeleted: 2,
                revokedApiKeysPurged: 1,
                expiredSessionsPurged: 3,
                expiredChallengesPurged: 4
            };
            addAudit("admin_site_controls_pruned", "site", "prune", counts);
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "Cleanup complete.", counts, ...counts })
            });
            return;
        }
        if (request.method() === "POST" && url.pathname === "/api/admin/site-controls/flush-cache") {
            siteControlsFlushes.push(true);
            addAudit("admin_cache_flushed", "site", "cache", {});
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "Caches flushed.", flushed: { siteSettings: true } })
            });
            return;
        }
        await route.fulfill({ status: 404, body: "" });
    });

    page.route("**/api/auth/providers", async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                authEnabled: true,
                passkeys: Boolean(providers.passkeys),
                discord: Boolean(providers.discord)
            })
        });
    });

    page.route("**/api/auth/passkey/options", async (route) => {
        const body = route.request().postDataJSON() || {};
        passkeyOptionsPosts.push(body);
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                options: {
                    challenge: "YXV0aENoYWxsZW5nZQ",
                    rpId: "rblx.harrycore.web.id",
                    userVerification: "preferred",
                    ...(body.identifier ? { allowCredentials: [{ id: "Y3JlZC1kZW1v" }] } : {})
                }
            })
        });
    });

    page.route("**/api/auth/passkey/verify", async (route) => {
        const body = route.request().postDataJSON() || {};
        passkeyVerifyPosts.push(body);
        const account = accounts.find((entry) => passkeysFor(entry).length > 0) || accounts[0];
        if (!account) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Passkey verification failed." })
            });
            return;
        }
        session.user = selfUser(account);
        ensureSessions(account);
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                message: "Signed in with passkey.",
                user: session.user
            })
        });
    });

    page.route(/\/api\/account\/passkeys(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "You must be signed in." })
            });
            return;
        }
        const request = route.request();
        const url = new URL(request.url());
        const account = findAccount(session.user.username);
        const passkeys = passkeysFor(account);

        if (request.method() === "GET" && url.pathname === "/api/account/passkeys") {
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, passkeys })
            });
            return;
        }
        if (request.method() === "POST" && url.pathname === "/api/account/passkeys/options") {
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    options: {
                        challenge: "cmVnQ2hhbGxlbmdl",
                        rp: { name: "Avarixen Avatar Extractor", id: "rblx.harrycore.web.id" },
                        user: {
                            id: "dXNlcg",
                            name: account.username,
                            displayName: account.displayName || account.username
                        },
                        pubKeyCredParams: [{ alg: -7, type: "public-key" }],
                        authenticatorSelection: {
                            residentKey: "preferred",
                            userVerification: "preferred"
                        },
                        excludeCredentials: passkeys.map((passkey) => ({ id: passkey.publicId }))
                    }
                })
            });
            return;
        }
        if (request.method() === "POST" && url.pathname === "/api/account/passkeys/verify") {
            const body = request.postDataJSON() || {};
            const passkey = {
                publicId: `pkpub${String(nextPasskeyIndex).padStart(8, "0")}`,
                label: typeof body.label === "string" ? body.label.trim() : "",
                deviceType: "multiDevice",
                backedUp: true,
                transports: ["internal"],
                lastUsedAt: null,
                createdAt: new Date().toISOString()
            };
            nextPasskeyIndex += 1;
            passkeys.unshift(passkey);
            passkeyAdds.push({ label: body.label || "", passkey, response: body.response });
            await route.fulfill({
                status: 201,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "Passkey added.",
                    passkey
                })
            });
            return;
        }
        if (request.method() === "PATCH" && url.pathname.startsWith("/api/account/passkeys/")) {
            const publicId = decodeURIComponent(url.pathname.split("/").pop());
            const passkey = passkeys.find((entry) => entry.publicId === publicId);
            if (!passkey) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Passkey not found." })
                });
                return;
            }
            const body = request.postDataJSON() || {};
            passkey.label = String(body.label || "").trim();
            passkeyRenames.push({ publicId, label: passkey.label });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "Passkey label updated.",
                    passkey
                })
            });
            return;
        }
        if (request.method() === "DELETE" && url.pathname.startsWith("/api/account/passkeys/")) {
            const publicId = decodeURIComponent(url.pathname.split("/").pop());
            const index = passkeys.findIndex((entry) => entry.publicId === publicId);
            if (index === -1) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Passkey not found." })
                });
                return;
            }
            if (account.hasPassword === false && passkeys.length <= 1 && oauthFor(account).length === 0) {
                await route.fulfill({
                    status: 409,
                    contentType: "application/json",
                    body: JSON.stringify({
                        success: false,
                        code: "last_login_method",
                        message: "You cannot remove your last login method."
                    })
                });
                return;
            }
            passkeys.splice(index, 1);
            passkeyRemoves.push(publicId);
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "Passkey removed." })
            });
            return;
        }
        await route.fulfill({ status: 404, body: "" });
    });

    page.route(/\/api\/account\/oauth(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "You must be signed in." })
            });
            return;
        }
        const request = route.request();
        const url = new URL(request.url());
        const account = findAccount(session.user.username);
        const linked = oauthFor(account);

        if (request.method() === "GET" && url.pathname === "/api/account/oauth") {
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, accounts: linked, providers: linked })
            });
            return;
        }
        if (request.method() === "DELETE" && url.pathname.startsWith("/api/account/oauth/")) {
            const provider = decodeURIComponent(url.pathname.split("/").pop());
            const index = linked.findIndex((entry) => entry.provider === provider);
            if (index === -1) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "OAuth account not found." })
                });
                return;
            }
            if (account.hasPassword === false && passkeysFor(account).length === 0 && linked.length <= 1) {
                await route.fulfill({
                    status: 409,
                    contentType: "application/json",
                    body: JSON.stringify({
                        success: false,
                        code: "last_login_method",
                        message: "You cannot unlink your last login method."
                    })
                });
                return;
            }
            linked.splice(index, 1);
            oauthUnlinks.push(provider);
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "Discord account unlinked." })
            });
            return;
        }
        await route.fulfill({ status: 404, body: "" });
    });

    page.route(/\/api\/community\/assets(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() === "POST" && url.pathname.endsWith("/like")) {
            if (!session.user) {
                await route.fulfill({
                    status: 401,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, code: "auth_required", message: "You must be signed in." })
                });
                return;
            }
            const publicId = decodeURIComponent(url.pathname.split("/")[4] || "");
            const asset = assets.find((entry) => entry.publicId === publicId);
            if (!asset || asset.moderationStatus !== "active") {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Asset not found." })
                });
                return;
            }
            const key = session.user.username.toLowerCase();
            let liked;
            if (asset.likedBy.has(key)) {
                asset.likedBy.delete(key);
                asset.likeCount = Math.max(0, (Number(asset.likeCount) || 0) - 1);
                liked = false;
            } else {
                asset.likedBy.add(key);
                asset.likeCount = (Number(asset.likeCount) || 0) + 1;
                liked = true;
            }
            assetLikes.push({ publicId, liked, likeCount: asset.likeCount });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    liked,
                    likeCount: asset.likeCount,
                    message: liked ? "Like added." : "Like removed."
                })
            });
            return;
        }
        if (request.method() === "GET" && url.pathname === "/api/community/assets") {
            const q = (url.searchParams.get("q") || "").trim();
            const tag = (url.searchParams.get("tag") || "").trim().toLowerCase();
            const rig = (url.searchParams.get("rig") || "").trim().toLowerCase();
            const sort = url.searchParams.get("sort") || "newest";
            const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
            const limit = Math.min(50, Math.max(1, Number.parseInt(url.searchParams.get("limit") || "12", 10) || 12));
            const filtered = assets.filter((asset) => {
                const owner = assetOwner(asset);
                if (!owner || (owner.status && owner.status !== "active")) return false;
                if (
                    asset.visibility !== "public" ||
                    asset.moderationStatus !== "active" ||
                    (asset.reviewStatus || "approved") !== "approved"
                ) return false;
                if (!assetQueryMatches(asset, q)) return false;
                if (tag && !(asset.tags || []).includes(tag)) return false;
                if (rig && (!asset.preset || asset.preset.rigVersion !== rig)) return false;
                return true;
            });
            const ordered = sortAssetList(filtered, sort);
            const slice = ordered.slice((page - 1) * limit, (page - 1) * limit + limit);
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    assets: slice.map((asset) => assetShape(asset, session.user, false)),
                    total: ordered.length,
                    page,
                    limit
                })
            });
            return;
        }
        const downloadMatch = /^\/api\/community\/assets\/([^/]+)\/download\/([^/]+)$/.exec(url.pathname);
        if (request.method() === "GET" && downloadMatch) {
            const publicId = decodeURIComponent(downloadMatch[1]);
            const fmt = decodeURIComponent(downloadMatch[2]);
            const asset = assets.find((entry) => entry.publicId === publicId);
            if (!asset || (asset.reviewStatus || "approved") !== "approved") {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Asset not found." })
                });
                return;
            }
            const contentType = fmt === "glb" ? "model/gltf-binary"
                : fmt === "gltf" ? "model/gltf+json"
                : fmt === "zip" ? "application/zip"
                : "application/octet-stream";
            await route.fulfill({
                status: 200,
                headers: {
                    "content-type": contentType,
                    "content-disposition": `attachment; filename="model.${fmt}"`
                },
                body: Buffer.from("mock-download")
            });
            return;
        }
        await route.fulfill({ status: 404, body: "" });
    });

    page.route(/\/api\/account\/assets(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, code: "auth_required", message: "You must be signed in." })
            });
            return;
        }
        const request = route.request();
        const url = new URL(request.url());
        const account = findAccount(session.user.username);
        const ownerUsername = account.username.toLowerCase();
        if (request.method() === "GET" && url.pathname === "/api/account/assets") {
            const mine = sortAssetList(assets.filter((asset) => asset.ownerUsername === ownerUsername));
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    assets: mine.map((asset) => assetShape(asset, session.user, true))
                })
            });
            return;
        }
        if (request.method() === "POST" && url.pathname === "/api/account/assets/upload") {
            const contentType = request.headers()["content-type"] || "";
            const buffer = request.postDataBuffer() || Buffer.alloc(0);
            const boundaryMatch = /boundary=([^;]+)/i.exec(contentType);
            const fields = {};
            const files = {};
            if (boundaryMatch) {
                const boundary = boundaryMatch[1].trim().replace(/^"|"$/g, "");
                const raw = buffer.toString("latin1");
                for (const part of raw.split(`--${boundary}`)) {
                    const idx = part.indexOf("\r\n\r\n");
                    if (idx === -1) continue;
                    const headerText = part.slice(0, idx);
                    const valueRaw = part.slice(idx + 4).replace(/\r\n$/, "");
                    const nameMatch = /name="([^"]+)"/.exec(headerText);
                    if (!nameMatch) continue;
                    const filenameMatch = /filename="([^"]*)"/.exec(headerText);
                    if (filenameMatch) {
                        files[nameMatch[1]] = filenameMatch[1];
                    } else {
                        fields[nameMatch[1]] = Buffer.from(valueRaw, "latin1").toString("utf8");
                    }
                }
            }
            if (fields.title === "Trigger Validation Error") {
                await route.fulfill({
                    status: 422,
                    contentType: "application/json",
                    body: JSON.stringify({
                        success: false,
                        code: "model_invalid_geometry",
                        message: "Model geometry is invalid.",
                        errors: [
                            { code: "model_invalid_geometry", message: "Model geometry is invalid." },
                            { code: "model_invalid_texture", message: "Texture could not be decoded." }
                        ]
                    })
                });
                return;
            }
            if (!files.file) {
                await route.fulfill({
                    status: 400,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, code: "upload_model_missing_file", message: "Choose a model file." })
                });
                return;
            }
            const nowIso = new Date().toISOString();
            const publicId = `assetupl${String(nextAssetIndex).padStart(8, "0")}`;
            const sourceFormat = files.file.toLowerCase().endsWith(".glb") ? "glb" : "obj";
            const asset = {
                publicId,
                ownerUsername,
                title: String(fields.title || "").trim(),
                description: String(fields.description || "").trim(),
                tags: normalizeTags(fields.tags ? JSON.parse(fields.tags) : []),
                preset: null,
                thumbnailUrl: null,
                thumbnailMediaUrl: files.thumbnail ? `/api/media/models/pending/${publicId}/thumb.webp` : null,
                robloxUserId: fields.robloxUserId ? String(fields.robloxUserId) : null,
                robloxUsername: fields.robloxUsername || "",
                visibility: fields.visibility === "unlisted" ? "unlisted" : "public",
                moderationStatus: "active",
                moderationReason: null,
                sourceType: "uploaded_model",
                reviewStatus: "pending_review",
                category: fields.category || "avatar",
                license: fields.license || "personal_use",
                sourceFormat,
                fileSha256: "a".repeat(64),
                fileSizeBytes: 2048,
                validation: {
                    triangles: 12,
                    vertices: 8,
                    meshes: 1,
                    textures: 1,
                    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
                    warnings: [],
                    sha256: "a".repeat(64),
                    fileSizeBytes: 2048,
                    sourceFormat
                },
                reviewNote: null,
                reviewedAt: null,
                likeCount: 0,
                likedBy: new Set(),
                createdAt: nowIso,
                updatedAt: nowIso
            };
            nextAssetIndex += 1;
            assets.unshift(asset);
            assetCreates.push({ ...fields, files, sourceType: "uploaded_model" });
            addAudit("asset_submitted", "asset", publicId, {
                title: asset.title,
                sourceFormat,
                reviewStatus: "pending_review"
            });
            await route.fulfill({
                status: 201,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "Model uploaded and queued for admin review.",
                    asset: assetShape(asset, session.user, true)
                })
            });
            return;
        }
        if (request.method() === "POST" && url.pathname === "/api/account/assets") {
            const body = request.postDataJSON() || {};
            if (assets.filter((asset) => asset.ownerUsername === ownerUsername).length >= 50) {
                await route.fulfill({
                    status: 409,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, code: "asset_limit", message: "You can have at most 50 published assets." })
                });
                return;
            }
            const nowIso = new Date().toISOString();
            const asset = {
                publicId: `assetpub${String(nextAssetIndex).padStart(8, "0")}`,
                ownerUsername,
                title: String(body.title || "").trim(),
                description: String(body.description || "").trim(),
                tags: normalizeTags(body.tags),
                preset: body.preset && typeof body.preset === "object" ? { ...body.preset } : null,
                thumbnailUrl: body.thumbnailUrl || null,
                robloxUserId: String(body.robloxUserId || ""),
                robloxUsername: String(body.robloxUsername || ""),
                visibility: body.visibility === "unlisted" ? "unlisted" : "public",
                moderationStatus: "active",
                moderationReason: null,
                sourceType: "roblox_preset",
                reviewStatus: "approved",
                category: body.category || "avatar",
                license: body.license || "personal_use",
                sourceFormat: "roblox",
                thumbnailMediaUrl: null,
                fileSha256: null,
                fileSizeBytes: 0,
                validation: null,
                reviewNote: null,
                reviewedAt: null,
                likeCount: 0,
                likedBy: new Set(),
                createdAt: nowIso,
                updatedAt: nowIso
            };
            nextAssetIndex += 1;
            assets.unshift(asset);
            assetCreates.push(body);
            addAudit("asset_published", "asset", asset.publicId, {
                title: asset.title,
                robloxUserId: asset.robloxUserId,
                visibility: asset.visibility
            });
            await route.fulfill({
                status: 201,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "Asset published.",
                    asset: assetShape(asset, session.user, true)
                })
            });
            return;
        }
        if (request.method() === "PATCH" && url.pathname.startsWith("/api/account/assets/")) {
            const publicId = decodeURIComponent(url.pathname.split("/").pop());
            const asset = assets.find((entry) => entry.publicId === publicId && entry.ownerUsername === ownerUsername);
            if (!asset) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Asset not found." })
                });
                return;
            }
            const body = request.postDataJSON() || {};
            for (const key of ["title", "description", "thumbnailUrl", "visibility", "category", "license"]) {
                if (Object.prototype.hasOwnProperty.call(body, key)) {
                    asset[key] = key === "thumbnailUrl" ? (body[key] || null) : String(body[key]);
                }
            }
            if (Object.prototype.hasOwnProperty.call(body, "tags")) {
                asset.tags = normalizeTags(body.tags);
            }
            if (Object.prototype.hasOwnProperty.call(body, "preset")) {
                asset.preset = body.preset && typeof body.preset === "object" ? { ...body.preset } : null;
            }
            asset.updatedAt = new Date().toISOString();
            assetUpdates.push({ publicId, body });
            addAudit("asset_updated", "asset", publicId, { fields: Object.keys(body) });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "Asset updated.",
                    asset: assetShape(asset, session.user, true)
                })
            });
            return;
        }
        if (request.method() === "DELETE" && url.pathname.startsWith("/api/account/assets/")) {
            const publicId = decodeURIComponent(url.pathname.split("/").pop());
            const index = assets.findIndex((entry) => entry.publicId === publicId && entry.ownerUsername === ownerUsername);
            if (index === -1) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Asset not found." })
                });
                return;
            }
            assets.splice(index, 1);
            assetDeletes.push(publicId);
            addAudit("asset_deleted", "asset", publicId, {});
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "Asset deleted." })
            });
            return;
        }
        await route.fulfill({ status: 404, body: "" });
    });

    page.route(/\/api\/admin\/assets(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Authentication required." })
            });
            return;
        }
        if (session.user.role !== "admin") {
            await route.fulfill({
                status: 403,
                contentType: "application/json",
                body: JSON.stringify({ success: false, code: "admin_forbidden", message: "Administrator access required." })
            });
            return;
        }
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() === "GET" && url.pathname === "/api/admin/assets") {
            const q = (url.searchParams.get("q") || "").trim();
            const status = url.searchParams.get("status") || "";
            const filtered = assets.filter((asset) => {
                if (status && asset.moderationStatus !== status) return false;
                return assetQueryMatches(asset, q);
            });
            const ordered = sortAssetList(filtered);
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    assets: ordered.map((asset) => assetShape(asset, session.user, true)),
                    total: ordered.length,
                    page: 1,
                    limit: 50
                })
            });
            return;
        }
        if (request.method() === "PATCH" && url.pathname.startsWith("/api/admin/assets/")) {
            const publicId = decodeURIComponent(url.pathname.split("/").pop());
            const asset = assets.find((entry) => entry.publicId === publicId);
            if (!asset) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Asset not found." })
                });
                return;
            }
            const body = request.postDataJSON() || {};
            const status = body.moderationStatus;
            if (status !== "active" && status !== "hidden") {
                await route.fulfill({
                    status: 400,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Invalid status." })
                });
                return;
            }
            asset.moderationStatus = status;
            if (status === "active") {
                asset.moderationReason = Object.prototype.hasOwnProperty.call(body, "moderationReason")
                    ? (String(body.moderationReason || "").trim() || null)
                    : null;
            } else if (Object.prototype.hasOwnProperty.call(body, "moderationReason")) {
                asset.moderationReason = String(body.moderationReason || "").trim() || null;
            }
            asset.updatedAt = new Date().toISOString();
            assetModerations.push({ publicId, status, reason: asset.moderationReason });
            addAudit("admin_asset_moderated", "asset", publicId, {
                title: asset.title,
                moderationStatus: status,
                moderationReason: asset.moderationReason,
                ownerUsername: asset.ownerUsername
            });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "Asset moderation status updated.",
                    asset: assetShape(asset, session.user, true)
                })
            });
            return;
        }
        await route.fulfill({ status: 404, body: "" });
    });

    page.route(/\/api\/admin\/review-queue(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Authentication required." })
            });
            return;
        }
        if (session.user.role !== "admin") {
            await route.fulfill({
                status: 403,
                contentType: "application/json",
                body: JSON.stringify({ success: false, code: "admin_forbidden", message: "Administrator access required." })
            });
            return;
        }
        const request = route.request();
        const url = new URL(request.url());
        const pendingCount = assets.filter((asset) => (asset.reviewStatus || "approved") === "pending_review").length;
        const reviewShape = (asset) => ({
            ...assetShape(asset, session.user, true),
            fileSha256: asset.fileSha256 || null,
            validation: asset.validation || null,
            previewBaseUrl: asset.sourceType === "uploaded_model"
                ? `/api/media/models/${asset.reviewStatus === "approved" && asset.moderationStatus === "active" ? "approved" : "pending"}/${asset.publicId}`
                : null,
            author: assetShape(asset, session.user, true).author
        });
        if (request.method() === "GET" && url.pathname === "/api/admin/review-queue") {
            const status = url.searchParams.get("status") || "pending_review";
            const q = (url.searchParams.get("q") || "").trim();
            const filtered = assets.filter((asset) => {
                const review = asset.reviewStatus || "approved";
                const moderation = asset.moderationStatus || "active";
                if (status === "pending_review" && review !== "pending_review") return false;
                if (status === "approved" && !(review === "approved" && moderation === "active")) return false;
                if (status === "rejected" && review !== "rejected") return false;
                if (status === "hidden" && moderation !== "hidden") return false;
                return assetQueryMatches(asset, q);
            });
            const ordered = sortAssetList(filtered);
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    assets: ordered.map(reviewShape),
                    total: ordered.length,
                    pendingCount,
                    page: 1,
                    limit: 50
                })
            });
            return;
        }
        const approveMatch = /^\/api\/admin\/review-queue\/([^/]+)\/approve$/.exec(url.pathname);
        if (request.method() === "POST" && approveMatch) {
            const publicId = decodeURIComponent(approveMatch[1]);
            const asset = assets.find((entry) => entry.publicId === publicId);
            if (!asset) {
                await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ success: false, message: "Asset not found." }) });
                return;
            }
            if (asset.reviewStatus !== "pending_review") {
                await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ success: false, message: "Asset is not in a reviewable state." }) });
                return;
            }
            const body = request.postDataJSON() || {};
            asset.reviewStatus = "approved";
            asset.moderationStatus = "active";
            asset.moderationReason = null;
            asset.reviewNote = body.reviewNote || null;
            asset.reviewedAt = new Date().toISOString();
            asset.thumbnailMediaUrl = asset.thumbnailMediaUrl
                ? asset.thumbnailMediaUrl.replace("/pending/", "/approved/")
                : asset.thumbnailMediaUrl;
            asset.updatedAt = asset.reviewedAt;
            addAudit("admin_asset_approved", "asset", publicId, { title: asset.title, ownerUsername: asset.ownerUsername });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "Asset approved and published.",
                    asset: reviewShape(asset)
                })
            });
            return;
        }
        const rejectMatch = /^\/api\/admin\/review-queue\/([^/]+)\/reject$/.exec(url.pathname);
        if (request.method() === "POST" && rejectMatch) {
            const publicId = decodeURIComponent(rejectMatch[1]);
            const asset = assets.find((entry) => entry.publicId === publicId);
            if (!asset) {
                await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ success: false, message: "Asset not found." }) });
                return;
            }
            const body = request.postDataJSON() || {};
            const reason = String(body.reason || "").trim();
            if (!reason) {
                await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ success: false, code: "review_reason_required", message: "A rejection reason is required." }) });
                return;
            }
            asset.reviewStatus = "rejected";
            asset.reviewNote = reason;
            asset.reviewedAt = new Date().toISOString();
            asset.updatedAt = asset.reviewedAt;
            addAudit("admin_asset_rejected", "asset", publicId, { title: asset.title, ownerUsername: asset.ownerUsername, reason });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "Asset rejected.",
                    asset: reviewShape(asset)
                })
            });
            return;
        }
        await route.fulfill({ status: 404, body: "" });
    });

    page.route(/\/api\/account\/avatar$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, code: "auth_required", message: "You must be signed in." })
            });
            return;
        }
        const account = findAccount(session.user.username);
        const request = route.request();
        if (request.method() === "DELETE") {
            account.avatarUrl = null;
            session.user.avatarUrl = null;
            addAudit("avatar_removed", "user", account.publicId, {});
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "Profile picture removed.", avatarUrl: null })
            });
            return;
        }
        if (request.method() === "POST") {
            const contentType = request.headers()["content-type"] || "";
            const buffer = request.postDataBuffer() || Buffer.alloc(0);
            const raw = buffer.toString("latin1");
            const filenameMatch = /filename="([^"]*)"/.exec(raw);
            const filename = filenameMatch ? filenameMatch[1].toLowerCase() : "";
            if (!filename || filename.endsWith(".svg")) {
                await route.fulfill({
                    status: 422,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, code: "avatar_svg_rejected", message: "SVG uploads are not allowed." })
                });
                return;
            }
            if (filename.includes("big")) {
                await route.fulfill({
                    status: 413,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, code: "upload_too_large", message: "Upload exceeds the size limit." })
                });
                return;
            }
            if (filename.includes("corrupt")) {
                await route.fulfill({
                    status: 422,
                    contentType: "application/json",
                    body: JSON.stringify({
                        success: false,
                        code: "avatar_corrupt",
                        message: "The image could not be processed.",
                        errors: [
                            { code: "avatar_corrupt", message: "The image could not be processed." }
                        ]
                    })
                });
                return;
            }
            if (!contentType.includes("multipart/form-data")) {
                await route.fulfill({ status: 415, contentType: "application/json", body: JSON.stringify({ success: false, message: "Invalid content type." }) });
                return;
            }
            const hash = Array.from({ length: 16 }, (_, i) => "abcdef0123456789"[i]).join("");
            account.avatarUrl = `/api/media/avatars/${account.publicId}/${hash}.webp`;
            session.user.avatarUrl = account.avatarUrl;
            addAudit("avatar_updated", "user", account.publicId, {});
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "Profile picture updated.",
                    avatarUrl: account.avatarUrl,
                    user: { avatarUrl: account.avatarUrl }
                })
            });
            return;
        }
        await route.fulfill({ status: 404, body: "" });
    });

    page.route(/\/api\/media\/.*/, async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (/\.(png|jpe?g|webp)$/i.test(pathname)) {
            await route.fulfill({ status: 200, contentType: "image/png", body: MOCK_PNG });
            return;
        }
        if (pathname.endsWith(".obj")) {
            await route.fulfill({ status: 200, contentType: "text/plain", body: "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n" });
            return;
        }
        if (pathname.endsWith(".mtl")) {
            await route.fulfill({ status: 200, contentType: "text/plain", body: "newmtl mat\nKd 1 1 1\n" });
            return;
        }
        await route.fulfill({ status: 200, contentType: "application/octet-stream", body: Buffer.from("mock-model") });
    });

    page.route("**/api/health", async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ status: "online", version: "1.4.0-beta.1" })
        });
    });

    page.route("**/api/auth/me", async (route) => {
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                authenticated: Boolean(session.user),
                user: session.user || null
            })
        });
    });

    page.route("**/api/auth/register", async (route) => {
        const body = route.request().postDataJSON() || {};
        if (findAccount(body.username)) {
            await route.fulfill({
                status: 409,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Username is already taken." })
            });
            return;
        }
        const account = {
            publicId: `pub${accounts.length + 1}0000000000000`,
            username: String(body.username || "").toLowerCase(),
            displayName: body.displayName || body.username,
            email: body.email,
            password: body.password,
            role: "user",
            status: "active",
            bio: "",
            robloxUserId: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            lastLoginAt: "2026-01-01T00:00:00.000Z"
        };
        accounts.push(account);
        prefsByUser.set(account.username.toLowerCase(), {});
        ensureSessions(account);
        session.user = selfUser(account);
        await route.fulfill({
            status: 201,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                message: "Account created. You are now signed in.",
                user: session.user
            })
        });
    });

    page.route("**/api/auth/login", async (route) => {
        const body = route.request().postDataJSON() || {};
        const account = findAccount(body.identifier);
        if (!account || account.password !== body.password) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Incorrect username/email or password." })
            });
            return;
        }
        if (account.status === "suspended") {
            await route.fulfill({
                status: 403,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "This account is suspended." })
            });
            return;
        }
        ensureSessions(account);
        session.user = selfUser(account);
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                message: "Signed in successfully.",
                user: session.user
            })
        });
    });

    page.route("**/api/auth/logout", async (route) => {
        session.user = null;
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ success: true, message: "Signed out successfully." })
        });
    });

    page.route(/\/api\/account\/profile$/, async (route) => {
        if (route.request().method() !== "PATCH") {
            await route.fulfill({ status: 405, body: "" });
            return;
        }
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "You must be signed in." })
            });
            return;
        }
        const body = route.request().postDataJSON() || {};
        profilePatches.push(body);
        const account = findAccount(session.user.username);
        if (body.displayName !== undefined) account.displayName = String(body.displayName).trim();
        if (body.bio !== undefined) account.bio = String(body.bio).trim();
        if (body.robloxUserId !== undefined) {
            account.robloxUserId = body.robloxUserId === null || body.robloxUserId === ""
                ? null
                : String(body.robloxUserId);
        }
        session.user = selfUser(account);
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                message: "Profile updated successfully.",
                user: session.user
            })
        });
    });

    page.route(/\/api\/account\/password$/, async (route) => {
        if (route.request().method() !== "POST") {
            await route.fulfill({ status: 405, body: "" });
            return;
        }
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "You must be signed in." })
            });
            return;
        }
        const body = route.request().postDataJSON() || {};
        passwordPosts.push(body);
        const account = findAccount(session.user.username);
        if (account.password !== body.currentPassword) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({
                    success: false,
                    code: "invalid_current_password",
                    message: "Current password is incorrect."
                })
            });
            return;
        }
        account.password = body.newPassword;
        const sessions = ensureSessions(account);
        const revoked = sessions.filter((entry) => !entry.isCurrent).length;
        sessionsByUser.set(
            account.username.toLowerCase(),
            sessions.filter((entry) => entry.isCurrent)
        );
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                message: "Password changed. Other sessions were revoked.",
                revokedSessions: revoked
            })
        });
    });

    page.route(/\/api\/account\/sessions(?:\/.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "You must be signed in." })
            });
            return;
        }
        const request = route.request();
        const url = new URL(request.url());
        const account = findAccount(session.user.username);
        const sessions = ensureSessions(account);

        if (request.method() === "GET" && url.pathname === "/api/account/sessions") {
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, sessions })
            });
            return;
        }

        if (request.method() === "POST" && url.pathname.endsWith("/revoke-others")) {
            const kept = sessions.filter((entry) => entry.isCurrent);
            const revoked = sessions.length - kept.length;
            sessionsByUser.set(account.username.toLowerCase(), kept);
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "All other sessions were revoked.",
                    revoked
                })
            });
            return;
        }

        if (request.method() === "DELETE" && url.pathname.startsWith("/api/account/sessions/")) {
            const ref = decodeURIComponent(url.pathname.split("/").pop());
            const index = sessions.findIndex((entry) => entry.ref === ref);
            if (index === -1) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Session not found." })
                });
                return;
            }
            sessions.splice(index, 1);
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "Session revoked." })
            });
            return;
        }

        await route.fulfill({ status: 404, body: "" });
    });

    page.route(/\/api\/account\/prefs$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "You must be signed in." })
            });
            return;
        }
        const account = findAccount(session.user.username);
        const key = account.username.toLowerCase();
        if (route.request().method() === "GET") {
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, prefs: prefsByUser.get(key) || {} })
            });
            return;
        }
        if (route.request().method() === "PUT") {
            const body = route.request().postDataJSON() || {};
            prefsPuts.push(body);
            const next = { ...(prefsByUser.get(key) || {}), ...(body.prefs || {}) };
            prefsByUser.set(key, next);
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "Preferences saved.", prefs: next })
            });
            return;
        }
        await route.fulfill({ status: 405, body: "" });
    });

    const apiKeysByUser = new Map();
    const adminAuditLogs = [];
    let nextKeyIndex = 1;
    let nextAuditIndex = 1;
    const addAudit = (action, targetType, targetId, metadata = {}) => {
        adminAuditLogs.push({
            id: nextAuditIndex++,
            actorUserId: 1,
            actorUsername: session.user ? session.user.username : null,
            actorPublicId: session.user ? session.user.publicId : null,
            targetType,
            targetId,
            action,
            metadata,
            createdAt: new Date().toISOString()
        });
    };
    const keysFor = (account) => {
        const key = account.username.toLowerCase();
        if (!apiKeysByUser.has(key)) apiKeysByUser.set(key, []);
        return apiKeysByUser.get(key);
    };
    const publicKey = (key) => ({
        publicId: key.publicId,
        name: key.name,
        keyPrefix: key.keyPrefix,
        scopes: key.scopes,
        rateLimitMax: key.rateLimitMax,
        requestCount: key.requestCount,
        lastUsedAt: key.lastUsedAt,
        expiresAt: key.expiresAt,
        revokedAt: key.revokedAt,
        createdAt: key.createdAt
    });
    const adminUserShape = (account) => {
        const keys = keysFor(account).filter((key) => !key.revokedAt && (!key.expiresAt || new Date(key.expiresAt) > new Date()));
        const sessions = ensureSessions(account);
        return {
            ...publicUser(account),
            email: account.email || null,
            status: account.status || "active",
            lastLoginAt: account.lastLoginAt || null,
            activeKeyCount: keys.length,
            activeSessionCount: sessions.length
        };
    };

    page.route(/\/api\/account\/api-keys(?:\/.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "You must be signed in." })
            });
            return;
        }
        const request = route.request();
        const url = new URL(request.url());
        const account = findAccount(session.user.username);
        const keys = keysFor(account);

        if (request.method() === "GET" && url.pathname === "/api/account/api-keys") {
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, keys: keys.map(publicKey) })
            });
            return;
        }
        if (request.method() === "POST" && url.pathname === "/api/account/api-keys") {
            const body = request.postDataJSON() || {};
            const name = typeof body.name === "string" ? body.name.trim() : "";
            if (name.length < 1 || name.length > 64) {
                await route.fulfill({
                    status: 400,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Key name must be 1–64 characters." })
                });
                return;
            }
            const activeCount = keys.filter((key) => !key.revokedAt).length;
            if (activeCount >= 10) {
                await route.fulfill({
                    status: 409,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, code: "api_key_limit", message: "You can have at most 10 active API keys." })
                });
                return;
            }
            const raw = `aae_live_${"k".repeat(30)}${String(nextKeyIndex).padStart(4, "0")}abcd`;
            const key = {
                publicId: `keypub${String(nextKeyIndex).padStart(8, "0")}`,
                name,
                keyPrefix: raw.slice(0, 13),
                scopes: ["roblox:read"],
                rateLimitMax: 60,
                requestCount: 0,
                lastUsedAt: null,
                expiresAt: body.expiresInDays
                    ? new Date(Date.now() + Number(body.expiresInDays) * 86400000).toISOString()
                    : null,
                revokedAt: null,
                createdAt: new Date().toISOString()
            };
            nextKeyIndex += 1;
            keys.unshift(key);
            addAudit("api_key_created", "api_key", key.publicId, { name: key.name, keyPrefix: key.keyPrefix });
            await route.fulfill({
                status: 201,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "API key created. Copy it now; it will not be shown again.",
                    apiKey: raw,
                    key: publicKey(key)
                })
            });
            return;
        }
        if (request.method() === "DELETE" && url.pathname.startsWith("/api/account/api-keys/")) {
            const publicId = decodeURIComponent(url.pathname.split("/").pop());
            const key = keys.find((entry) => entry.publicId === publicId);
            if (!key) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "API key not found." })
                });
                return;
            }
            if (!key.revokedAt) {
                key.revokedAt = new Date().toISOString();
                addAudit("api_key_revoked", "api_key", publicId, { name: key.name, keyPrefix: key.keyPrefix });
            }
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "API key revoked." })
            });
            return;
        }
        await route.fulfill({ status: 405, body: "" });
    });

    page.route(/\/api\/admin\/users(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Authentication required." })
            });
            return;
        }
        if (session.user.role !== "admin") {
            await route.fulfill({
                status: 403,
                contentType: "application/json",
                body: JSON.stringify({ success: false, code: "admin_forbidden", message: "Administrator access required." })
            });
            return;
        }
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() === "GET" && url.pathname !== "/api/admin/users" && url.pathname.startsWith("/api/admin/users/")) {
            const identifier = decodeURIComponent(url.pathname.split("/").pop());
            const account = findAccountByIdentifier(identifier);
            if (!account) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "User not found." })
                });
                return;
            }
            const summary = adminInspectorSummary(account);
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    user: { ...adminUserShape(account), ...summary },
                    summary
                })
            });
            return;
        }
        if (request.method() === "GET" && url.pathname === "/api/admin/users") {
            const q = (url.searchParams.get("q") || "").toLowerCase();
            const role = url.searchParams.get("role") || "";
            const status = url.searchParams.get("status") || "";
            const users = accounts
                .filter((account) => {
                    if (role && (account.role || "user") !== role) return false;
                    if (status && (account.status || "active") !== status) return false;
                    if (q) {
                        const haystack = [account.username, account.displayName, account.email, account.publicId]
                            .filter(Boolean)
                            .join(" ")
                            .toLowerCase();
                        if (!haystack.includes(q)) return false;
                    }
                    return true;
                })
                .map(adminUserShape);
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, users, total: users.length, page: 1, limit: 50 })
            });
            return;
        }
        if (request.method() === "PATCH" && url.pathname.startsWith("/api/admin/users/")) {
            const identifier = decodeURIComponent(url.pathname.split("/").pop());
            const account = findAccountByIdentifier(identifier);
            if (!account) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "User not found." })
                });
                return;
            }
            const publicId = account.publicId;
            const body = request.postDataJSON() || {};
            const isSelf = session.user && session.user.publicId === publicId;
            if (isSelf && ((body.role && body.role !== "admin") || (body.status && body.status !== "active"))) {
                await route.fulfill({
                    status: 409,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, code: "self_action_forbidden", message: "You cannot demote or suspend your own account." })
                });
                return;
            }
            if (body.role) account.role = body.role;
            if (body.status) account.status = body.status;
            if (typeof body.displayName === "string" && body.displayName.trim()) account.displayName = body.displayName.trim();
            if (typeof body.bio === "string") account.bio = body.bio;
            if (body.robloxUserId !== undefined) account.robloxUserId = body.robloxUserId || null;
            if (body.status === "suspended") {
                sessionsByUser.set(account.username.toLowerCase(), []);
            }
            addAudit("admin_user_updated", "user", publicId, {
                username: account.username,
                role: account.role || "user",
                status: account.status || "active"
            });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: "User updated.",
                    user: adminUserShape(account)
                })
            });
            return;
        }
        if (request.method() === "POST" && url.pathname.endsWith("/revoke-sessions")) {
            const identifier = decodeURIComponent(url.pathname.split("/").slice(-2)[0]);
            const account = findAccountByIdentifier(identifier);
            if (!account) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "User not found." })
                });
                return;
            }
            sessionsByUser.set(account.username.toLowerCase(), []);
            addAudit("admin_sessions_revoked", "user", account.publicId, { username: account.username });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "User sessions revoked." })
            });
            return;
        }
        if (request.method() === "DELETE" && url.pathname.startsWith("/api/admin/users/")) {
            const identifier = decodeURIComponent(url.pathname.split("/").pop());
            const account = findAccountByIdentifier(identifier);
            if (!account) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "User not found." })
                });
                return;
            }
            if (session.user && session.user.publicId === account.publicId) {
                await route.fulfill({
                    status: 409,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, code: "self_action_forbidden", message: "You cannot delete your own account." })
                });
                return;
            }
            const body = request.postDataJSON() || {};
            if (body.confirmUsername !== account.username) {
                await route.fulfill({
                    status: 400,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, code: "confirm_username_mismatch", message: "Username confirmation does not match." })
                });
                return;
            }
            const idx = accounts.indexOf(account);
            if (idx >= 0) accounts.splice(idx, 1);
            adminUserDeletes.push(account.username);
            addAudit("admin_user_deleted", "user", account.publicId, { username: account.username });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "User account deleted." })
            });
            return;
        }
        await route.fulfill({ status: 404, body: "" });
    });

    page.route(/\/api\/admin\/api-keys(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Authentication required." })
            });
            return;
        }
        if (session.user.role !== "admin") {
            await route.fulfill({
                status: 403,
                contentType: "application/json",
                body: JSON.stringify({ success: false, code: "admin_forbidden", message: "Administrator access required." })
            });
            return;
        }
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() === "GET" && url.pathname === "/api/admin/api-keys") {
            const all = [];
            for (const account of accounts) {
                for (const key of keysFor(account)) {
                    all.push({
                        ...publicKey(key),
                        ownerUsername: account.username,
                        ownerPublicId: account.publicId
                    });
                }
            }
            const status = url.searchParams.get("status") || "";
            const q = (url.searchParams.get("q") || "").toLowerCase();
            const userFilter = (url.searchParams.get("user") || "").trim().toLowerCase();
            if (userFilter && !findAccountByIdentifier(url.searchParams.get("user") || "")) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "User not found." })
                });
                return;
            }
            const filtered = all.filter((key) => {
                if (userFilter && key.ownerUsername.toLowerCase() !== userFilter && key.ownerPublicId.toLowerCase() !== userFilter) return false;
                const keyStatus = key.revokedAt ? "revoked" : "active";
                if (status && keyStatus !== status) return false;
                if (q) {
                    const haystack = [key.name, key.keyPrefix, key.ownerUsername].join(" ").toLowerCase();
                    if (!haystack.includes(q)) return false;
                }
                return true;
            });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, keys: filtered, total: filtered.length, page: 1, limit: 50 })
            });
            return;
        }
        if (request.method() === "DELETE" && url.pathname.startsWith("/api/admin/api-keys/")) {
            const publicId = decodeURIComponent(url.pathname.split("/").pop());
            let found = null;
            for (const account of accounts) {
                const key = keysFor(account).find((entry) => entry.publicId === publicId);
                if (key) {
                    found = { account, key };
                    break;
                }
            }
            if (!found) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "API key not found." })
                });
                return;
            }
            if (!found.key.revokedAt) {
                found.key.revokedAt = new Date().toISOString();
                addAudit("admin_api_key_revoked", "api_key", publicId, {
                    name: found.key.name,
                    keyPrefix: found.key.keyPrefix,
                    ownerUsername: found.account.username
                });
            }
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "API key revoked." })
            });
            return;
        }
        await route.fulfill({ status: 404, body: "" });
    });

    page.route(/\/api\/admin\/audit-logs(?:\?.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Authentication required." })
            });
            return;
        }
        if (session.user.role !== "admin") {
            await route.fulfill({
                status: 403,
                contentType: "application/json",
                body: JSON.stringify({ success: false, code: "admin_forbidden", message: "Administrator access required." })
            });
            return;
        }
        const url = new URL(route.request().url());
        const action = url.searchParams.get("action") || "";
        const userFilter = (url.searchParams.get("user") || "").trim().toLowerCase();
        const targetAccount = userFilter ? findAccountByIdentifier(url.searchParams.get("user") || "") : null;
        if (userFilter && !targetAccount) {
            await route.fulfill({
                status: 404,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "User not found." })
            });
            return;
        }
        const logs = adminAuditLogs
            .filter((entry) => {
                if (action && entry.action !== action) return false;
                if (targetAccount) {
                    const isActor = String(entry.actorUsername || "").toLowerCase() === targetAccount.username.toLowerCase();
                    const isTarget = entry.targetId === targetAccount.publicId;
                    if (!isActor && !isTarget) return false;
                }
                return true;
            })
            .slice()
            .sort((a, b) => b.id - a.id);
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ success: true, logs, total: logs.length, page: 1, limit: 50 })
        });
    });

    page.route("**/api/admin/health", async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Authentication required." })
            });
            return;
        }
        if (session.user.role !== "admin") {
            await route.fulfill({
                status: 403,
                contentType: "application/json",
                body: JSON.stringify({ success: false, code: "admin_forbidden", message: "Administrator access required." })
            });
            return;
        }
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
                success: true,
                health: {
                    status: "online",
                    version: "1.4.0-beta.3",
                    uptimeSeconds: 3725,
                    authEnabled: true,
                    db: { status: "ok", latencyMs: 3 },
                    memory: { rssBytes: 157286400, heapUsedBytes: 62914560, heapTotalBytes: 104857600 },
                    workerPool: { size: 2, workers: 2, idle: 1, active: 1, queued: 0, closed: false },
                    queues: {
                        conversion: { active: 1, queued: 2, maxConcurrent: 2 },
                        parts: { active: 0, queued: 0, maxConcurrent: 2 },
                        downloads: { active: 0, queued: 1, maxConcurrent: 2 }
                    },
                    profileCache: { entries: 5, ttlMs: 90000, maxEntries: 200 }
                }
            })
        });
    });

    page.route(/\/api\/admin\/assets(?:\/[^?]*)?(?:\?.*)?$/, async (route) => {
        if (!session.user) {
            await route.fulfill({
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Authentication required." })
            });
            return;
        }
        if (session.user.role !== "admin") {
            await route.fulfill({
                status: 403,
                contentType: "application/json",
                body: JSON.stringify({ success: false, code: "admin_forbidden", message: "Administrator access required." })
            });
            return;
        }
        const request = route.request();
        const url = new URL(request.url());
        const pathname = url.pathname;
        if (request.method() === "GET" && pathname === "/api/admin/assets") {
            const q = (url.searchParams.get("q") || "").toLowerCase();
            const status = url.searchParams.get("status") || "";
            const userFilter = (url.searchParams.get("user") || "").trim().toLowerCase();
            if (userFilter && !findAccountByIdentifier(url.searchParams.get("user") || "")) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "User not found." })
                });
                return;
            }
            const list = sortAssetList(assets.filter((asset) => {
                if (userFilter && asset.ownerUsername.toLowerCase() !== userFilter) return false;
                if (status && asset.moderationStatus !== status) return false;
                if (q && !assetQueryMatches(asset, q)) return false;
                return true;
            })).map((asset) => assetShape(asset, session.user, true));
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, assets: list, total: list.length, page: 1, limit: 50 })
            });
            return;
        }
        if (request.method() === "POST" && pathname === "/api/admin/assets/bulk") {
            const body = request.postDataJSON() || {};
            const action = String(body.action || "");
            const ids = Array.isArray(body.publicIds) ? body.publicIds : [];
            if (!ids.length || ids.length > 25) {
                await route.fulfill({
                    status: 400,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Invalid bulk asset list (max 25)." })
                });
                return;
            }
            const succeeded = [];
            const failed = [];
            for (const publicId of ids) {
                const idx = assets.findIndex((asset) => asset.publicId === publicId);
                if (idx < 0) {
                    failed.push({ publicId, code: "asset_not_found", message: "Asset not found." });
                    continue;
                }
                if (action === "delete") {
                    assets.splice(idx, 1);
                    assetDeletes.push(publicId);
                    addAudit("admin_asset_deleted", "asset", publicId, { bulk: true });
                } else if (action === "hide") {
                    assets[idx].moderationStatus = "hidden";
                    assets[idx].moderationReason = body.reason || null;
                    assetModerations.push({ publicId, status: "hidden", reason: body.reason || "" });
                    addAudit("admin_asset_moderated", "asset", publicId, { moderationStatus: "hidden", bulk: true });
                } else if (action === "restore") {
                    assets[idx].moderationStatus = "active";
                    assets[idx].moderationReason = null;
                    assetModerations.push({ publicId, status: "active", reason: "" });
                    addAudit("admin_asset_moderated", "asset", publicId, { moderationStatus: "active", bulk: true });
                } else if (action === "approve" || action === "reject") {
                    if ((assets[idx].reviewStatus || "approved") !== "pending_review") {
                        failed.push({ publicId, code: "review_invalid_state", message: "Asset is not in a reviewable state." });
                        continue;
                    }
                    assets[idx].reviewStatus = action === "approve" ? "approved" : "rejected";
                    if (action === "approve") assets[idx].moderationStatus = "active";
                    if (action === "reject") assets[idx].reviewNote = body.reason || null;
                    addAudit(action === "approve" ? "admin_asset_approved" : "admin_asset_rejected", "asset", publicId, { bulk: true });
                } else {
                    await route.fulfill({
                        status: 400,
                        contentType: "application/json",
                        body: JSON.stringify({ success: false, message: "Invalid bulk action." })
                    });
                    return;
                }
                succeeded.push(publicId);
            }
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "Bulk action complete.", succeeded, failed })
            });
            return;
        }
        if (request.method() === "POST" && pathname.endsWith("/transfer")) {
            const publicId = decodeURIComponent(pathname.split("/").slice(-2)[0]);
            const asset = assets.find((entry) => entry.publicId === publicId);
            if (!asset) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Asset not found." })
                });
                return;
            }
            const body = request.postDataJSON() || {};
            const target = findAccount(body.targetUsername);
            if (!target) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "User not found." })
                });
                return;
            }
            const fromUsername = asset.ownerUsername;
            asset.ownerUsername = target.username.toLowerCase();
            adminAssetTransfers.push({ publicId, targetUsername: target.username, fromUsername });
            addAudit("admin_asset_transferred", "asset", publicId, { fromUsername, toUsername: target.username });
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "Asset ownership transferred.", asset: assetShape(asset, session.user, true) })
            });
            return;
        }
        if (request.method() === "PATCH" && pathname.startsWith("/api/admin/assets/")) {
            const publicId = decodeURIComponent(pathname.split("/").pop());
            const asset = assets.find((entry) => entry.publicId === publicId);
            if (!asset) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Asset not found." })
                });
                return;
            }
            const body = request.postDataJSON() || {};
            const hasOwn = (key) => Object.prototype.hasOwnProperty.call(body, key);
            const hasModeration = hasOwn("moderationStatus");
            if (hasModeration && body.moderationStatus !== "active" && body.moderationStatus !== "hidden") {
                await route.fulfill({
                    status: 400,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Invalid status." })
                });
                return;
            }
            const metadataKeys = ["title", "description", "tags", "category", "license", "visibility"];
            const hasMetadata = metadataKeys.some((key) => hasOwn(key));
            if (!hasModeration && !hasMetadata) {
                await route.fulfill({
                    status: 400,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "No changes." })
                });
                return;
            }
            if (hasModeration) {
                const status = body.moderationStatus;
                asset.moderationStatus = status;
                if (status === "active") {
                    asset.moderationReason = hasOwn("moderationReason")
                        ? (String(body.moderationReason || "").trim() || null)
                        : null;
                } else if (hasOwn("moderationReason")) {
                    asset.moderationReason = String(body.moderationReason || "").trim() || null;
                }
                assetModerations.push({ publicId, status, reason: asset.moderationReason });
                addAudit("admin_asset_moderated", "asset", publicId, {
                    title: asset.title,
                    moderationStatus: status,
                    moderationReason: asset.moderationReason,
                    ownerUsername: asset.ownerUsername
                });
            }
            if (hasMetadata) {
                for (const key of ["title", "description", "category", "license", "visibility"]) {
                    if (hasOwn(key)) asset[key] = body[key];
                }
                if (Array.isArray(body.tags)) asset.tags = normalizeTags(body.tags);
                assetUpdates.push({ publicId, body });
                addAudit("admin_asset_updated", "asset", publicId, { fields: Object.keys(body) });
            }
            asset.updatedAt = new Date().toISOString();
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    message: hasMetadata ? "Asset updated." : "Asset moderation status updated.",
                    asset: assetShape(asset, session.user, true)
                })
            });
            return;
        }
        if (request.method() === "DELETE" && pathname.startsWith("/api/admin/assets/")) {
            const publicId = decodeURIComponent(pathname.split("/").pop());
            const idx = assets.findIndex((entry) => entry.publicId === publicId);
            if (idx < 0) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "Asset not found." })
                });
                return;
            }
            assets.splice(idx, 1);
            assetDeletes.push(publicId);
            addAudit("admin_asset_deleted", "asset", publicId, {});
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ success: true, message: "Asset deleted." })
            });
            return;
        }
        await route.fulfill({ status: 404, body: "" });
    });

    page.route("**/api/users/**", async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        const assetsMatch = /^\/api\/users\/([^/]+)\/assets$/.exec(pathname);
        if (assetsMatch) {
            const username = decodeURIComponent(assetsMatch[1]).toLowerCase();
            const account = findAccount(username);
            if (!account || (account.status && account.status !== "active")) {
                await route.fulfill({
                    status: 404,
                    contentType: "application/json",
                    body: JSON.stringify({ success: false, message: "User not found." })
                });
                return;
            }
            const list = sortAssetList(assets.filter((asset) => {
                return asset.ownerUsername === username
                    && asset.visibility === "public"
                    && asset.moderationStatus === "active"
                    && (asset.reviewStatus || "approved") === "approved";
            }));
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    assets: list.map((asset) => assetShape(asset, session.user, false))
                })
            });
            return;
        }
        const username = decodeURIComponent(pathname.split("/api/users/")[1].split(/[?#]/)[0]);
        const account = findAccount(username);
        if (!account) {
            await route.fulfill({
                status: 404,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "User not found." })
            });
            return;
        }
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ success: true, user: publicUser(account) })
        });
    });

    if (session.user) {
        const account = findAccount(session.user.username);
        if (account) ensureSessions(account);
    }

    return {
        accounts,
        session,
        prefsByUser,
        prefsPuts,
        profilePatches,
        passwordPosts,
        apiKeysByUser,
        adminAuditLogs,
        passkeysByUser,
        oauthByUser,
        passkeyOptionsPosts,
        passkeyVerifyPosts,
        passkeyAdds,
        passkeyRenames,
        passkeyRemoves,
        oauthUnlinks,
        assets,
        assetCreates,
        assetUpdates,
        assetDeletes,
        assetModerations,
        assetLikes,
        siteStatus,
        siteControlsPatches,
        siteControlsPrunes,
        siteControlsFlushes,
        adminUserDeletes,
        adminAssetTransfers
    };
}

test.describe("v1.4.0-beta.1 accounts", () => {
    test("/u/demo SPA route loads cleanly with zero 404/MIME errors and shows public profile", async ({ page }) => {
        const failedResponses = [];
        const frontendErrors = [];
        page.on("response", (res) => {
            if (res.url().startsWith(BASE) && res.status() >= 400) {
                failedResponses.push({ url: res.url(), status: res.status() });
            }
        });
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                frontendErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => frontendErrors.push(err.message));

        installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                bio: "Public bio text",
                robloxUserId: 123456,
                role: "user"
            }]
        });

        const res = await page.goto(`${BASE}/u/demo`, { waitUntil: "domcontentloaded" });
        expect(res.status()).toBe(200);

        await expect(page.locator("#view-account")).toBeVisible();
        await expect(page.locator("#view-exporter")).toBeHidden();
        await expect(page.locator("#accountPanel")).toContainText("Demo User");
        await expect(page.locator("#accountPanel")).toContainText("@demo");
        await expect(page.locator("#accountPanel")).toContainText("Public Profile");
        await expect(page.locator("#accountPanel")).toContainText("Public bio text");
        // Visitor viewing another user sees public profile + published assets tab.
        await expect(page.locator('[data-account-tab="published-assets"]')).toBeVisible();
        await expect(page.locator("#accountPanel")).not.toContainText("API Keys");
        await expect(page.locator("#accountPanel")).not.toContainText("Admin");
        await expect(page.locator("#accountPanel")).not.toContainText("Sign Out");
        await expect(page.locator("#accountPanel")).not.toContainText("demo@example.com");

        const cssLink = await page.locator('link[rel="stylesheet"]').getAttribute("href");
        expect(cssLink).toBe("/styles.css");
        const scriptSrc = await page.locator('script[type="module"]').getAttribute("src");
        expect(scriptSrc).toBe("/app.js");

        const cssRes = await page.request.get(`${BASE}/styles.css`);
        expect(cssRes.headers()["content-type"]).toContain("text/css");
        const jsRes = await page.request.get(`${BASE}/app.js`);
        expect(jsRes.headers()["content-type"]).toContain("javascript");
        const mjsRes = await page.request.get(`${BASE}/ui-helpers.mjs`);
        expect(mjsRes.headers()["content-type"]).toContain("javascript");

        await page.waitForTimeout(500);
        expect(failedResponses).toEqual([]);
        expect(frontendErrors).toEqual([]);
    }, 30000);

    test("guest exporter still works without logging in", async ({ page }) => {
        await installMockApi(page);
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#view-exporter")).toBeVisible();
        await expect(page.locator("#sidebarAccountGuest")).toBeVisible();
        await expect(page.locator("#openAuthModalBtn")).toBeVisible();

        await searchFor(page, "model");
        await expect(page.locator("#accountInfo")).toContainText("Model");
        await expect(page.locator(".split-button")).toHaveClass(/is-ready/);
        await expect(page.locator("#sidebarAccountGuest")).toBeVisible();
    }, 30000);

    test("mocked register, owner panel, sign out, login, and admin section flows", async ({ page }) => {
        const { session } = installAuthMocks(page, {
            users: [
                {
                    publicId: "pubdemo000000000",
                    username: "demo",
                    displayName: "Demo User",
                    email: "demo@example.com",
                    password: "demo-password",
                    bio: "Demo bio",
                    role: "user"
                },
                {
                    publicId: "pubadmin00000000",
                    username: "admin",
                    displayName: "Site Admin",
                    email: "admin@example.com",
                    password: "admin-password",
                    role: "admin"
                }
            ]
        });
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);

        // Register via modal.
        await page.locator("#openRegisterModalBtn").click();
        await expect(page.locator("#authModal")).toBeVisible();
        await expect(page.locator("#authUsernameField")).toBeVisible();
        await page.locator("#authDisplayName").fill("New Tester");
        await page.locator("#authUsername").fill("new_tester");
        await page.locator("#authEmail").fill("new@example.com");
        await page.locator("#authPassword").fill("tester-password");
        await page.locator("#authSubmit").click();
        await expect(page.locator("#authModal")).toBeHidden();
        await expect(page.locator("#sidebarAccountUser")).toBeVisible();
        await expect(page.locator("#sidebarAccountName")).toHaveText("New Tester");
        await expect(page.locator("#sidebarAccountHandle")).toHaveText("@new_tester");
        expect(session.user.username).toBe("new_tester");

        // Owner panel via sidebar account link.
        await page.locator("#sidebarAccountLink").click();
        await expect(page).toHaveURL(`${BASE}/u/new_tester`);
        await expect(page.locator("#view-account")).toBeVisible();
        await expect(page.locator("#accountPanel")).toContainText("This is your account");
        await expect(page.locator("#accountPanel")).toContainText("General");
        await expect(page.locator("#accountPanel")).toContainText("Overview");
        await expect(page.locator("#accountPanel")).toContainText("Published Assets");
        await expect(page.locator("#accountPanel")).toContainText("API Keys");
        await expect(page.locator("#accountPanel")).toContainText("new@example.com");
        await expect(page.locator("#accountPanel")).not.toContainText("Admin");
        await expect(page.locator("#accountSignOutBtn")).toBeVisible();

        // General section is collapsible.
        const generalSection = page.locator(".account-section").first();
        await expect(generalSection).toHaveAttribute("open", "");
        await generalSection.locator(":scope > summary").click();
        await expect(generalSection).not.toHaveAttribute("open", "");
        await generalSection.locator(":scope > summary").click();
        await expect(generalSection).toHaveAttribute("open", "");

        // Sign out from owner panel -> public visitor view.
        await page.locator("#accountSignOutBtn").click();
        await expect(page.locator("#accountPanel")).toContainText("Public Profile");
        await expect(page.locator("#accountPanel")).not.toContainText("Sign Out");
        await expect(page.locator("#accountPanel")).not.toContainText("This is your account");
        await expect(page.locator("#sidebarAccountGuest")).toBeVisible();
        expect(session.user).toBeNull();

        // Login via modal with email; wrong password first shows generic error.
        await page.locator("#openAuthModalBtn").click();
        await expect(page.locator("#authIdentifierField")).toBeVisible();
        await page.locator("#authIdentifier").fill("demo@example.com");
        await page.locator("#authPassword").fill("wrong-password");
        await page.locator("#authSubmit").click();
        await expect(page.locator("#authError")).toBeVisible();
        await expect(page.locator("#authError")).toContainText("Incorrect username/email or password.");
        await expect(page.locator("#authModal")).toBeVisible();

        await page.locator("#authPassword").fill("demo-password");
        await page.locator("#authSubmit").click();
        await expect(page.locator("#authModal")).toBeHidden();
        await expect(page.locator("#sidebarAccountHandle")).toHaveText("@demo");
        // We were on /u/new_tester, so it reloads as a visitor profile now.
        await expect(page.locator("#accountPanel")).toContainText("New Tester");
        await expect(page.locator("#accountPanel")).toContainText("Public Profile");
        await expect(page.locator("#accountPanel")).not.toContainText("This is your account");

        // Sign out from sidebar, then login as admin and verify Admin section.
        await page.locator("#sidebarSignOutBtn").click();
        await expect(page.locator("#sidebarAccountGuest")).toBeVisible();
        await page.locator("#openAuthModalBtn").click();
        await page.locator("#authIdentifier").fill("admin");
        await page.locator("#authPassword").fill("admin-password");
        await page.locator("#authSubmit").click();
        await expect(page.locator("#sidebarAccountHandle")).toHaveText("@admin");
        await page.locator("#sidebarAccountLink").click();
        await expect(page).toHaveURL(`${BASE}/u/admin`);
        await expect(page.locator("#accountPanel")).toContainText("Site Admin");
        await expect(page.locator("#accountPanel")).toContainText("Admin");
        await expect(page.locator("#accountPanel")).toContainText("Users");
        await expect(page.locator(".account-admin")).toBeVisible();
    }, 45000);
});

// ---- v1.4.0-beta.2: profile editing, Security, and preferences sync ----

test.describe("v1.4.0-beta.2 account security and sync", () => {
    async function signInWithModal(page, identifier, password) {
        await page.locator("#openAuthModalBtn").click();
        await expect(page.locator("#authModal")).toBeVisible();
        await page.locator("#authIdentifier").fill(identifier);
        await page.locator("#authPassword").fill(password);
        await page.locator("#authSubmit").click();
        await expect(page.locator("#authModal")).toBeHidden();
        await expect(page.locator("#sidebarAccountUser")).toBeVisible();
    }

    test("owner profile edit, Security tab, session revoke, and public visibility with zero CSP errors", async ({ page }) => {
        const consoleErrors = [];
        const failedResponses = [];
        await page.addInitScript(() => {
            window.__cspViolations = [];
            document.addEventListener("securitypolicyviolation", (event) => {
                window.__cspViolations.push({
                    directive: event.violatedDirective,
                    blockedURI: event.blockedURI
                });
            });
        });
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));
        page.on("response", (res) => {
            if (!res.url().startsWith(BASE) || res.status() < 400) {
                return;
            }
            // The wrong-current-password step intentionally triggers a 401.
            if (res.status() === 401 && res.url().endsWith("/api/account/password")) {
                return;
            }
            failedResponses.push({ url: res.url(), status: res.status() });
        });

        const mocks = installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                bio: "Demo bio",
                robloxUserId: 123456,
                role: "user"
            }]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInWithModal(page, "demo", "demo-password");
        await page.locator("#sidebarAccountLink").click();
        await expect(page).toHaveURL(`${BASE}/u/demo`);
        await expect(page.locator("#accountPanel")).toContainText("This is your account");

        // Owner tabs: Security + Preferences + API Keys + Published Assets present, admin absent for role user.
        for (const tab of ["overview", "security", "preferences", "api-keys", "published-assets"]) {
            await expect(page.locator(`[data-account-tab="${tab}"]`)).toBeVisible();
        }
        await expect(page.locator("[data-account-tab]")).toHaveCount(5);
        await expect(page.locator("#accountPanel")).toContainText("Published Assets");
        await expect(page.locator("#accountPanel")).toContainText("API Keys");
        await expect(page.locator("#accountPanel")).not.toContainText("Admin");

        // Overview inline profile edit + validation (Edit profile is collapsed by default).
        await expect(page.locator("#accountEditProfile")).toBeVisible();
        await expect(page.locator("#accountEditProfile")).not.toHaveAttribute("open", "");
        await expect(page.locator("#accountProfileForm")).toBeHidden();
        await page.locator("#accountEditProfile > summary").click();
        await expect(page.locator("#accountEditProfile")).toHaveAttribute("open", "");
        await expect(page.locator("#accountProfileForm")).toBeVisible();
        await page.locator("#accountDisplayName").fill("");
        await page.locator("#accountProfileSave").click();
        await expect(page.locator("#accountProfileError")).toBeVisible();
        await expect(page.locator("#accountProfileError")).toContainText("Display name must be 1–48 characters.");

        await page.locator("#accountDisplayName").fill("Edited Demo");
        await page.locator("#accountBio").fill("Edited bio text");
        await page.locator("#accountRobloxUserId").fill("987654321");
        await page.locator("#accountProfileSave").click();
        await expect(page.locator("#accountPanel")).toContainText("Edited Demo");
        await expect(page.locator("#accountPanel")).toContainText("Edited bio text");
        await expect(page.locator("#sidebarAccountName")).toHaveText("Edited Demo");
        expect(mocks.profilePatches.length).toBe(1);
        expect(mocks.profilePatches[0]).toEqual({
            displayName: "Edited Demo",
            bio: "Edited bio text",
            robloxUserId: "987654321"
        });

        // Security tab: sessions list, individual revoke, revoke others.
        await page.locator('[data-account-tab="security"]').click();
        await expect(page.locator("#accountPasswordForm")).toBeVisible();
        await expect(page.locator("#accountSessionsList")).toContainText("Second Device");
        await expect(page.locator(".account-session-item")).toHaveCount(3);
        await expect(page.locator(".account-current-badge")).toHaveText("Current");

        await page.locator('[data-session-revoke="bbbbbbbbbbbbbbbb"]').click();
        await expect(page.locator(".account-session-item")).toHaveCount(2);
        await expect(page.locator("#accountSessionsList")).not.toContainText("Second Device");
        await expect(page.locator(".account-current-badge")).toHaveText("Current");

        await page.locator('[data-account-action="revoke-others"]').click();
        await expect(page.locator(".account-session-item")).toHaveCount(1);
        await expect(page.locator("#accountSessionsList")).toContainText("Playwright Browser");
        await expect(page.locator(".account-current-badge")).toHaveText("Current");

        // Password change: wrong current password shows error; correct succeeds.
        await page.locator("#accountCurrentPassword").fill("wrong-password");
        await page.locator("#accountNewPassword").fill("new-demo-password");
        await page.locator("#accountConfirmPassword").fill("new-demo-password");
        await page.locator("#accountPasswordSave").click();
        await expect(page.locator("#accountPasswordError")).toBeVisible();
        await expect(page.locator("#accountPasswordError")).toContainText("Current password is incorrect.");

        await page.locator("#accountCurrentPassword").fill("demo-password");
        await page.locator("#accountNewPassword").fill("new-demo-password");
        await page.locator("#accountConfirmPassword").fill("new-demo-password");
        await page.locator("#accountPasswordSave").click();
        await expect.poll(() => mocks.passwordPosts.length).toBe(2);
        await expect(page.locator("#toasts .toast").last()).toContainText("Password changed");
        await expect(page.locator(".account-session-item")).toHaveCount(1);

        // Preferences tab renders synced preference summary and local-only note.
        await page.locator('[data-account-tab="preferences"]').click();
        await expect(page.locator("#accountPreferencesFacts")).toBeVisible();
        await expect(page.locator("#accountPreferencesFacts")).toContainText("Obsidian (dark)");
        await expect(page.locator("#accountPanel")).toContainText("Custom API base URL stays on this device only.");

        // Sign out: public visitor view hides owner-only tabs/forms/security.
        await page.locator("#accountSignOutBtn").click();
        await expect(page.locator("#accountPanel")).toContainText("Public Profile");
        await expect(page.locator("#accountPanel")).not.toContainText("This is your account");
        await expect(page.locator("#accountPanel")).not.toContainText("Security");
        await expect(page.locator("#accountPanel")).not.toContainText("Preferences");
        await expect(page.locator("#accountPanel")).not.toContainText("Edit profile");
        await expect(page.locator("#accountPanel")).not.toContainText("Active sessions");
        await expect(page.locator("#accountPanel")).not.toContainText("Sign Out");
        await expect(page.locator("#accountProfileForm")).toHaveCount(0);
        await expect(page.locator("#accountPasswordForm")).toHaveCount(0);
        await expect(page.locator("#accountSessionsList")).toHaveCount(0);
        await expect(page.locator("#accountPanel")).not.toContainText("demo@example.com");

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
        expect(failedResponses).toEqual([]);
    }, 45000);

    test("preferences hydrate on sign-in, debounce-save whitelisted keys, and leave custom API URL local-only", async ({ page }) => {
        const consoleErrors = [];
        await page.addInitScript(() => {
            window.__cspViolations = [];
            document.addEventListener("securitypolicyviolation", (event) => {
                window.__cspViolations.push(event.violatedDirective);
            });
        });
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        const mocks = installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                bio: "Demo bio",
                role: "user",
                prefs: {
                    theme: "light",
                    accent: "violet",
                    format: "fbx",
                    subdivision: "2",
                    rigVersion: "standard",
                    bendAllByDefault: true,
                    autoRigDefault: false,
                    exportName: "synced_name"
                }
            }]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInWithModal(page, "demo", "demo-password");

        // Hydrated from account into localStorage and live theme/accent.
        await expect.poll(() => page.evaluate(() => {
            const prefs = JSON.parse(localStorage.getItem("aae_prefs") || "{}");
            return prefs.theme;
        })).toBe("light");
        const hydrated = await page.evaluate(() => JSON.parse(localStorage.getItem("aae_prefs") || "{}"));
        expect(hydrated.accent).toBe("violet");
        expect(hydrated.format).toBe("fbx");
        expect(hydrated.subdivision).toBe("2");
        expect(hydrated.rigVersion).toBe("standard");
        expect(hydrated.bendAllByDefault).toBe("true");
        expect(hydrated.autoRigByDefault).toBe("false");
        expect(hydrated.exportName).toBe("synced_name");
        expect(await page.evaluate(() => document.documentElement.getAttribute("data-theme"))).toBe("light");
        expect(await page.evaluate(() => document.documentElement.getAttribute("data-accent"))).toBe("violet");
        expect(mocks.prefsPuts.length).toBe(0, "hydration must not echo a PUT");

        await page.locator('button.nav-item[data-view="settings"]').click();
        await expect(page.locator("#settingsTheme")).toHaveValue("light");
        await expect(page.locator("#settingsPreferredFormat")).toHaveValue("fbx");
        await expect(page.locator("#settingsPreferredSubdivision")).toHaveValue("2");
        await expect(page.locator("#settingsPreferredRigVersion")).toHaveValue("standard");
        await expect(page.locator("#settingsBendAllByDefault")).toBeChecked();
        await expect(page.locator("#settingsAutoRigByDefault")).not.toBeChecked();
        await expect(page.locator("#settingsExportName")).toHaveValue("synced_name");

        // Custom API base URL stays local-only and never enters sync payloads.
        await page.evaluate(() => localStorage.setItem("aae_api_base_url", "https://custom.example.test"));

        // Two rapid changes are debounced into one PUT with whitelisted keys.
        await page.locator("#settingsPreferredFormat").selectOption("gltf");
        await page.locator("#settingsPreferredSubdivision").selectOption("3");
        await expect.poll(() => mocks.prefsPuts.length).toBe(1);
        await page.waitForTimeout(250);
        expect(mocks.prefsPuts.length).toBe(1, "rapid changes are debounced");

        const putBody = mocks.prefsPuts[0];
        expect(putBody.prefs).toEqual({
            theme: "light",
            accent: "violet",
            format: "gltf",
            subdivision: "3",
            rigVersion: "standard",
            bendAllByDefault: true,
            autoRigDefault: false,
            exportName: "synced_name"
        });
        expect("customApiUrl" in putBody.prefs).toBe(false);
        expect("apiBaseUrl" in putBody.prefs).toBe(false);
        expect("aae_api_base_url" in putBody.prefs).toBe(false);
        expect(await page.evaluate(() => localStorage.getItem("aae_api_base_url"))).toBe("https://custom.example.test");

        // Signed-out guests keep working from localStorage with no sync calls.
        await page.locator("#sidebarSignOutBtn").click();
        await expect(page.locator("#sidebarAccountGuest")).toBeVisible();
        const putsBeforeGuest = mocks.prefsPuts.length;
        await page.locator("#settingsTheme").selectOption("dark");
        await page.waitForTimeout(700);
        expect(mocks.prefsPuts.length).toBe(putsBeforeGuest, "guest changes do not sync");
        expect(await page.evaluate(() => JSON.parse(localStorage.getItem("aae_prefs") || "{}").theme)).toBe("dark");

        await page.waitForTimeout(200);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 45000);

    test("public /u/demo hides Security/Preferences while signed-in owner sees them", async ({ page }) => {
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                bio: "Public bio",
                role: "user"
            }]
        });

        await page.goto(`${BASE}/u/demo`, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#accountPanel")).toContainText("Public Profile");
        await expect(page.locator("#accountPanel")).not.toContainText("Security");
        await expect(page.locator("#accountPanel")).not.toContainText("Preferences");
        await expect(page.locator("#accountPanel")).not.toContainText("Edit profile");
        await expect(page.locator("#accountPanel")).not.toContainText("Active sessions");

        await signInWithModal(page, "demo@example.com", "demo-password");
        await expect(page.locator("#accountPanel")).toContainText("This is your account");
        await expect(page.locator('[data-account-tab="security"]')).toBeVisible();
        await expect(page.locator('[data-account-tab="preferences"]')).toBeVisible();
        await expect(page.locator("#accountEditProfile")).toBeVisible();
        await expect(page.locator("#accountEditProfile")).not.toHaveAttribute("open", "");
        await expect(page.locator("#accountProfileForm")).toBeHidden();
        await page.locator("#accountEditProfile > summary").click();
        await expect(page.locator("#accountProfileForm")).toBeVisible();
        await expect(page.locator("#accountSignOutBtn")).toBeVisible();

        await page.waitForTimeout(300);
        expect(consoleErrors).toEqual([]);
    }, 45000);
});

// ---- User Lookup coverage ----

function lookupProfileFixture(overrides = {}) {
    return {
        id: 333,
        name: "model",
        displayName: "Model",
        description: "Hello\nworld",
        created: "2020-01-15T00:00:00.000Z",
        isBanned: false,
        hasVerifiedBadge: false,
        headshotUrl: "https://tr.rbxcdn.com/180x180/headshot.png",
        avatarType: "R15",
        counts: { friends: 12, followers: 34, following: 56 },
        equipped: [],
        groups: [],
        partialFailures: [],
        ...overrides
    };
}

function lookupGroupsFixture() {
    return [
        { id: 1, name: "Alpha Builders", memberCount: 1200, isVerifiedBadge: true, role: { name: "Owner", rank: 255 } },
        { id: 2, name: "Alpha Testers", memberCount: 42, isVerifiedBadge: false, role: { name: "Member", rank: 1 } },
        { id: 3, name: "Beta Squad", memberCount: 77, isVerifiedBadge: false, role: { name: "Moderator", rank: 100 } },
        { id: 4, name: "Gamma Guild", memberCount: 8, isVerifiedBadge: false, role: { name: "Member", rank: 1 } },
        { id: 5, name: "Delta Devs", memberCount: 500, isVerifiedBadge: true, role: { name: "Contributor", rank: 50 } },
        { id: 6, name: "Epsilon Elite", memberCount: 3, isVerifiedBadge: false, role: { name: "Member", rank: 1 } },
        { id: 7, name: "Zeta Zone", memberCount: 9000, isVerifiedBadge: false, role: { name: "Officer", rank: 200 } }
    ];
}

function lookupEquippedFixture() {
    return [
        {
            id: 301811432,
            name: '<img src=x onerror="window.__lookupXss=5"> Pants <b>bold</b>',
            assetType: { id: 12, name: "Pants" },
            thumbnailUrl: "https://tr.rbxcdn.com/150x150/pants.png"
        },
        {
            id: 607702162,
            name: "Fox Hair Tuff",
            assetType: { id: 8, name: "HairAccessory" },
            thumbnailUrl: null
        },
        {
            id: 607785314,
            name: "Classic Shirt",
            assetType: { id: 11, name: "Shirt" },
            thumbnailUrl: "https://tr.rbxcdn.com/150x150/shirt.png"
        },
        {
            id: 607785315,
            name: "Broken Thumb",
            assetType: { id: 8, name: "Hat" },
            thumbnailUrl: "https://tr.rbxcdn.com/150x150/broken.png"
        },
        {
            id: "bad",
            name: "Invalid ID Item",
            assetType: "NeckAccessory",
            thumbnailUrl: null
        },
        {
            id: 100000001,
            name: "Item 5",
            assetType: { id: 43, name: "NeckAccessory" },
            thumbnailUrl: "https://tr.rbxcdn.com/150x150/5.png"
        },
        {
            id: 100000002,
            name: "Item 6",
            assetType: { id: 44, name: "ShoulderAccessory" },
            thumbnailUrl: "https://tr.rbxcdn.com/150x150/6.png"
        },
        {
            id: 100000003,
            name: "Item 7",
            assetType: { id: 45, name: "FaceAccessory" },
            thumbnailUrl: "https://tr.rbxcdn.com/150x150/7.png"
        },
        {
            id: 100000004,
            name: "Item 8",
            assetType: { id: 46, name: "FrontAccessory" },
            thumbnailUrl: "https://tr.rbxcdn.com/150x150/8.png"
        },
        {
            id: 100000005,
            name: "Item 9",
            assetType: { id: 47, name: "WaistAccessory" },
            thumbnailUrl: "https://tr.rbxcdn.com/150x150/9.png"
        }
    ];
}

async function installLookupApi(page, {
    profileById = {},
    profiles = mockProfiles(),
    onProfile = null
} = {}) {
    await installMockApi(page, { profiles });
    const profileRequests = [];

    await page.route("**/api/roblox/profile/**", async (route) => {
        const id = decodeURIComponent(
            route.request().url().split("/profile/")[1].split(/[?#]/)[0]
        );
        profileRequests.push(id);
        if (onProfile) {
            const handled = await onProfile(route, id);
            if (handled) {
                return;
            }
        }
        const profile = profileById[id];
        if (!profile) {
            await route.fulfill({
                status: 404,
                contentType: "application/json",
                body: JSON.stringify({ success: false, message: "Roblox account not found." })
            });
            return;
        }
        await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ success: true, profile })
        });
    });

    await page.route(/^https:\/\/[^/]+\.rbxcdn\.com\//, async (route) => {
        await route.fulfill({ status: 200, contentType: "image/png", body: MOCK_PNG });
    });

    return { profileRequests };
}

function trackCspViolations(page) {
    return page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (event) => {
            window.__cspViolations.push({
                directive: event.violatedDirective,
                blockedURI: event.blockedURI
            });
        });
    });
}

async function openLookupView(page, { mobile = false } = {}) {
    if (mobile) {
        const openBtn = page.locator("#sidebarOpenBtn");
        if (await openBtn.isVisible()) {
            await openBtn.click();
            await page.waitForTimeout(250);
        }
    }
    await page.locator('button.nav-item[data-view="lookup"]').click();
    await expect(page.locator("#view-lookup")).toBeVisible();
}

test.describe("user lookup", () => {
    test.describe("desktop 1280x800", () => {
        test.use({ viewport: { width: 1280, height: 800 } });

        test("nav has no WIP badge and profile renders safely with filterable groups", async ({ page }) => {
            await trackCspViolations(page);
            const consoleErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    consoleErrors.push(msg.text());
                }
            });

            const hostileDisplay = 'Model <script>window.__lookupXss=1</script>';
            const hostileBio = 'Line one\n<img src=x onerror="window.__lookupXss=2">\n<b>bold?</b>';
            const hostileGroupName = '<script>window.__lookupXss=3</script>Alpha "Friends"';
            const groups = lookupGroupsFixture();
            groups[0] = { ...groups[0], name: hostileGroupName };
            const profile = lookupProfileFixture({
                displayName: hostileDisplay,
                description: hostileBio,
                hasVerifiedBadge: true,
                isBanned: true,
                counts: { friends: 1234, followers: 34, following: 56 },
                groups
            });

            await installLookupApi(page, {
                profileById: { 333: profile },
                profiles: {
                    model: {
                        id: "333",
                        username: "model",
                        displayName: "Model",
                        rigType: "R15",
                        compatibility: { status: "compatible", matched: 15, expected: 15, missing: [], hasLayeredClothing: false }
                    }
                }
            });

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);

            const lookupNav = page.locator('button.nav-item[data-view="lookup"]');
            await expect(lookupNav.locator(".nav-badge")).toHaveCount(0);
            await expect(page.locator('button.nav-item[data-view="community"] .nav-badge')).toHaveCount(0);

            await openLookupView(page);
            await expect(page.locator(".lookup-empty")).toContainText("Search a Roblox username or user ID");

            const searchBox = await page.evaluate(() => {
                const input = document.querySelector("#lookupInput");
                const button = document.querySelector("#lookupButton");
                const inputRect = input.getBoundingClientRect();
                const buttonRect = button.getBoundingClientRect();
                const inputStyle = getComputedStyle(input);
                const buttonStyle = getComputedStyle(button);
                return {
                    inputHeight: inputStyle.height,
                    buttonHeight: buttonStyle.height,
                    sameRow: Math.abs(inputRect.top - buttonRect.top) <= 2,
                    gap: Math.round(buttonRect.left - inputRect.right)
                };
            });
            expect(searchBox.inputHeight).toBe("40px");
            expect(searchBox.buttonHeight).toBe("40px");
            expect(searchBox.sameRow).toBe(true);
            expect(searchBox.gap).toBe(8);

            await page.locator("#lookupInput").fill("model");
            await page.locator("#lookupButton").click();
            await expect(page.locator("#lookupProfile")).toBeVisible();
            await expect(page.locator(".lookup-display-name")).toHaveText(hostileDisplay);
            await expect(page.locator(".lookup-username")).toHaveText("@model");
            await expect(page.locator(".lookup-badge-verified")).toHaveText("Verified");
            await expect(page.locator(".lookup-badge-banned")).toHaveText("Banned");
            await expect(page.locator(".lookup-avatar-frame img")).toHaveAttribute(
                "src",
                "https://tr.rbxcdn.com/180x180/headshot.png"
            );
            await expect.poll(() => page.evaluate(() => {
                const img = document.querySelector(".lookup-avatar-frame img");
                return Boolean(img && img.complete && img.naturalWidth > 0);
            })).toBe(true);

            const stats = await page.evaluate(() => {
                const out = {};
                for (const tile of document.querySelectorAll(".lookup-stat")) {
                    const label = tile.querySelector(".lookup-stat-label")?.textContent;
                    out[label] = {
                        value: tile.querySelector(".lookup-stat-value")?.textContent,
                        sub: tile.querySelector(".lookup-stat-sub")?.textContent || ""
                    };
                }
                return out;
            });
            expect(stats.Friends.value).toBe("1,234");
            expect(stats.Followers.value).toBe("34");
            expect(stats.Following.value).toBe("56");
            expect(stats.Joined.value).toMatch(/2020/);
            expect(stats.Joined.sub).toMatch(/^\d+y( \d+m)?$|^\d+m$|^\d+d$/);

            const bio = page.locator(".lookup-bio-text");
            expect(await bio.textContent()).toBe(hostileBio);
            expect(await bio.innerHTML()).toContain("&lt;img");
            expect(await page.locator(".lookup-bio-text img, .lookup-bio-text script, .lookup-bio-text b").count()).toBe(0);
            expect(await page.evaluate(() => window.__lookupXss)).toBeUndefined();
            expect(await page.locator(".lookup-group-row script").count()).toBe(0);

            const groupLinks = page.locator(".lookup-group-row .lookup-group-name");
            await expect(page.locator(".lookup-groups-details summary")).toContainText("Groups (7)");
            await expect(page.locator("#lookupGroupsFilter")).toBeVisible();
            await expect(groupLinks).toHaveCount(7);
            await expect(groupLinks.first()).toHaveText(hostileGroupName);
            expect(await groupLinks.first().getAttribute("href")).toBe("https://www.roblox.com/groups/1");
            expect(await groupLinks.first().getAttribute("target")).toBe("_blank");
            expect(await groupLinks.first().getAttribute("rel")).toBe("noopener noreferrer");
            await expect(page.locator(".lookup-group-row").first()).toContainText("Owner");
            await expect(page.locator(".lookup-group-row").first()).toContainText("Rank 255");
            await expect(page.locator(".lookup-group-row").first()).toContainText("1,200 members");

            await page.locator("#lookupGroupsFilter").fill("alpha");
            await expect(groupLinks).toHaveCount(2);
            await page.locator("#lookupGroupsFilter").fill("moderator");
            await expect(groupLinks).toHaveCount(1);
            await expect(groupLinks.first()).toHaveText("Beta Squad");
            await page.locator("#lookupGroupsFilter").fill("nothing-matches");
            await expect(page.locator(".lookup-groups-list .lookup-groups-empty")).toHaveText("No groups match your filter.");
            await page.locator("#lookupGroupsFilter").fill("");
            await expect(groupLinks).toHaveCount(7);

            const robloxLink = page.locator(".lookup-roblox-link");
            await expect(robloxLink).toHaveAttribute("href", "https://www.roblox.com/users/333/profile");
            await expect(robloxLink).toHaveAttribute("target", "_blank");
            await expect(robloxLink).toHaveAttribute("rel", "noopener noreferrer");

            const copyButton = page.locator(".lookup-copy-btn");
            await copyButton.click();
            await expect(copyButton).toHaveText("Copied");
            await expect(copyButton).toHaveText("User ID: 333", { timeout: 4000 });

            expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
            expect(consoleErrors).toEqual([]);
        }, 60000);

        test("numeric lookup handles partial failures with dashes and fallback monogram", async ({ page }) => {
            const userRequests = [];
            page.on("request", (req) => {
                if (req.method() === "POST" && req.url().includes("/api/roblox/user")) {
                    userRequests.push(req.url());
                }
            });
            const profile = lookupProfileFixture({
                id: 156,
                name: "builderman",
                displayName: "Builderman",
                headshotUrl: null,
                counts: { friends: 0, followers: null, following: null },
                groups: null,
                partialFailures: ["followers", "following", "headshot", "groups"]
            });
            const { profileRequests } = await installLookupApi(page, {
                profileById: { 156: profile }
            });

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await openLookupView(page);
            await page.locator("#lookupInput").fill("156");
            await page.locator("#lookupButton").click();
            await expect(page.locator("#lookupProfile")).toBeVisible();

            expect(userRequests).toEqual([]);
            expect(profileRequests).toEqual(["156"]);
            await expect(page.locator(".lookup-display-name")).toHaveText("Builderman");
            await expect(page.locator(".lookup-avatar-frame img")).toHaveCount(0);
            await expect(page.locator(".lookup-avatar-fallback")).toHaveText("B");

            const stats = await page.evaluate(() => {
                const out = {};
                for (const tile of document.querySelectorAll(".lookup-stat")) {
                    out[tile.querySelector(".lookup-stat-label")?.textContent] =
                        tile.querySelector(".lookup-stat-value")?.textContent;
                }
                return out;
            });
            expect(stats.Friends).toBe("0");
            expect(stats.Followers).toBe("—");
            expect(stats.Following).toBe("—");

            await expect(page.locator(".lookup-groups-details summary")).toContainText("Groups (—)");
            await expect(page.locator(".lookup-groups-empty")).toHaveText("Groups unavailable right now.");
            await expect(page.locator("#lookupGroupsFilter")).toHaveCount(0);
        }, 60000);

        test("loading skeleton and localized error states (empty, 404, 429, offline, upstream)", async ({ page }) => {
            let releaseProfile;
            const profileGate = new Promise((resolve) => { releaseProfile = resolve; });
            let markProfileStarted;
            const profileStarted = new Promise((resolve) => { markProfileStarted = resolve; });

            await installLookupApi(page, {
                profileById: { 333: lookupProfileFixture() },
                onProfile: async (route, id) => {
                    if (id === "333") {
                        markProfileStarted();
                        await profileGate;
                        await route.fulfill({
                            status: 200,
                            contentType: "application/json",
                            body: JSON.stringify({ success: true, profile: lookupProfileFixture() })
                        });
                        return true;
                    }
                    if (id === "404") {
                        await route.fulfill({
                            status: 404,
                            contentType: "application/json",
                            body: JSON.stringify({ success: false, message: "Roblox account not found." })
                        });
                        return true;
                    }
                    if (id === "429") {
                        await route.fulfill({
                            status: 429,
                            contentType: "application/json",
                            body: JSON.stringify({ success: false, code: "rate_limited", message: "Too many requests" })
                        });
                        return true;
                    }
                    if (id === "500") {
                        await route.fulfill({
                            status: 500,
                            contentType: "application/json",
                            body: JSON.stringify({ success: false, message: "Internal error" })
                        });
                        return true;
                    }
                    if (id === "999") {
                        await route.abort();
                        return true;
                    }
                    return false;
                }
            });

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await openLookupView(page);

            // Empty query.
            await page.locator("#lookupButton").click();
            await expect(page.locator(".lookup-error")).toHaveText("Please enter a Roblox username or user ID first.");

            // Loading skeleton while the profile request is held open.
            await page.locator("#lookupInput").fill("333");
            await page.locator("#lookupButton").click();
            await profileStarted;
            await expect(page.locator(".lookup-skeleton")).toBeVisible();
            await expect(page.locator(".lookup-loading-text")).toHaveText("Loading profile...");
            releaseProfile();
            await expect(page.locator("#lookupProfile")).toBeVisible();
            await expect(page.locator(".lookup-display-name")).toHaveText("Model");

            // 404 clears the profile and shows not found.
            await page.locator("#lookupInput").fill("404");
            await page.locator("#lookupButton").click();
            await expect(page.locator(".lookup-error")).toHaveText("Roblox account not found.");
            await expect(page.locator("#lookupProfile")).toBeHidden();

            // 429 rate limit.
            await page.locator("#lookupInput").fill("429");
            await page.locator("#lookupButton").click();
            await expect(page.locator(".lookup-error")).toHaveText("Too many requests. Wait a moment and try again.");

            // Offline / network abort.
            await page.locator("#lookupInput").fill("999");
            await page.locator("#lookupButton").click();
            await expect(page.locator(".lookup-error")).toHaveText("API is offline. Please try again shortly.");

            // Generic upstream failure.
            await page.locator("#lookupInput").fill("500");
            await page.locator("#lookupButton").click();
            await expect(page.locator(".lookup-error")).toHaveText("Failed to load Roblox profile.");
        }, 60000);

        test("Open in Avatar Exporter switches views and triggers the avatar lookup", async ({ page }) => {
            const requests = [];
            page.on("request", (req) => {
                if (req.url().includes("/api/roblox/")) {
                    requests.push(`${req.method()} ${req.url()}`);
                }
            });

            await installLookupApi(page, {
                profileById: { 333: lookupProfileFixture({ name: "model", displayName: "Model" }) }
            });

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await openLookupView(page);
            await page.locator("#lookupInput").fill("333");
            await page.locator("#lookupButton").click();
            await expect(page.locator("#lookupProfile")).toBeVisible();

            await page.locator(".lookup-open-exporter").click();
            await expect(page.locator("#view-exporter")).toBeVisible();
            await expect(page.locator("#view-lookup")).toBeHidden();
            await expect(page.locator("#searchInput")).toHaveValue("model");
            await expect(page.locator("#status")).toContainText("3D model loaded successfully!", { timeout: 15000 });
            expect(requests.some((entry) => entry.includes("POST") && entry.includes("/api/roblox/user"))).toBe(true);
            expect(requests.some((entry) => entry.includes("/api/roblox/download/333"))).toBe(true);
        }, 60000);

        test("themes and accents render without overflow or CSP violations", async ({ page }) => {
            await trackCspViolations(page);
            const consoleErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    consoleErrors.push(msg.text());
                }
            });

            await installLookupApi(page, {
                profileById: {
                    333: lookupProfileFixture({
                        displayName: "Model",
                        description: "A bio that is long enough to wrap across lines when the viewport is narrow. ".repeat(3),
                        avatarType: "R15",
                        equipped: lookupEquippedFixture(),
                        groups: lookupGroupsFixture()
                    })
                }
            });

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await openLookupView(page);
            await page.locator("#lookupInput").fill("333");
            await page.locator("#lookupButton").click();
            await expect(page.locator("#lookupProfile")).toBeVisible();

            const accentButton = await page.evaluate(() => {
                const button = document.querySelector(".lookup-open-exporter");
                const rootStyle = getComputedStyle(document.documentElement);
                const style = getComputedStyle(button);
                return {
                    accent: rootStyle.getPropertyValue("--accent").trim(),
                    background: style.backgroundColor,
                    color: style.color,
                    border: style.borderTopColor,
                    height: style.height
                };
            });
            const accentRgb = hexToRgbString(accentButton.accent);
            expect(accentButton.background).toBe(accentRgb);
            expect(accentButton.border).toBe(accentRgb);
            expect(accentButton.height).toBe("36px");

            const expectedBodyBg = {
                dark: "rgb(9, 9, 11)",
                light: "rgb(244, 244, 245)",
                blue: "rgb(11, 18, 32)"
            };
            for (const theme of ["dark", "light", "blue"]) {
                await page.evaluate((value) => {
                    const select = document.querySelector("#settingsTheme");
                    select.value = value;
                    select.dispatchEvent(new Event("change", { bubbles: true }));
                }, theme);
                await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
                await expect(page.locator("body")).toHaveCSS("background-color", expectedBodyBg[theme]);
                const metrics = await page.evaluate(() => ({
                    scrollWidth: document.documentElement.scrollWidth,
                    innerWidth: window.innerWidth,
                    profileVisible: Boolean(document.querySelector("#lookupProfile") && !document.querySelector("#lookupProfile").hidden),
                    cardBg: getComputedStyle(document.querySelector(".lookup-card")).backgroundColor,
                    equippedVisible: Boolean(document.querySelector(".lookup-equipped-grid")),
                    tileBg: getComputedStyle(document.querySelector(".lookup-item-tile")).backgroundColor
                }));
                expect(metrics.profileVisible).toBe(true);
                expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
                expect(metrics.cardBg).not.toBe("rgba(0, 0, 0, 0)");
                expect(metrics.equippedVisible).toBe(true);
                expect(metrics.tileBg).not.toBe("rgba(0, 0, 0, 0)");
            }

            // Accent preset applies to the primary lookup action.
            await page.evaluate(() => {
                document.querySelector('.accent-swatch[data-accent-choice="cyan"]').click();
            });
            const cyanState = await page.evaluate(() => {
                const rootStyle = getComputedStyle(document.documentElement);
                return {
                    accent: rootStyle.getPropertyValue("--accent").trim(),
                    background: getComputedStyle(document.querySelector(".lookup-open-exporter")).backgroundColor
                };
            });
            expect(cyanState.background).toBe(hexToRgbString(cyanState.accent));

            expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
            expect(consoleErrors).toEqual([]);
        }, 60000);

        test("equipped items render safely with catalog links, thumbnails/fallback, filter, and avatar type", async ({ page }) => {
            await trackCspViolations(page);
            const consoleErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    consoleErrors.push(msg.text());
                }
            });

            await installLookupApi(page, {
                profileById: {
                    333: lookupProfileFixture({
                        avatarType: "R15",
                        equipped: lookupEquippedFixture()
                    })
                }
            });
            await page.route("**/broken.png", async (route) => {
                await route.abort();
            });

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await openLookupView(page);
            await page.locator("#lookupInput").fill("333");
            await page.locator("#lookupButton").click();
            await expect(page.locator("#lookupProfile")).toBeVisible();

            const equippedCard = page.locator(".lookup-equipped-card");
            await expect(equippedCard.locator(".lookup-card-title")).toHaveText("Equipped Items (10)");
            await expect(equippedCard.locator(".lookup-avatar-type-pill")).toHaveText("R15");
            await expect(equippedCard.locator(".lookup-item-tile")).toHaveCount(10);

            // Roblox-sourced item names stay literal text.
            const firstTile = equippedCard.locator(".lookup-item-tile").first();
            const hostileName = '<img src=x onerror="window.__lookupXss=5"> Pants <b>bold</b>';
            const firstName = firstTile.locator(".lookup-item-name");
            await expect(firstName).toHaveText(hostileName);
            expect(await firstName.innerHTML()).toContain("&lt;img");
            expect(await firstName.locator("img, script, b").count()).toBe(0);
            expect(await page.evaluate(() => window.__lookupXss)).toBeUndefined();

            // Valid numeric IDs become catalog links; invalid IDs do not.
            const links = equippedCard.locator("a.lookup-item-tile");
            await expect(links).toHaveCount(9);
            const hrefs = await links.evaluateAll((nodes) => nodes.map((node) => ({
                href: node.getAttribute("href"),
                target: node.getAttribute("target"),
                rel: node.getAttribute("rel")
            })));
            for (const link of hrefs) {
                expect(link.href).toMatch(/^https:\/\/www\.roblox\.com\/catalog\/[1-9]\d*$/);
                expect(link.target).toBe("_blank");
                expect(link.rel).toBe("noopener noreferrer");
            }
            await expect(links.first()).toHaveAttribute("href", "https://www.roblox.com/catalog/301811432");

            const invalidTile = equippedCard.locator(".lookup-item-tile", { hasText: "Invalid ID Item" });
            await expect(invalidTile).toHaveCount(1);
            const invalidTag = await invalidTile.evaluate((node) => ({
                tag: node.tagName,
                href: node.getAttribute("href"),
                assetId: node.getAttribute("data-asset-id")
            }));
            expect(invalidTag.tag).toBe("DIV");
            expect(invalidTag.href).toBeNull();
            expect(invalidTag.assetId).toBeNull();

            // Friendly asset-type pills.
            await expect(firstTile.locator(".lookup-item-type")).toHaveText("Pants");
            await expect(equippedCard.locator(".lookup-item-tile", { hasText: "Fox Hair Tuff" }).locator(".lookup-item-type")).toHaveText("Hair Accessory");
            await expect(equippedCard.locator(".lookup-item-tile", { hasText: "Classic Shirt" }).locator(".lookup-item-type")).toHaveText("Shirt");
            await expect(invalidTile.locator(".lookup-item-type")).toHaveText("Neck Accessory");

            // Thumbnail lazy loading, null fallback, and image-error fallback.
            const firstImg = firstTile.locator("img");
            await expect(firstImg).toHaveAttribute("loading", "lazy");
            await expect(firstImg).toHaveAttribute("src", "https://tr.rbxcdn.com/150x150/pants.png");
            await expect.poll(() => firstImg.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);

            const nullThumbTile = equippedCard.locator(".lookup-item-tile", { hasText: "Fox Hair Tuff" });
            await expect(nullThumbTile.locator("img")).toHaveCount(0);
            await expect(nullThumbTile.locator(".lookup-item-fallback")).toBeVisible();

            const brokenThumbTile = equippedCard.locator(".lookup-item-tile", { hasText: "Broken Thumb" });
            await expect(brokenThumbTile.locator(".lookup-item-fallback")).toBeVisible({ timeout: 5000 });
            await expect(brokenThumbTile.locator("img")).toHaveCount(0);

            const gridColumns = await page.evaluate(() => {
                const grid = document.querySelector(".lookup-equipped-grid");
                return getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length;
            });
            expect(gridColumns).toBeGreaterThanOrEqual(2);

            // Compact filter appears for >8 items and matches name/category.
            const filter = page.locator("#lookupEquippedFilter");
            await expect(filter).toBeVisible();
            await filter.fill("hair");
            await expect(equippedCard.locator(".lookup-item-tile")).toHaveCount(1);
            await expect(equippedCard.locator(".lookup-item-tile")).toContainText("Fox Hair Tuff");
            await filter.fill("shirt");
            await expect(equippedCard.locator(".lookup-item-tile")).toHaveCount(1);
            await expect(equippedCard.locator(".lookup-item-tile")).toContainText("Classic Shirt");
            await filter.fill("accessory");
            expect(await equippedCard.locator(".lookup-item-tile").count()).toBeGreaterThan(1);
            await filter.fill("nothing-matches");
            await expect(equippedCard.locator(".lookup-equipped-no-matches")).toHaveText("No equipped items match your filter.");
            await filter.fill("");
            await expect(equippedCard.locator(".lookup-item-tile")).toHaveCount(10);

            expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
            expect(consoleErrors).toEqual([]);
        }, 60000);

        test("equipped unavailable and empty states render clearly", async ({ page }) => {
            await installLookupApi(page, {
                profileById: {
                    401: lookupProfileFixture({ id: 401, avatarType: null, equipped: null }),
                    402: lookupProfileFixture({ id: 402, avatarType: "R6", equipped: [] })
                }
            });

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await openLookupView(page);

            await page.locator("#lookupInput").fill("401");
            await page.locator("#lookupButton").click();
            await expect(page.locator("#lookupProfile")).toBeVisible();
            const card = page.locator(".lookup-equipped-card");
            await expect(card.locator(".lookup-card-title")).toHaveText("Equipped Items (—)");
            await expect(card.locator(".lookup-equipped-empty")).toHaveText("Could not load equipped items.");
            await expect(card.locator(".lookup-equipped-grid")).toHaveCount(0);
            await expect(card.locator("#lookupEquippedFilter")).toHaveCount(0);
            await expect(card.locator(".lookup-avatar-type-pill")).toHaveCount(0);

            await page.locator("#lookupInput").fill("402");
            await page.locator("#lookupButton").click();
            await expect(page.locator("#lookupProfile")).toBeVisible();
            await expect(card.locator(".lookup-card-title")).toHaveText("Equipped Items (0)");
            await expect(card.locator(".lookup-avatar-type-pill")).toHaveText("R6");
            await expect(card.locator(".lookup-equipped-empty")).toHaveText("No equipped items.");
            await expect(card.locator(".lookup-equipped-grid")).toHaveCount(0);
            await expect(card.locator("#lookupEquippedFilter")).toHaveCount(0);
        }, 60000);
    });

    test.describe("mobile 390x844", () => {
        test.use({ viewport: { width: 390, height: 844 } });

        test("lookup nav has no WIP badge and profile fits cleanly across themes", async ({ page }) => {
            await trackCspViolations(page);
            const consoleErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    consoleErrors.push(msg.text());
                }
            });

            await installLookupApi(page, {
                profileById: {
                    333: lookupProfileFixture({
                        displayName: "Mobile <script>window.__lookupXss=4</script> Model",
                        description: "Long bio text ".repeat(20),
                        hasVerifiedBadge: true,
                        isBanned: false,
                        avatarType: "R15",
                        equipped: lookupEquippedFixture(),
                        groups: lookupGroupsFixture()
                    })
                }
            });

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await openLookupView(page, { mobile: true });

            const lookupNav = page.locator('button.nav-item[data-view="lookup"]');
            await expect(lookupNav.locator(".nav-badge")).toHaveCount(0);

            const searchBox = await page.evaluate(() => {
                const input = document.querySelector("#lookupInput");
                const button = document.querySelector("#lookupButton");
                const inputRect = input.getBoundingClientRect();
                const buttonRect = button.getBoundingClientRect();
                return {
                    inputHeight: getComputedStyle(input).height,
                    buttonHeight: getComputedStyle(button).height,
                    stacked: buttonRect.top >= inputRect.bottom - 1,
                    inputWidth: inputRect.width,
                    buttonWidth: buttonRect.width,
                    innerWidth: window.innerWidth
                };
            });
            expect(searchBox.inputHeight).toBe("40px");
            expect(searchBox.buttonHeight).toBe("40px");
            expect(searchBox.stacked).toBe(true);
            expect(searchBox.inputWidth).toBeLessThanOrEqual(searchBox.innerWidth);
            expect(searchBox.buttonWidth).toBeLessThanOrEqual(searchBox.innerWidth);

            await page.locator("#lookupInput").fill("333");
            await page.locator("#lookupButton").click();
            await expect(page.locator("#lookupProfile")).toBeVisible();
            await expect(page.locator(".lookup-display-name")).toContainText("Mobile");
            expect(await page.evaluate(() => window.__lookupXss)).toBeUndefined();
            await expect(page.locator("#lookupGroupsFilter")).toBeVisible();
            await expect(page.locator(".lookup-group-row")).toHaveCount(7);

            for (const theme of ["dark", "light", "blue"]) {
                await page.evaluate((value) => {
                    const select = document.querySelector("#settingsTheme");
                    select.value = value;
                    select.dispatchEvent(new Event("change", { bubbles: true }));
                }, theme);
                await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
                const metrics = await page.evaluate(() => {
                    const profile = document.querySelector("#lookupProfile");
                    const profileRect = profile.getBoundingClientRect();
                    return {
                        scrollWidth: document.documentElement.scrollWidth,
                        bodyScrollWidth: document.body.scrollWidth,
                        innerWidth: window.innerWidth,
                        profileRight: profileRect.right,
                        profileLeft: profileRect.left
                    };
                });
                expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
                expect(metrics.bodyScrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
                expect(metrics.profileLeft).toBeGreaterThanOrEqual(0);
                expect(metrics.profileRight).toBeLessThanOrEqual(metrics.innerWidth);
            }

            expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
            expect(consoleErrors).toEqual([]);
        }, 60000);

        test("equipped cards render safely in two compact columns across themes", async ({ page }) => {
            await trackCspViolations(page);
            const consoleErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    consoleErrors.push(msg.text());
                }
            });

            await installLookupApi(page, {
                profileById: {
                    333: lookupProfileFixture({
                        avatarType: "R15",
                        equipped: lookupEquippedFixture()
                    })
                }
            });
            await page.route("**/broken.png", async (route) => {
                await route.abort();
            });

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await openLookupView(page, { mobile: true });
            await page.locator("#lookupInput").fill("333");
            await page.locator("#lookupButton").click();
            await expect(page.locator("#lookupProfile")).toBeVisible();

            const card = page.locator(".lookup-equipped-card");
            await expect(card.locator(".lookup-card-title")).toHaveText("Equipped Items (10)");
            await expect(card.locator(".lookup-avatar-type-pill")).toHaveText("R15");
            await expect(card.locator(".lookup-item-tile")).toHaveCount(10);

            const firstName = card.locator(".lookup-item-tile").first().locator(".lookup-item-name");
            await expect(firstName).toHaveText('<img src=x onerror="window.__lookupXss=5"> Pants <b>bold</b>');
            expect(await firstName.locator("img, script, b").count()).toBe(0);
            expect(await page.evaluate(() => window.__lookupXss)).toBeUndefined();

            const links = card.locator("a.lookup-item-tile");
            await expect(links).toHaveCount(9);
            const hrefs = await links.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")));
            for (const href of hrefs) {
                expect(href).toMatch(/^https:\/\/www\.roblox\.com\/catalog\/[1-9]\d*$/);
            }

            const invalidTile = card.locator(".lookup-item-tile", { hasText: "Invalid ID Item" });
            await expect(invalidTile).toHaveCount(1);
            expect(await invalidTile.evaluate((node) => node.tagName)).toBe("DIV");
            expect(await invalidTile.getAttribute("href")).toBeNull();

            const nullThumbTile = card.locator(".lookup-item-tile", { hasText: "Fox Hair Tuff" });
            await expect(nullThumbTile.locator(".lookup-item-fallback")).toBeVisible();
            const brokenThumbTile = card.locator(".lookup-item-tile", { hasText: "Broken Thumb" });
            await expect(brokenThumbTile.locator(".lookup-item-fallback")).toBeVisible({ timeout: 5000 });

            const filter = page.locator("#lookupEquippedFilter");
            await expect(filter).toBeVisible();
            await filter.fill("shirt");
            await expect(card.locator(".lookup-item-tile")).toHaveCount(1);
            await filter.fill("");

            const gridColumns = await page.evaluate(() => {
                const grid = document.querySelector(".lookup-equipped-grid");
                return getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length;
            });
            expect(gridColumns).toBe(2);

            for (const theme of ["dark", "light", "blue"]) {
                await page.evaluate((value) => {
                    const select = document.querySelector("#settingsTheme");
                    select.value = value;
                    select.dispatchEvent(new Event("change", { bubbles: true }));
                }, theme);
                await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
                const metrics = await page.evaluate(() => {
                    const grid = document.querySelector(".lookup-equipped-grid");
                    const tiles = Array.from(document.querySelectorAll(".lookup-item-tile"));
                    const maxRight = Math.max(...tiles.map((tile) => tile.getBoundingClientRect().right));
                    return {
                        scrollWidth: document.documentElement.scrollWidth,
                        bodyScrollWidth: document.body.scrollWidth,
                        innerWidth: window.innerWidth,
                        gridVisible: Boolean(grid),
                        maxRight
                    };
                });
                expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
                expect(metrics.bodyScrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
                expect(metrics.gridVisible).toBe(true);
                expect(metrics.maxRight).toBeLessThanOrEqual(metrics.innerWidth);
            }

            expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
            expect(consoleErrors).toEqual([]);
        }, 60000);

        test("equipped unavailable and empty states render on mobile", async ({ page }) => {
            await installLookupApi(page, {
                profileById: {
                    401: lookupProfileFixture({ id: 401, avatarType: null, equipped: null }),
                    402: lookupProfileFixture({ id: 402, avatarType: "R6", equipped: [] })
                }
            });

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await openLookupView(page, { mobile: true });

            await page.locator("#lookupInput").fill("401");
            await page.locator("#lookupButton").click();
            await expect(page.locator("#lookupProfile")).toBeVisible();
            const card = page.locator(".lookup-equipped-card");
            await expect(card.locator(".lookup-card-title")).toHaveText("Equipped Items (—)");
            await expect(card.locator(".lookup-equipped-empty")).toHaveText("Could not load equipped items.");

            await page.locator("#lookupInput").fill("402");
            await page.locator("#lookupButton").click();
            await expect(page.locator("#lookupProfile")).toBeVisible();
            await expect(card.locator(".lookup-card-title")).toHaveText("Equipped Items (0)");
            await expect(card.locator(".lookup-avatar-type-pill")).toHaveText("R6");
            await expect(card.locator(".lookup-equipped-empty")).toHaveText("No equipped items.");
        }, 60000);
    });
});


test.describe("user lookup 360px mobile overflow", () => {
    test.use({ viewport: { width: 360, height: 740 } });

    test("profile and equipped grid fit at 360px across all three themes without CSP errors", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        await installLookupApi(page, {
            profileById: {
                333: lookupProfileFixture({
                    displayName: "VeryLongDisplayNameWithoutSpaces".repeat(3),
                    description: "A long bio that should wrap cleanly on a 360px viewport. ".repeat(4),
                    avatarType: "R15",
                    equipped: lookupEquippedFixture(),
                    groups: lookupGroupsFixture()
                })
            }
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await openLookupView(page, { mobile: true });
        await page.locator("#lookupInput").fill("333");
        await page.locator("#lookupButton").click();
        await expect(page.locator("#lookupProfile")).toBeVisible();

        for (const theme of ["dark", "light", "blue"]) {
            await page.evaluate((value) => {
                const select = document.querySelector("#settingsTheme");
                select.value = value;
                select.dispatchEvent(new Event("change", { bubbles: true }));
            }, theme);
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
            const metrics = await page.evaluate(() => {
                const profile = document.querySelector("#lookupProfile");
                const profileRect = profile.getBoundingClientRect();
                const grid = document.querySelector(".lookup-equipped-grid");
                const tiles = Array.from(document.querySelectorAll(".lookup-item-tile"));
                return {
                    scrollWidth: document.documentElement.scrollWidth,
                    bodyScrollWidth: document.body.scrollWidth,
                    innerWidth: window.innerWidth,
                    profileLeft: profileRect.left,
                    profileRight: profileRect.right,
                    gridVisible: Boolean(grid),
                    maxTileRight: tiles.length
                        ? Math.max(...tiles.map((tile) => tile.getBoundingClientRect().right))
                        : 0
                };
            });
            expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
            expect(metrics.bodyScrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
            expect(metrics.profileLeft).toBeGreaterThanOrEqual(0);
            expect(metrics.profileRight).toBeLessThanOrEqual(metrics.innerWidth);
            expect(metrics.gridVisible).toBe(true);
            expect(metrics.maxTileRight).toBeLessThanOrEqual(metrics.innerWidth);
        }

        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);
});

// ---- v1.4.0-beta.3: API Keys and Admin panel ----

test.describe("v1.4.0-beta.3 API keys and Admin", () => {
    async function signInWithModal(page, identifier, password) {
        await page.locator("#openAuthModalBtn").click();
        await expect(page.locator("#authModal")).toBeVisible();
        await page.locator("#authIdentifier").fill(identifier);
        await page.locator("#authPassword").fill(password);
        await page.locator("#authSubmit").click();
        await expect(page.locator("#authModal")).toBeHidden();
        await expect(page.locator("#sidebarAccountUser")).toBeVisible();
    }

    async function openOwnerAccount(page, username) {
        await page.locator("#sidebarAccountLink").click();
        await expect(page).toHaveURL(`${BASE}/u/${username}`);
        await expect(page.locator("#accountPanel")).toContainText("This is your account");
    }

    test("API Keys tab: create with copy-once reveal, list, copy, dismiss, revoke, validation, zero CSP errors", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));
        await page.addInitScript(() => {
            window.__copiedText = null;
            try {
                Object.defineProperty(navigator, "clipboard", {
                    value: {
                        writeText: async (text) => {
                            window.__copiedText = text;
                        }
                    },
                    configurable: true
                });
            } catch {
                // ignore
            }
        });

        installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                bio: "Demo bio",
                role: "user"
            }]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInWithModal(page, "demo", "demo-password");
        await openOwnerAccount(page, "demo");

        const apiKeysTab = page.locator('[data-account-tab="api-keys"]');
        await expect(apiKeysTab).toBeVisible();
        await expect(apiKeysTab.locator(".nav-badge")).toHaveCount(0);
        await apiKeysTab.click();

        await expect(page.locator("#accountApiKeyForm")).toBeVisible();
        await expect(page.locator("#accountApiKeysList")).toContainText("No API keys yet.");

        // Empty name validation.
        await page.locator("#accountApiKeyCreate").click();
        await expect(page.locator("#accountApiKeyError")).toBeVisible();
        await expect(page.locator("#accountApiKeyError")).toContainText("Key name must be 1–64 characters.");

        // Create key with expiry -> copy-once reveal warning + raw key + Copy button.
        await page.locator("#accountApiKeyName").fill("Blender script");
        await page.locator("#accountApiKeyExpiry").selectOption("30");
        await page.locator("#accountApiKeyCreate").click();
        const reveal = page.locator("#accountApiKeyReveal");
        await expect(reveal).toBeVisible();
        await expect(reveal).toContainText("Copy this key now. It will not be shown again");
        const rawKey = await page.locator("#accountApiKeyRaw").textContent();
        expect(rawKey).toMatch(/^aae_live_/);

        await page.locator('[data-account-action="copy-api-key"]').click();
        await expect.poll(() => page.evaluate(() => window.__copiedText)).toBe(rawKey);
        await expect(page.locator("#toasts .toast").last()).toContainText("API key copied.");

        // List shows masked prefix, Active pill, usage, and Revoke button.
        const item = page.locator(".api-key-item").first();
        await expect(item).toContainText("Blender script");
        await expect(item.locator(".api-key-item-prefix")).toContainText("…");
        await expect(item.locator(".api-key-pill")).toHaveText("Active");
        await expect(item).toContainText("Requests: 0");
        await expect(item.locator("[data-api-key-revoke]")).toBeVisible();

        // Dismissing hides the raw key permanently.
        await page.locator('[data-account-action="dismiss-api-key"]').click();
        await expect(page.locator("#accountApiKeyReveal")).toHaveCount(0);
        await expect(page.locator("#accountPanel")).not.toContainText(rawKey);

        // Revoke.
        await item.locator("[data-api-key-revoke]").click();
        await expect(page.locator(".api-key-item .api-key-pill")).toHaveText("Revoked");
        await expect(page.locator(".api-key-item [data-api-key-revoke]")).toHaveCount(0);
        await expect(page.locator("#toasts .toast").last()).toContainText("API key revoked.");

        // Leaving the tab clears any pending reveal state.
        await page.locator('[data-account-tab="overview"]').click();
        await expect(page.locator("#accountApiKeyReveal")).toHaveCount(0);

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 45000);

    test("Admin sidebar visibility, /admin direct navigation unauthorized for non-admin, admin panel flows", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        const mocks = installAuthMocks(page, {
            users: [
                {
                    publicId: "pubdemo000000000",
                    username: "demo",
                    displayName: "Demo User",
                    email: "demo@example.com",
                    password: "demo-password",
                    bio: "Demo bio",
                    role: "user"
                },
                {
                    publicId: "pubtarget0000000",
                    username: "target",
                    displayName: "Target User",
                    email: "target@example.com",
                    password: "target-password",
                    role: "user"
                },
                {
                    publicId: "pubadmin00000000",
                    username: "admin",
                    displayName: "Site Admin",
                    email: "admin@example.com",
                    password: "admin-password",
                    role: "admin"
                }
            ]
        });

        // Seed a key owned by target for the global Admin API Keys view.
        mocks.apiKeysByUser.set("target", [{
            publicId: "keypubseed000001",
            name: "Target key",
            keyPrefix: "aae_live_seed",
            scopes: ["roblox:read"],
            rateLimitMax: 60,
            requestCount: 4,
            lastUsedAt: "2026-01-02T03:04:00.000Z",
            expiresAt: null,
            revokedAt: null,
            createdAt: "2026-01-01T00:00:00.000Z"
        }]);

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);

        // Guest: sidebar Admin nav is hidden and direct /admin is unauthorized.
        await expect(page.locator("#navAdmin")).toBeHidden();
        await page.goto(`${BASE}/admin`, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#view-account")).toBeVisible();
        await expect(page.locator(".admin-denied")).toContainText("Administrator access required");
        await expect(page.locator(".account-admin")).toHaveCount(0);
        await page.locator('[data-account-action="back"]').click();
        await expect(page.locator("#view-exporter")).toBeVisible();

        // Normal user: Admin nav stays hidden; direct /admin shows clean unauthorized state.
        await signInWithModal(page, "demo", "demo-password");
        await expect(page.locator("#navAdmin")).toBeHidden();
        await page.goto(`${BASE}/admin`, { waitUntil: "domcontentloaded" });
        await expect(page.locator(".admin-denied")).toContainText("Administrator access required");
        await page.locator('[data-account-action="back"]').click();
        await expect(page.locator("#view-exporter")).toBeVisible();
        await page.locator("#sidebarSignOutBtn").click();
        await expect(page.locator("#sidebarAccountGuest")).toBeVisible();

        // Admin: sidebar Admin nav visible; clicking opens /admin with full panel.
        await signInWithModal(page, "admin", "admin-password");
        await expect(page.locator("#navAdmin")).toBeVisible();
        await page.locator("#navAdmin").click();
        await expect(page).toHaveURL(`${BASE}/admin`);
        await expect(page.locator(".account-admin")).toBeVisible();
        await expect(page.locator('[data-admin-tab="users"]')).toBeVisible();
        await expect(page.locator('[data-admin-tab="api-keys"]')).toBeVisible();
        await expect(page.locator('[data-admin-tab="audit-logs"]')).toBeVisible();
        await expect(page.locator('[data-admin-tab="health"]')).toBeVisible();
        await expect(page.locator("#navAdmin")).toHaveClass(/is-active/);
        await expect(page.locator("#navAdmin")).toHaveAttribute("aria-current", "page");
        await expect(page.locator('button.nav-item[data-view="exporter"]')).not.toHaveClass(/is-active/);
        await expect(page.locator('button.nav-item[data-view="exporter"]')).not.toHaveAttribute("aria-current", "page");

        // Users tab: search, self actions disabled, role update + suspend + force logout.
        const targetCard = page.locator('.admin-user-card[data-admin-user="pubtarget0000000"]');
        await expect(targetCard).toContainText("Target User");
        await expect(targetCard).toContainText("@target");
        await targetCard.locator('[data-admin-action="toggle-role"]').click();
        await expect(page.locator('.admin-user-card[data-admin-user="pubtarget0000000"] .admin-pill.is-admin')).toBeVisible();
        await expect(page.locator('.admin-user-card[data-admin-user="pubtarget0000000"] [data-admin-action="toggle-role"]')).toContainText("Demote");
        await page.locator('.admin-user-card[data-admin-user="pubtarget0000000"] [data-admin-action="toggle-status"]').click();
        await expect(page.locator('.admin-user-card[data-admin-user="pubtarget0000000"] .admin-pill.is-suspended')).toBeVisible();
        await expect(page.locator('.admin-user-card[data-admin-user="pubtarget0000000"] [data-admin-action="toggle-status"]')).toContainText("Unsuspend");

        await page.locator('.admin-user-card[data-admin-user="pubtarget0000000"] [data-admin-action="revoke-user-sessions"]').click();
        await expect(page.locator("#toasts .toast").last()).toContainText("User sessions revoked.");

        const selfCard = page.locator('.admin-user-card[data-admin-user="pubadmin00000000"]');
        await expect(selfCard.locator('[data-admin-action="toggle-role"]')).toBeDisabled();
        await expect(selfCard.locator('[data-admin-action="toggle-status"]')).toBeDisabled();
        await expect(selfCard).toContainText("You cannot suspend or demote your own account.");

        // Filter users by search.
        await page.locator("#adminUserSearch").fill("target");
        await page.locator("#adminUserFilters button[type=submit]").click();
        await expect(page.locator(".admin-user-card")).toHaveCount(1);
        await expect(page.locator(".admin-user-card")).toContainText("Target User");

        // Admin API Keys tab: global list + revoke.
        await page.locator('[data-admin-tab="api-keys"]').click();
        await expect(page.locator("#adminApiKeySearch")).toBeVisible();
        const keyCard = page.locator('.admin-key-card[data-admin-key="keypubseed000001"]');
        await expect(keyCard).toContainText("Target key");
        await expect(keyCard).toContainText("target");
        await keyCard.locator('[data-admin-action="revoke-admin-key"]').click();
        await expect(page.locator('.admin-key-card[data-admin-key="keypubseed000001"] .api-key-pill')).toHaveText("Revoked");

        // Audit Log tab: table rows with formatted metadata + action filter.
        await page.locator('[data-admin-tab="audit-logs"]').click();
        await expect(page.locator(".admin-table")).toBeVisible();
        await expect(page.locator(".admin-table")).toContainText("admin_user_updated");
        await expect(page.locator(".admin-table")).toContainText("admin_api_key_revoked");
        await expect(page.locator(".admin-table")).toContainText("username=target");
        await page.locator("#adminAuditActionFilter").selectOption("admin_user_updated");
        await expect(page.locator(".admin-table tbody tr")).toHaveCount(2);
        await expect(page.locator(".admin-table tbody")).toContainText("admin_user_updated");
        await expect(page.locator(".admin-table tbody")).not.toContainText("admin_api_key_revoked");

        // System Health tab: stat cards + refresh.
        await page.locator('[data-admin-tab="health"]').click();
        await expect(page.locator(".admin-health-grid")).toContainText("1.4.0-beta.3");
        await expect(page.locator(".admin-health-grid")).toContainText("1h 2m 5s");
        await expect(page.locator(".admin-health-grid")).toContainText("OK (3 ms)");
        await expect(page.locator(".admin-health-grid")).toContainText("150 MB");
        await expect(page.locator(".admin-health-grid")).toContainText("5 Entries / 200");
        await expect(page.locator(".admin-health-queues")).toContainText("Conversion");
        await page.locator('[data-admin-action="refresh-health"]').click();
        await expect(page.locator(".admin-health-grid")).toContainText("1.4.0-beta.3");

        // Direct /admin reload keeps Admin highlighted; leaving clears it.
        await page.reload({ waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await expect(page.locator(".account-admin")).toBeVisible();
        await expect(page.locator("#navAdmin")).toHaveClass(/is-active/);
        await expect(page.locator("#navAdmin")).toHaveAttribute("aria-current", "page");
        await page.locator('button.nav-item[data-view="settings"]').click();
        await expect(page.locator("#view-settings")).toBeVisible();
        await expect(page.locator("#navAdmin")).not.toHaveClass(/is-active/);
        await expect(page.locator("#navAdmin")).not.toHaveAttribute("aria-current", "page");
        await expect(page.locator('button.nav-item[data-view="settings"]')).toHaveClass(/is-active/);
        await expect(page.locator('button.nav-item[data-view="settings"]')).toHaveAttribute("aria-current", "page");

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);

    test.describe("mobile 360px", () => {
        test.use({ viewport: { width: 360, height: 740 } });

        test("API keys and Admin panel fit at 360px across all themes with zero CSP errors", async ({ page }) => {
            await trackCspViolations(page);
            const consoleErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    consoleErrors.push(msg.text());
                }
            });
            page.on("pageerror", (err) => consoleErrors.push(err.message));

            installAuthMocks(page, {
                users: [
                    {
                        publicId: "pubdemo000000000",
                        username: "demo",
                        displayName: "Demo User",
                        email: "demo@example.com",
                        password: "demo-password",
                        role: "user"
                    },
                    {
                        publicId: "pubtarget0000000",
                        username: "target",
                        displayName: "Target User",
                        email: "target@example.com",
                        password: "target-password",
                        role: "user"
                    },
                    {
                        publicId: "pubadmin00000000",
                        username: "admin",
                        displayName: "Site Admin",
                        email: "admin@example.com",
                        password: "admin-password",
                        role: "admin"
                    }
                ]
            });

            const assertNoOverflow = async (label) => {
                const metrics = await page.evaluate(() => ({
                    scrollWidth: document.documentElement.scrollWidth,
                    bodyScrollWidth: document.body.scrollWidth,
                    innerWidth: window.innerWidth
                }));
                expect(metrics.scrollWidth, `${label} document scrollWidth`).toBeLessThanOrEqual(metrics.innerWidth);
                expect(metrics.bodyScrollWidth, `${label} body scrollWidth`).toBeLessThanOrEqual(metrics.innerWidth);
            };

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await page.locator("#sidebarOpenBtn").click();
            await page.waitForTimeout(200);
            await signInWithModal(page, "demo", "demo-password");

            // Owner API Keys tab at 360px with reveal banner.
            await page.locator("#sidebarAccountLink").click();
            await expect(page.locator("#accountPanel")).toContainText("This is your account");
            await page.locator('[data-account-tab="api-keys"]').click();
            await page.locator("#accountApiKeyName").fill("Mobile key");
            await page.locator("#accountApiKeyCreate").click();
            await expect(page.locator("#accountApiKeyReveal")).toBeVisible();
            await assertNoOverflow("owner api-keys reveal");

            await page.locator("#sidebarOpenBtn").click();
            await page.waitForTimeout(200);
            await page.locator("#sidebarSignOutBtn").click();
            await expect(page.locator("#sidebarAccountGuest")).toBeVisible();

            // Admin /admin across all tabs and themes.
            await page.locator("#sidebarOpenBtn").click();
            await page.waitForTimeout(200);
            await signInWithModal(page, "admin", "admin-password");
            await page.goto(`${BASE}/admin`, { waitUntil: "domcontentloaded" });
            await expect(page.locator(".account-admin")).toBeVisible();

            for (const tab of ["users", "api-keys", "audit-logs", "health"]) {
                await page.locator(`[data-admin-tab="${tab}"]`).click();
                for (const theme of ["dark", "light", "blue"]) {
                    await page.evaluate((value) => {
                        document.documentElement.setAttribute("data-theme", value);
                    }, theme);
                    await assertNoOverflow(`admin ${tab} ${theme}`);
                }
            }

            await page.waitForTimeout(300);
            expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
            expect(consoleErrors).toEqual([]);
        }, 60000);
    });
});

// ---- v1.4.0-beta.4: Passkeys and Discord OAuth ----

test.describe("v1.4.0-beta.4 passkeys and Discord OAuth", () => {
    async function signInWithModal(page, identifier, password) {
        await page.locator("#openAuthModalBtn").click();
        await expect(page.locator("#authModal")).toBeVisible();
        await page.locator("#authIdentifier").fill(identifier);
        await page.locator("#authPassword").fill(password);
        await page.locator("#authSubmit").click();
        await expect(page.locator("#authModal")).toBeHidden();
        await expect(page.locator("#sidebarAccountUser")).toBeVisible();
    }

    async function installWebAuthnStub(page) {
        await page.addInitScript(() => {
            const bytes = (...values) => Uint8Array.from(values);
            const bufferOf = (array) => array.buffer.slice(
                array.byteOffset,
                array.byteOffset + array.byteLength
            );
            window.__webauthnCalls = [];
            if (typeof window.PublicKeyCredential === "undefined") {
                window.PublicKeyCredential = function PublicKeyCredential() {};
            }
            Object.defineProperty(navigator, "credentials", {
                configurable: true,
                value: {
                    async create(options) {
                        window.__webauthnCalls.push({ type: "create", options });
                        return {
                            id: "cred-demo",
                            rawId: bufferOf(bytes(1, 2, 3)),
                            type: "public-key",
                            authenticatorAttachment: "platform",
                            getClientExtensionResults: () => ({ credProps: { rk: true } }),
                            response: {
                                clientDataJSON: bufferOf(bytes(4, 5)),
                                attestationObject: bufferOf(bytes(6, 7)),
                                getTransports: () => ["internal"]
                            }
                        };
                    },
                    async get(options) {
                        window.__webauthnCalls.push({ type: "get", options });
                        return {
                            id: "cred-demo",
                            rawId: bufferOf(bytes(1, 2, 3)),
                            type: "public-key",
                            authenticatorAttachment: "platform",
                            getClientExtensionResults: () => ({}),
                            response: {
                                clientDataJSON: bufferOf(bytes(8, 9)),
                                authenticatorData: bufferOf(bytes(10, 11)),
                                signature: bufferOf(bytes(12, 13)),
                                userHandle: bufferOf(bytes(14))
                            }
                        };
                    }
                }
            });
        });
    }

    test("provider-driven auth modal buttons and passkey sign-in flow", async ({ page }) => {
        await trackCspViolations(page);
        await installWebAuthnStub(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        const mocks = installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user",
                passkeys: [{
                    publicId: "pkseed0000000001",
                    label: "Existing key",
                    deviceType: "multiDevice",
                    backedUp: true,
                    transports: ["internal"],
                    lastUsedAt: null,
                    createdAt: "2026-01-01T00:00:00.000Z"
                }]
            }],
            providers: { passkeys: true, discord: true }
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await page.locator("#openAuthModalBtn").click();
        await expect(page.locator("#authModal")).toBeVisible();
        await expect(page.locator("#passkeySignInBtn")).toBeVisible();
        await expect(page.locator("#discordLoginBtn")).toBeVisible();
        await expect(page.locator("#discordLoginBtn")).toHaveAttribute(
            "href",
            /\/api\/auth\/discord\/start\?mode=login$/
        );

        // Identifier entered is forwarded to passkey options, then native get() is called.
        await page.locator("#authIdentifier").fill("demo");
        await page.locator("#passkeySignInBtn").click();
        await expect(page.locator("#authModal")).toBeHidden();
        await expect(page.locator("#sidebarAccountHandle")).toHaveText("@demo");
        await expect(page.locator("#toasts .toast").last()).toContainText("Signed in with passkey.");
        expect(mocks.passkeyOptionsPosts.length).toBe(1);
        expect(mocks.passkeyOptionsPosts[0]).toEqual({ identifier: "demo" });
        expect(mocks.passkeyVerifyPosts.length).toBe(1);
        expect(mocks.passkeyVerifyPosts[0].response.id).toBe("cred-demo");
        expect(mocks.passkeyVerifyPosts[0].response.rawId).toBe("AQID");
        expect(mocks.passkeyVerifyPosts[0].response.response.clientDataJSON).toBe("CAk");
        expect(mocks.passkeyVerifyPosts[0].response.response.signature).toBe("DA0");
        expect(mocks.passkeyVerifyPosts[0].response.response.userHandle).toBe("Dg");
        expect(mocks.passkeyVerifyPosts[0].response.response.authenticatorData).toBe("Cgs");
        const webauthnCall = await page.evaluate(() => {
            const pk = window.__webauthnCalls[0].options.publicKey;
            const decode = (value) => new TextDecoder().decode(new Uint8Array(value));
            return {
                type: window.__webauthnCalls[0].type,
                challengeIsBytes: pk.challenge instanceof ArrayBuffer || ArrayBuffer.isView(pk.challenge),
                challengeText: decode(pk.challenge),
                allowIdText: decode(pk.allowCredentials[0].id),
                rpId: pk.rpId,
                userVerification: pk.userVerification
            };
        });
        expect(webauthnCall.type).toBe("get");
        expect(webauthnCall.challengeIsBytes).toBe(true);
        expect(webauthnCall.challengeText).toBe("authChallenge");
        expect(webauthnCall.allowIdText).toBe("cred-demo");
        expect(webauthnCall.rpId).toBe("rblx.harrycore.web.id");
        expect(webauthnCall.userVerification).toBe("preferred");

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 45000);

    test("modal hides provider buttons when unconfigured or PublicKeyCredential is unavailable", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user"
            }],
            providers: { passkeys: false, discord: false }
        });
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await page.locator("#openAuthModalBtn").click();
        await expect(page.locator("#authProviders")).toBeHidden();
        await expect(page.locator("#passkeySignInBtn")).toBeHidden();
        await expect(page.locator("#discordLoginBtn")).toBeHidden();
        await page.locator("#authModalClose").click();

        // Unsupported browser: passkey button hidden with graceful hint.
        await page.addInitScript(() => {
            Object.defineProperty(window, "PublicKeyCredential", {
                configurable: true,
                value: undefined
            });
            Object.defineProperty(navigator, "credentials", {
                configurable: true,
                value: undefined
            });
        });
        await page.unrouteAll();
        installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user"
            }],
            providers: { passkeys: true, discord: true }
        });
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await page.locator("#openAuthModalBtn").click();
        await expect(page.locator("#authPasskeyHint")).toBeVisible();
        await expect(page.locator("#authPasskeyHint")).toContainText("Passkeys are not supported in this browser.");
        await expect(page.locator("#passkeySignInBtn")).toBeHidden();
        await expect(page.locator("#discordLoginBtn")).toBeVisible();

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 45000);

    test("Security tab: passkeys add, rename, remove and last-login disable", async ({ page }) => {
        await trackCspViolations(page);
        await installWebAuthnStub(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        const mocks = installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user"
            }],
            providers: { passkeys: true, discord: true }
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInWithModal(page, "demo", "demo-password");
        await page.locator("#sidebarAccountLink").click();
        await expect(page.locator("#accountPanel")).toContainText("This is your account");
        await page.locator('[data-account-tab="security"]').click();

        await expect(page.locator(".account-passkeys")).toBeVisible();
        await expect(page.locator(".account-passkeys")).toContainText("No passkeys yet.");
        await expect(page.locator("#accountOauthList")).toContainText("Not linked");

        // Add with optional label.
        await page.locator("#accountPasskeyLabel").fill("My Laptop");
        await page.locator("#accountPasskeyAdd").click();
        await expect(page.locator(".passkey-item")).toHaveCount(1);
        await expect(page.locator(".passkey-item")).toContainText("My Laptop");
        await expect(page.locator(".passkey-item")).toContainText("Synced passkey");
        expect(mocks.passkeyAdds.length).toBe(1);
        expect(mocks.passkeyAdds[0].label).toBe("My Laptop");
        expect(mocks.passkeyAdds[0].passkey.publicKey).toBeUndefined();
        const createShape = await page.evaluate(() => {
            const call = window.__webauthnCalls.find((entry) => entry.type === "create");
            if (!call) return null;
            const pk = call.options.publicKey;
            const decode = (value) => new TextDecoder().decode(new Uint8Array(value));
            return {
                challengeText: decode(pk.challenge),
                userIdText: decode(pk.user.id),
                rpId: pk.rp.id,
                userVerification: pk.authenticatorSelection?.userVerification || null,
                residentKey: pk.authenticatorSelection?.residentKey || null
            };
        });
        expect(createShape).toBeTruthy();
        expect(createShape.challengeText).toBe("regChallenge");
        expect(createShape.userIdText).toBe("user");
        expect(createShape.rpId).toBe("rblx.harrycore.web.id");
        expect(createShape.userVerification).toBe("preferred");
        expect(createShape.residentKey).toBe("preferred");
        const addVerifyPost = mocks.passkeyAdds[0];
        expect(addVerifyPost.label).toBe("My Laptop");
        expect(addVerifyPost.response.id).toBe("cred-demo");
        expect(addVerifyPost.response.rawId).toBe("AQID");
        expect(addVerifyPost.response.response.clientDataJSON).toBe("BAU");
        expect(addVerifyPost.response.response.attestationObject).toBe("Bgc");
        expect(addVerifyPost.response.response.transports).toEqual(["internal"]);

        // Rename inline.
        const renameInput = page.locator(".passkey-item [data-passkey-label-input]");
        await renameInput.fill("Work Laptop");
        await page.locator(".passkey-rename-form button[type=submit]").click();
        await expect(page.locator(".passkey-item")).toContainText("Work Laptop");
        expect(mocks.passkeyRenames.length).toBe(1);
        expect(mocks.passkeyRenames[0].label).toBe("Work Laptop");

        // Remove (user has a password, so removal is allowed).
        await expect(page.locator("[data-passkey-remove]")).toBeEnabled();
        await page.locator("[data-passkey-remove]").click();
        await expect(page.locator(".passkey-item")).toHaveCount(0);
        await expect(page.locator(".account-passkeys")).toContainText("No passkeys yet.");
        expect(mocks.passkeyRemoves.length).toBe(1);

        // Last-login-method user: removal and unlink disabled.
        await page.locator("#sidebarSignOutBtn").click();
        await page.locator("#openAuthModalBtn").click();
        await page.unrouteAll();
        installAuthMocks(page, {
            users: [{
                publicId: "pubpassonly00000",
                username: "passonly",
                displayName: "Pass Only",
                email: "passonly@example.com",
                password: "passonly-password",
                role: "user",
                hasPassword: false,
                passkeys: [{
                    publicId: "pklast0000000001",
                    label: "Only Key",
                    deviceType: "singleDevice",
                    backedUp: false,
                    transports: ["internal"],
                    lastUsedAt: null,
                    createdAt: "2026-01-01T00:00:00.000Z"
                }]
            }],
            providers: { passkeys: true, discord: true }
        });
        await page.goto(`${BASE}/u/passonly`, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#accountPanel")).toContainText("Public Profile");
        await signInWithModal(page, "passonly", "passonly-password");
        await expect(page.locator("#accountPanel")).toContainText("This is your account");
        await page.locator('[data-account-tab="security"]').click();
        await expect(page.locator(".passkey-item")).toContainText("Only Key");
        await expect(page.locator("[data-passkey-remove]")).toBeDisabled();
        await expect(page.locator("[data-passkey-remove]")).toHaveAttribute("title", /last login method/i);

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);

    test("Security tab: Discord link/unlink, unconfigured state, and last-login unlink guard", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        const mocks = installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user",
                oauth: [{
                    provider: "discord",
                    providerUsername: "demo_discord",
                    createdAt: "2026-01-02T00:00:00.000Z"
                }]
            }],
            providers: { passkeys: true, discord: true }
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInWithModal(page, "demo", "demo-password");
        await page.locator("#sidebarAccountLink").click();
        await page.locator('[data-account-tab="security"]').click();

        await expect(page.locator(".account-oauth")).toContainText("Connected Accounts");
        await expect(page.locator(".oauth-provider-row")).toContainText("Linked as demo_discord");
        await expect(page.locator("[data-oauth-unlink]")).toBeEnabled();
        await page.locator("[data-oauth-unlink]").click();
        await expect(page.locator(".oauth-provider-row")).toContainText("Not linked");
        await expect(page.locator(".oauth-link-btn")).toBeVisible();
        await expect(page.locator(".oauth-link-btn")).toHaveAttribute(
            "href",
            /\/api\/auth\/discord\/start\?mode=link$/
        );
        await expect(page.locator("#toasts .toast").last()).toContainText("Discord account unlinked.");
        expect(mocks.oauthUnlinks).toEqual(["discord"]);

        // Unconfigured Discord state is graceful.
        await page.unrouteAll();
        installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user"
            }],
            providers: { passkeys: false, discord: false }
        });
        await page.goto(`${BASE}/u/demo`, { waitUntil: "domcontentloaded" });
        await signInWithModal(page, "demo", "demo-password");
        await expect(page.locator("#accountPanel")).toContainText("This is your account");
        await page.locator('[data-account-tab="security"]').click();
        await expect(page.locator(".account-oauth")).toContainText("Discord is not configured on this server.");
        await expect(page.locator(".oauth-link-btn")).toHaveCount(0);
        await expect(page.locator(".account-passkeys")).toContainText("Passkeys are not configured on this server.");
        await expect(page.locator("#accountPasskeyAdd")).toBeDisabled();

        // Last-login unlink guard: passwordless user with only Discord linked.
        await page.unrouteAll();
        installAuthMocks(page, {
            users: [{
                publicId: "puboauthonly0000",
                username: "oauthonly",
                displayName: "OAuth Only",
                email: "oauthonly@example.com",
                password: "oauthonly-password",
                role: "user",
                hasPassword: false,
                oauth: [{
                    provider: "discord",
                    providerUsername: "only_discord",
                    createdAt: "2026-01-02T00:00:00.000Z"
                }]
            }],
            providers: { passkeys: true, discord: true }
        });
        await page.goto(`${BASE}/u/oauthonly`, { waitUntil: "domcontentloaded" });
        await signInWithModal(page, "oauthonly", "oauthonly-password");
        await expect(page.locator("#accountPanel")).toContainText("This is your account");
        await page.locator('[data-account-tab="security"]').click();
        await expect(page.locator("[data-oauth-unlink]")).toBeDisabled();
        await expect(page.locator("[data-oauth-unlink]")).toHaveAttribute("title", /last login method/i);

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);

    test("OAuth callback query flags show localized toasts and strip the query string", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user"
            }]
        });

        await page.goto(`${BASE}/?oauth_error=discord_email_in_use`, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#toasts .toast").last()).toContainText("That Discord email already belongs to an account");
        await expect(page.locator("#toasts .toast").last()).toContainText("Security → Connected Accounts");
        await expect(page).toHaveURL(`${BASE}/`);

        await page.goto(`${BASE}/?oauth_error=invalid_state`, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#toasts .toast").last()).toContainText("Sign-in link expired or was already used");
        await expect(page).toHaveURL(`${BASE}/`);

        await page.goto(`${BASE}/?oauth=linked`, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#toasts .toast").last()).toContainText("Discord account linked.");
        await expect(page).toHaveURL(`${BASE}/`);

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 45000);

    test.describe("mobile 360px", () => {
        test.use({ viewport: { width: 360, height: 740 } });

        test("auth providers modal and Security passkey/oauth cards fit at 360px across themes", async ({ page }) => {
            await trackCspViolations(page);
            await installWebAuthnStub(page);
            const consoleErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    consoleErrors.push(msg.text());
                }
            });
            page.on("pageerror", (err) => consoleErrors.push(err.message));

            installAuthMocks(page, {
                users: [{
                    publicId: "pubdemo000000000",
                    username: "demo",
                    displayName: "Demo User",
                    email: "demo@example.com",
                    password: "demo-password",
                    role: "user",
                    passkeys: [{
                        publicId: "pkmobile00000001",
                        label: "VeryLongPasskeyLabelWithoutSpaces".repeat(2),
                        deviceType: "multiDevice",
                        backedUp: true,
                        transports: ["internal", "hybrid"],
                        lastUsedAt: "2026-01-02T00:00:00.000Z",
                        createdAt: "2026-01-01T00:00:00.000Z"
                    }],
                    oauth: [{
                        provider: "discord",
                        providerUsername: "very_long_discord_username_here",
                        createdAt: "2026-01-02T00:00:00.000Z"
                    }]
                }],
                providers: { passkeys: true, discord: true }
            });

            const assertNoOverflow = async (label) => {
                const metrics = await page.evaluate(() => ({
                    scrollWidth: document.documentElement.scrollWidth,
                    bodyScrollWidth: document.body.scrollWidth,
                    innerWidth: window.innerWidth
                }));
                expect(metrics.scrollWidth, `${label} document scrollWidth`).toBeLessThanOrEqual(metrics.innerWidth);
                expect(metrics.bodyScrollWidth, `${label} body scrollWidth`).toBeLessThanOrEqual(metrics.innerWidth);
            };

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await page.locator("#sidebarOpenBtn").click();
            await page.waitForTimeout(200);
            await page.locator("#openAuthModalBtn").click();
            await expect(page.locator("#authModal")).toBeVisible();
            await expect(page.locator("#passkeySignInBtn")).toBeVisible();
            await expect(page.locator("#discordLoginBtn")).toBeVisible();
            await assertNoOverflow("auth modal providers");
            await page.locator("#authModalClose").click();

            await signInWithModal(page, "demo", "demo-password");
            await page.locator("#sidebarAccountLink").click();
            await expect(page.locator("#accountPanel")).toContainText("This is your account");
            await page.locator('[data-account-tab="security"]').click();
            await expect(page.locator(".account-passkeys")).toBeVisible();
            await expect(page.locator(".account-oauth")).toBeVisible();
            for (const theme of ["dark", "light", "blue"]) {
                await page.evaluate((value) => {
                    document.documentElement.setAttribute("data-theme", value);
                }, theme);
                await assertNoOverflow(`security ${theme}`);
            }

            await page.waitForTimeout(300);
            expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
            expect(consoleErrors).toEqual([]);
        }, 60000);
    });
});

// ---- v1.4.0-beta.5: Published Assets, Community, and Admin moderation ----

test.describe("v1.4.0-beta.5 published assets and community", () => {
    async function signInWithModal(page, identifier, password) {
        await page.locator("#openAuthModalBtn").click();
        await expect(page.locator("#authModal")).toBeVisible();
        await page.locator("#authIdentifier").fill(identifier);
        await page.locator("#authPassword").fill(password);
        await page.locator("#authSubmit").click();
        await expect(page.locator("#authModal")).toBeHidden();
        await expect(page.locator("#sidebarAccountUser")).toBeVisible();
    }

    const XSS_TITLE = 'XSS <img src=x onerror="window.__xss=1">';
    const XSS_DESC = '<script>window.__xss=2</script> Description';

    test("community filters, like toggle, and XSS escaping work with zero CSP errors", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));
        await page.route(/^https:\/\/[^/]+\.rbxcdn\.com\//, async (route) => {
            await route.fulfill({ status: 200, contentType: "image/png", body: MOCK_PNG });
        });

        const mocks = installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user",
                assets: [
                    {
                        publicId: "assetxss00000001",
                        title: XSS_TITLE,
                        description: XSS_DESC,
                        tags: ["blue", "r15"],
                        preset: { format: "glb", subdivision: "1", rigVersion: "classic", bendAll: false, autoRig: false },
                        thumbnailUrl: "https://tr.rbxcdn.com/180x180/blue.png",
                        robloxUserId: "111",
                        robloxUsername: "layered",
                        visibility: "public",
                        moderationStatus: "active",
                        likeCount: 0
                    },
                    {
                        publicId: "assetstd00000002",
                        title: "Standard Red",
                        description: "A standard rig preset",
                        tags: ["red"],
                        preset: { format: "fbx", subdivision: "2", rigVersion: "standard", bendAll: true, autoRig: true },
                        thumbnailUrl: null,
                        robloxUserId: "222",
                        robloxUsername: "classic",
                        visibility: "public",
                        moderationStatus: "active",
                        likeCount: 2
                    },
                    {
                        publicId: "assetunl00000003",
                        title: "Unlisted Secret",
                        tags: [],
                        visibility: "unlisted",
                        moderationStatus: "active"
                    },
                    {
                        publicId: "assethid00000004",
                        title: "Hidden Asset",
                        tags: [],
                        visibility: "public",
                        moderationStatus: "hidden",
                        moderationReason: "Moderated"
                    }
                ]
            }]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        const communityNav = page.locator('button.nav-item[data-view="community"]');
        await expect(communityNav.locator(".nav-badge")).toHaveCount(0);
        await communityNav.click();
        await expect(page.locator("#view-community")).toBeVisible();
        await expect(page.locator(".community-card")).toHaveCount(2);
        await expect(page.locator("#communityGrid")).not.toContainText("Unlisted Secret");
        await expect(page.locator("#communityGrid")).not.toContainText("Hidden Asset");

        // Malicious strings render as text, never as live HTML/script.
        expect(await page.evaluate(() => window.__xss)).toBeUndefined();
        await expect(page.locator("#communityGrid script")).toHaveCount(0);
        await expect(page.locator('#communityGrid img[src="x"]')).toHaveCount(0);
        const xssCard = page.locator('[data-community-card="assetxss00000001"]');
        await expect(xssCard.locator(".community-card-title")).toHaveText(XSS_TITLE);
        await expect(xssCard.locator(".community-card-desc")).toHaveText(XSS_DESC);
        await expect(xssCard.locator(".community-card-thumb img")).toBeVisible();

        // Search, tag, rig, and sort filters.
        await page.locator("#communitySearch").fill("Standard");
        await page.locator("#communityFilters button[type=submit]").click();
        await expect(page.locator(".community-card")).toHaveCount(1);
        await expect(page.locator(".community-card-title")).toHaveText("Standard Red");
        await page.locator("#communitySearch").fill("");
        await page.locator("#communityFilters button[type=submit]").click();
        await expect(page.locator(".community-card")).toHaveCount(2);

        await page.locator('[data-community-tag="blue"]').click();
        await expect(page.locator(".community-card")).toHaveCount(1);
        await expect(page.locator(".community-card-title")).toHaveText(XSS_TITLE);
        await page.locator('[data-community-tag=""]').click();
        await expect(page.locator(".community-card")).toHaveCount(2);

        await page.locator("#communityRigFilter").selectOption("standard");
        await expect(page.locator(".community-card")).toHaveCount(1);
        await expect(page.locator(".community-card-title")).toHaveText("Standard Red");
        await page.locator("#communityRigFilter").selectOption("");
        await expect(page.locator(".community-card")).toHaveCount(2);

        await page.locator("#communitySort").selectOption("popular");
        await expect(page.locator(".community-card-title").first()).toHaveText("Standard Red");

        // Guest like prompts sign-in.
        const standardCard = page.locator('[data-community-card="assetstd00000002"]');
        await standardCard.locator(".community-like-btn").click();
        await expect(page.locator("#authModal")).toBeVisible();
        await page.locator("#authIdentifier").fill("demo");
        await page.locator("#authPassword").fill("demo-password");
        await page.locator("#authSubmit").click();
        await expect(page.locator("#authModal")).toBeHidden();

        // Signed-in like toggles count and liked state accurately.
        await standardCard.locator(".community-like-btn").click();
        await expect(standardCard.locator(".community-like-btn")).toHaveText("♥ 3");
        await expect(standardCard.locator(".community-like-btn")).toHaveClass(/is-liked/);
        await standardCard.locator(".community-like-btn").click();
        await expect(standardCard.locator(".community-like-btn")).toHaveText("♥ 2");
        await expect(standardCard.locator(".community-like-btn")).not.toHaveClass(/is-liked/);
        expect(mocks.assetLikes.length).toBe(2);
        expect(mocks.assetLikes[0].liked).toBe(true);
        expect(mocks.assetLikes[1].liked).toBe(false);

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);

    test("Open in Exporter applies presets, Publish Preset prefills, and User Lookup hands off", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));
        await page.route(/^https:\/\/[^/]+\.rbxcdn\.com\//, async (route) => {
            await route.fulfill({ status: 200, contentType: "image/png", body: MOCK_PNG });
        });
        await page.route("**/api/roblox/profile/**", async (route) => {
            await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({
                    success: true,
                    profile: {
                        id: 333,
                        name: "model",
                        displayName: "Model",
                        description: "",
                        created: null,
                        isBanned: false,
                        hasVerifiedBadge: false,
                        headshotUrl: "https://tr.rbxcdn.com/180x180/model-headshot.png",
                        avatarType: "R15",
                        counts: { friends: 1, followers: 2, following: 3 },
                        equipped: [],
                        groups: [],
                        partialFailures: []
                    }
                })
            });
        });

        await installMockApi(page);
        installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user",
                assets: [{
                    publicId: "assetopen0000001",
                    title: "Open Me",
                    description: "Preset handoff",
                    tags: ["handoff"],
                    preset: { format: "fbx", subdivision: "3", rigVersion: "standard", bendAll: true, autoRig: true },
                    robloxUserId: "333",
                    robloxUsername: "model",
                    visibility: "public",
                    moderationStatus: "active"
                }]
            }]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await page.locator('button.nav-item[data-view="community"]').click();
        await expect(page.locator(".community-card")).toHaveCount(1);

        await page.locator('[data-community-open="assetopen0000001"]').click();
        await expect(page.locator("#view-exporter")).toBeVisible();
        await expect(page.locator("#searchInput")).toHaveValue("333");
        await expect(page.locator("#meshQuality")).toHaveValue("3");
        await expect(page.locator("#rigVersion")).toHaveValue("standard");
        await expect(page.locator("#autoRig")).toBeChecked();
        await expect(page.locator("#bendAccessories")).toBeChecked();
        await expect(page.locator("#downloadButton")).toContainText("FBX");
        await expect(page.locator("#accountInfo")).toContainText("Model");
        await expect(page.locator("#publishPresetBtn")).toBeVisible();

        // Signed-out Publish Preset prompts Sign In, then prefills after sign-in.
        await page.locator("#publishPresetBtn").click();
        await expect(page.locator("#authModal")).toBeVisible();
        await page.locator("#authIdentifier").fill("demo");
        await page.locator("#authPassword").fill("demo-password");
        await page.locator("#authSubmit").click();
        await expect(page.locator("#authModal")).toBeHidden();
        await page.locator("#publishPresetBtn").click();
        await expect(page.locator("#assetModal")).toBeVisible();
        await expect(page.locator("#assetRobloxUserId")).toHaveValue("333");
        await expect(page.locator("#assetRobloxUsername")).toHaveValue("model");
        await expect(page.locator("#assetPresetFormat")).toHaveValue("fbx");
        await expect(page.locator("#assetPresetSubdivision")).toHaveValue("3");
        await expect(page.locator("#assetPresetRigVersion")).toHaveValue("standard");
        await expect(page.locator("#assetPresetBendAll")).toBeChecked();
        await expect(page.locator("#assetPresetAutoRig")).toBeChecked();
        await expect(page.locator("#assetTitle")).toHaveValue("Model Avatar");
        await expect(page.locator("#assetThumbnailUrl")).toHaveValue("https://tr.rbxcdn.com/180x180/model-headshot.png");
        await page.locator("#assetModalClose").click();
        await expect(page.locator("#assetModal")).toBeHidden();

        // User Lookup handoff opens the lookup view with the asset's Roblox username.
        await page.locator('button.nav-item[data-view="community"]').click();
        await expect(page.locator(".community-card")).toHaveCount(1);
        await page.locator('[data-community-lookup="assetopen0000001"]').click();
        await expect(page.locator("#view-lookup")).toBeVisible();
        await expect(page.locator("#lookupInput")).toHaveValue("model");
        await expect(page.locator("#lookupProfile")).toBeVisible();
        await expect(page.locator("#lookupProfile")).toContainText("Model");

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);

    test("/u/:username Published Assets owner create/edit/delete and public visitor read-only", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        const mocks = installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user",
                assets: [
                    {
                        publicId: "assetpubseed0001",
                        title: "Existing Public",
                        description: "Visible to visitors",
                        tags: ["public"],
                        preset: { format: "glb", subdivision: "0", rigVersion: "classic", bendAll: false, autoRig: false },
                        robloxUserId: "444",
                        robloxUsername: "demo",
                        visibility: "public",
                        moderationStatus: "active"
                    },
                    {
                        publicId: "assetunlseed0002",
                        title: "Existing Unlisted",
                        tags: ["unlisted"],
                        visibility: "unlisted",
                        moderationStatus: "active"
                    },
                    {
                        publicId: "assethidseed0003",
                        title: "Existing Hidden",
                        tags: [],
                        visibility: "public",
                        moderationStatus: "hidden",
                        moderationReason: "Spam"
                    }
                ]
            }]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInWithModal(page, "demo", "demo-password");
        await page.locator("#sidebarAccountLink").click();
        await expect(page).toHaveURL(`${BASE}/u/demo`);
        await expect(page.locator("#accountPanel")).toContainText("This is your account");
        await page.locator('[data-account-tab="published-assets"]').click();
        await expect(page.locator(".published-asset-card")).toHaveCount(3);
        await expect(page.locator("#accountAssetsList")).toContainText("Existing Public");
        await expect(page.locator("#accountAssetsList")).toContainText("Existing Unlisted");
        await expect(page.locator("#accountAssetsList")).toContainText("Hidden by Admin");
        await expect(page.locator("#accountAssetsList")).toContainText("Reason: Spam");
        await expect(page.locator('[data-account-action="new-asset"]')).toBeVisible();

        // Owner create.
        await page.locator('[data-account-action="new-asset"]').click();
        await expect(page.locator("#assetModal")).toBeVisible();
        await page.locator("#assetTitle").fill("Brand New");
        await page.locator("#assetDescription").fill("Fresh description");
        await page.locator("#assetTags").fill("Alpha, Beta");
        await page.locator("#assetRobloxUserId").fill("12345");
        await page.locator("#assetRobloxUsername").fill("demo");
        await page.locator("#assetVisibility").selectOption("unlisted");
        await page.locator("#assetPresetFormat").selectOption("fbx");
        await page.locator("#assetPresetSubdivision").selectOption("2");
        await page.locator("#assetPresetRigVersion").selectOption("standard");
        await page.locator("#assetPresetBendAll").check();
        await page.locator("#assetSubmit").click();
        await expect(page.locator("#assetModal")).toBeHidden();
        await expect(page.locator(".published-asset-card")).toHaveCount(4);
        const newCard = page.locator(".published-asset-card", { hasText: "Brand New" });
        await expect(newCard).toContainText("Unlisted");
        expect(mocks.assetCreates.length).toBe(1);
        expect(mocks.assetCreates[0].title).toBe("Brand New");
        expect(mocks.assetCreates[0].tags).toEqual(["alpha", "beta"]);
        expect(mocks.assetCreates[0].visibility).toBe("unlisted");
        expect(mocks.assetCreates[0].preset).toEqual({
            format: "fbx",
            subdivision: "2",
            rigVersion: "standard",
            bendAll: true,
            autoRig: false
        });

        // Owner edit.
        await newCard.locator("[data-asset-edit]").click();
        await expect(page.locator("#assetModal")).toBeVisible();
        await expect(page.locator("#assetModalTitle")).toHaveText("Edit Asset");
        await expect(page.locator("#assetTitle")).toHaveValue("Brand New");
        await page.locator("#assetTitle").fill("Edited Asset");
        await page.locator("#assetTags").fill("gamma");
        await page.locator("#assetVisibility").selectOption("public");
        await page.locator("#assetSubmit").click();
        await expect(page.locator("#assetModal")).toBeHidden();
        const editedCard = page.locator(".published-asset-card", { hasText: "Edited Asset" });
        await expect(editedCard).toContainText("Public");
        expect(mocks.assetUpdates.length).toBe(1);
        expect(mocks.assetUpdates[0].body.title).toBe("Edited Asset");
        expect(mocks.assetUpdates[0].body.tags).toEqual(["gamma"]);
        expect(mocks.assetUpdates[0].body.visibility).toBe("public");

        // Owner delete.
        const editedPublicId = await editedCard.getAttribute("data-owner-asset");
        await editedCard.locator("[data-asset-delete]").click();
        await expect(page.locator(".published-asset-card", { hasText: "Edited Asset" })).toHaveCount(0);
        expect(mocks.assetDeletes).toEqual([editedPublicId]);

        // Public visitor: read-only public list (hidden/unlisted excluded).
        await page.locator("#sidebarSignOutBtn").click();
        await expect(page.locator("#accountPanel")).toContainText("Public Profile");
        await page.locator('[data-account-tab="published-assets"]').click();
        await expect(page.locator(".published-asset-card")).toHaveCount(1);
        await expect(page.locator("#accountAssetsList")).toContainText("Existing Public");
        await expect(page.locator("#accountAssetsList")).not.toContainText("Existing Unlisted");
        await expect(page.locator("#accountAssetsList")).not.toContainText("Existing Hidden");
        await expect(page.locator('[data-account-action="new-asset"]')).toHaveCount(0);
        await expect(page.locator("[data-asset-edit]")).toHaveCount(0);
        await expect(page.locator("[data-asset-delete]")).toHaveCount(0);

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);

    test("/admin Assets tab hides and restores assets with optional reason", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        const mocks = installAuthMocks(page, {
            users: [
                {
                    publicId: "pubadmin00000000",
                    username: "admin",
                    displayName: "Site Admin",
                    email: "admin@example.com",
                    password: "admin-password",
                    role: "admin"
                },
                {
                    publicId: "pubdemo000000000",
                    username: "demo",
                    displayName: "Demo User",
                    email: "demo@example.com",
                    password: "demo-password",
                    role: "user",
                    assets: [{
                        publicId: "assetmod00000001",
                        title: "Moderate Me",
                        description: "Needs moderation",
                        tags: ["mod"],
                        preset: { format: "glb", subdivision: "0", rigVersion: "classic", bendAll: false, autoRig: false },
                        robloxUserId: "555",
                        robloxUsername: "demo",
                        visibility: "public",
                        moderationStatus: "active",
                        likeCount: 1
                    }]
                }
            ]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInWithModal(page, "admin", "admin-password");
        await page.goto(`${BASE}/admin`, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#accountPanel")).toContainText("Site Admin");
        await page.locator('[data-admin-tab="assets"]').click();
        await expect(page.locator(".admin-assets-table")).toContainText("Moderate Me");
        await expect(page.locator(".admin-assets-table")).toContainText("@demo");
        const row = page.locator('[data-admin-asset="assetmod00000001"]');
        await expect(row).toContainText("Active");
        await page.locator("#adminAssetReason_assetmod00000001").fill("Spam / low effort");
        await row.locator('[data-admin-action="moderate-asset"]').click();
        await expect(row).toContainText("Hidden");
        await expect(row).toContainText("Reason: Spam / low effort");
        expect(mocks.assetModerations.length).toBe(1);
        expect(mocks.assetModerations[0]).toEqual({
            publicId: "assetmod00000001",
            status: "hidden",
            reason: "Spam / low effort"
        });
        expect(mocks.adminAuditLogs.some((entry) => entry.action === "admin_asset_moderated")).toBe(true);

        await row.locator('[data-admin-action="moderate-asset"]').click();
        await expect(row).toContainText("Active");
        expect(mocks.assetModerations.length).toBe(2);
        expect(mocks.assetModerations[1].status).toBe("active");
        expect(mocks.assetModerations[1].reason).toBeNull();

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);

    test.describe("mobile 360px", () => {
        test.use({ viewport: { width: 360, height: 740 } });

        test("community, publish modal, published assets, and admin assets fit at 360px across themes", async ({ page }) => {
            await trackCspViolations(page);
            const consoleErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    consoleErrors.push(msg.text());
                }
            });
            page.on("pageerror", (err) => consoleErrors.push(err.message));
            await page.route(/^https:\/\/[^/]+\.rbxcdn\.com\//, async (route) => {
                await route.fulfill({ status: 200, contentType: "image/png", body: MOCK_PNG });
            });

            installAuthMocks(page, {
                users: [{
                    publicId: "pubadmin00000000",
                    username: "admin",
                    displayName: "Site Admin",
                    email: "admin@example.com",
                    password: "admin-password",
                    role: "admin",
                    assets: [{
                        publicId: "assetmobile000001",
                        title: "VeryLongCommunityTitleWithoutSpaces".repeat(2),
                        description: "A long description that should wrap cleanly on a 360px viewport. ".repeat(4),
                        tags: ["verylongtagname1234567", "r15", "blue"],
                        preset: { format: "glb", subdivision: "2", rigVersion: "standard", bendAll: true, autoRig: true },
                        thumbnailUrl: "https://tr.rbxcdn.com/180x180/mobile.png",
                        robloxUserId: "777",
                        robloxUsername: "very_long_roblox_username",
                        visibility: "public",
                        moderationStatus: "active",
                        likeCount: 12
                    }]
                }]
            });

            const assertNoOverflow = async (label) => {
                const metrics = await page.evaluate(() => ({
                    scrollWidth: document.documentElement.scrollWidth,
                    bodyScrollWidth: document.body.scrollWidth,
                    innerWidth: window.innerWidth
                }));
                expect(metrics.scrollWidth, `${label} document scrollWidth`).toBeLessThanOrEqual(metrics.innerWidth);
                expect(metrics.bodyScrollWidth, `${label} body scrollWidth`).toBeLessThanOrEqual(metrics.innerWidth);
            };
            const checkThemes = async (label) => {
                for (const theme of ["dark", "light", "blue"]) {
                    await page.evaluate((value) => {
                        document.documentElement.setAttribute("data-theme", value);
                    }, theme);
                    await assertNoOverflow(`${label} ${theme}`);
                }
            };
            const openMobileSidebar = async () => {
                const openBtn = page.locator("#sidebarOpenBtn");
                if (await openBtn.isVisible()) {
                    await openBtn.click();
                    await page.waitForTimeout(200);
                }
            };

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await openMobileSidebar();
            await signInWithModal(page, "admin", "admin-password");
            await openMobileSidebar();
            await page.locator('button.nav-item[data-view="community"]').click();
            await expect(page.locator("#view-community")).toBeVisible();
            await expect(page.locator(".community-card")).toHaveCount(1);
            await checkThemes("community");

            await page.locator("#communityPublishBtn").click();
            await expect(page.locator("#assetModal")).toBeVisible();
            await checkThemes("asset modal");
            await page.locator("#assetModalClose").click();

            await page.goto(`${BASE}/u/admin`, { waitUntil: "domcontentloaded" });
            await expect(page.locator("#accountPanel")).toContainText("Site Admin");
            await page.locator('[data-account-tab="published-assets"]').click();
            await expect(page.locator(".published-asset-card")).toHaveCount(1);
            await checkThemes("published assets");

            await page.goto(`${BASE}/admin`, { waitUntil: "domcontentloaded" });
            await expect(page.locator("#accountPanel")).toContainText("Site Admin");
            await page.locator('[data-admin-tab="assets"]').click();
            await expect(page.locator(".admin-assets-table")).toContainText("VeryLongCommunityTitle");
            await checkThemes("admin assets");

            await page.waitForTimeout(300);
            expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
            expect(consoleErrors).toEqual([]);
        }, 90000);
    });
});

// ---- v1.4.0-beta.6: profile pictures, uploaded models, and review queue ----

test.describe("v1.4.0-beta.6 media uploads and review queue", () => {
    async function signInWithModal(page, identifier, password) {
        await page.locator("#openAuthModalBtn").click();
        await expect(page.locator("#authModal")).toBeVisible();
        await page.locator("#authIdentifier").fill(identifier);
        await page.locator("#authPassword").fill(password);
        await page.locator("#authSubmit").click();
        await expect(page.locator("#authModal")).toBeHidden();
        await expect(page.locator("#sidebarAccountUser")).toBeVisible();
    }

    const uploadedValidation = {
        triangles: 12,
        vertices: 8,
        meshes: 1,
        textures: 1,
        bounds: { min: [0, 0, 0], max: [1, 1, 1] },
        warnings: ["Duplicate SHA-256 matches existing asset assetdup000000001"],
        duplicateOf: "assetdup000000001",
        sha256: "a".repeat(64),
        fileSizeBytes: 2048,
        sourceFormat: "obj"
    };

    test("profile picture upload/remove in /u/:username Overview with initials fallback", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user"
            }]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInWithModal(page, "demo", "demo-password");
        await page.locator("#sidebarAccountLink").click();
        await expect(page).toHaveURL(`${BASE}/u/demo`);
        await expect(page.locator("#accountPanel")).toContainText("This is your account");

        // Initials fallback in header/sidebar stays visible even while Edit profile is closed.
        await expect(page.locator(".account-avatar-large.avatar-fallback-only")).toHaveText("D");
        await expect(page.locator("#sidebarAccountAvatar")).toHaveText("D");
        await expect(page.locator("#accountEditProfile")).toBeVisible();
        await expect(page.locator("#accountEditProfile")).not.toHaveAttribute("open", "");
        await expect(page.locator("#accountAvatarEditor")).toBeHidden();
        await expect(page.locator("#accountProfileForm")).toBeHidden();

        // Expand Edit profile to reveal grouped avatar + profile controls.
        await page.locator("#accountEditProfile > summary").click();
        await expect(page.locator("#accountEditProfile")).toHaveAttribute("open", "");
        await expect(page.locator("#accountAvatarEditor")).toBeVisible();
        await expect(page.locator("#accountProfileForm")).toBeVisible();

        // Client-side validation rejects SVG without hitting the API.
        await page.locator("#accountAvatarInput").setInputFiles({
            name: "evil.svg",
            mimeType: "image/svg+xml",
            buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")
        });
        await expect(page.locator("#accountAvatarError")).toBeVisible();
        await expect(page.locator("#accountAvatarError")).toContainText("Only PNG, JPG, or WebP");

        // Server-side validation surfaces both the message and the validation list.
        await page.locator("#accountAvatarInput").setInputFiles({
            name: "corrupt.png",
            mimeType: "image/png",
            buffer: Buffer.from("not a real png")
        });
        await expect(page.locator("#accountAvatarError")).toBeVisible();
        await expect(page.locator("#accountAvatarError")).toContainText("The image could not be processed.");
        await expect(page.locator("#accountAvatarErrors")).toBeVisible();
        await expect(page.locator("#accountAvatarErrors li")).toHaveCount(1);
        await expect(page.locator("#accountAvatarErrors li")).toHaveText("The image could not be processed.");

        // Valid upload updates header and sidebar avatar and clears errors.
        await page.locator("#accountAvatarInput").setInputFiles({
            name: "avatar.png",
            mimeType: "image/png",
            buffer: MOCK_PNG
        });
        await expect(page.locator(".account-avatar-large img")).toHaveAttribute("src", /\/api\/media\/avatars\//);
        await expect(page.locator("#sidebarAccountAvatar img")).toHaveAttribute("src", /\/api\/media\/avatars\//);
        await expect(page.locator('[data-account-action="remove-avatar"]')).toBeVisible();
        await expect(page.locator("#accountAvatarError")).toBeHidden();
        await expect(page.locator("#accountAvatarErrors")).toBeHidden();

        // Remove returns to initials fallback.
        await page.locator('[data-account-action="remove-avatar"]').click();
        await expect(page.locator(".account-avatar-large.avatar-fallback-only")).toHaveText("D");
        await expect(page.locator("#sidebarAccountAvatar img")).toHaveCount(0);
        await expect(page.locator('[data-account-action="remove-avatar"]')).toHaveCount(0);
        await expect(page.locator('[data-account-action="upload-avatar"]')).toBeVisible();

        // Reload resets Edit profile to collapsed by default.
        await page.reload({ waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await expect(page.locator("#accountPanel")).toContainText("This is your account");
        await expect(page.locator("#accountEditProfile")).not.toHaveAttribute("open", "");
        await expect(page.locator("#accountProfileForm")).toBeHidden();

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);

    test("publish modal mode switch, upload validation errors, and Pending Review owner pill", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        const mocks = installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user"
            }]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInWithModal(page, "demo", "demo-password");
        await page.locator("#sidebarAccountLink").click();
        await page.locator('[data-account-tab="published-assets"]').click();
        await page.locator('[data-account-action="new-asset"]').click();
        await expect(page.locator("#assetModal")).toBeVisible();
        await expect(page.locator("#assetModalTitle")).toHaveText("Publish Avatar");
        await expect(page.locator("#assetPresetOnly")).toBeVisible();
        await expect(page.locator("#assetUploadOnly")).toBeHidden();

        // Switch to Upload 3D Model.
        await page.locator('[data-asset-mode="uploaded_model"]').click();
        await expect(page.locator("#assetModalTitle")).toHaveText("Upload 3D Model");
        await expect(page.locator("#assetPresetOnly")).toBeHidden();
        await expect(page.locator("#assetUploadOnly")).toBeVisible();
        await expect(page.locator("#assetUploadNotice")).toBeVisible();
        await expect(page.locator("#assetSubmit")).toHaveText("Upload");
        await page.locator("#assetTitle").fill("Client Check Model");
        await page.locator("#assetModelFile").setInputFiles({
            name: "evil.exe",
            mimeType: "application/octet-stream",
            buffer: Buffer.from("MZ")
        });
        await page.locator("#assetSubmit").click();
        await expect(page.locator("#assetFormError")).toBeVisible();
        await expect(page.locator("#assetFormError")).toContainText("must be .zip or .glb");

        // Server-side 422 structured validation errors.
        await page.locator("#assetTitle").fill("Trigger Validation Error");
        await page.locator("#assetDescription").fill("Structured errors");
        await page.locator("#assetTags").fill("rig, custom");
        await page.locator("#assetCategory").selectOption("rig");
        await page.locator("#assetLicense").selectOption("cc_by");
        await page.locator("#assetModelFile").setInputFiles({
            name: "model.zip",
            mimeType: "application/zip",
            buffer: Buffer.from("PK\u0003\u0004mock")
        });
        await page.locator("#assetSubmit").click();
        await expect(page.locator("#assetFormError")).toContainText("Model geometry is invalid.");
        await expect(page.locator("#assetFormErrors li")).toHaveCount(2);
        await expect(page.locator("#assetFormErrors")).toContainText("Texture could not be decoded.");

        // Successful upload creates a Pending Review card in the owner tab.
        await page.locator("#assetTitle").fill("Uploaded Sword");
        await page.locator("#assetModelFile").setInputFiles({
            name: "model.zip",
            mimeType: "application/zip",
            buffer: Buffer.from("PK\u0003\u0004mock")
        });
        await page.locator("#assetThumbnailFile").setInputFiles({
            name: "thumb.png",
            mimeType: "image/png",
            buffer: MOCK_PNG
        });
        await page.locator("#assetSubmit").click();
        await expect(page.locator("#assetModal")).toBeHidden();
        const card = page.locator(".published-asset-card", { hasText: "Uploaded Sword" });
        await expect(card).toHaveCount(1);
        await expect(card).toContainText("Pending Review");
        await expect(card).toContainText("OBJ");
        await expect(card).toContainText("Rig");
        await expect(card).toContainText("CC BY");
        await expect(card.locator("[data-asset-edit]")).toBeVisible();
        await expect(card.locator("[data-asset-delete]")).toBeVisible();
        expect(mocks.assetCreates.length).toBe(1);
        expect(mocks.assetCreates[0].sourceType).toBe("uploaded_model");
        expect(mocks.assetCreates[0].category).toBe("rig");
        expect(mocks.assetCreates[0].license).toBe("cc_by");
        expect(mocks.assetCreates[0].files.file).toBe("model.zip");
        expect(mocks.assetCreates[0].files.thumbnail).toBe("thumb.png");
        expect(mocks.adminAuditLogs.some((entry) => entry.action === "asset_submitted")).toBe(true);

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);

    test("community displays approved uploaded models with badges, downloads, and 3D preview", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user",
                avatarUrl: "/api/media/avatars/pubdemo000000000/0123456789abcdef.webp",
                assets: [
                    {
                        publicId: "assetup000000001",
                        title: "Uploaded Pack",
                        description: "Approved OBJ model",
                        tags: ["rig"],
                        sourceType: "uploaded_model",
                        sourceFormat: "obj",
                        reviewStatus: "approved",
                        moderationStatus: "active",
                        visibility: "public",
                        category: "accessory",
                        license: "cc_by",
                        thumbnailMediaUrl: "/api/media/models/approved/assetup000000001/thumb.webp",
                        robloxUserId: null,
                        validation: uploadedValidation
                    },
                    {
                        publicId: "assetup000000002",
                        title: "Still Pending",
                        sourceType: "uploaded_model",
                        sourceFormat: "glb",
                        reviewStatus: "pending_review",
                        moderationStatus: "active",
                        visibility: "public",
                        category: "avatar",
                        license: "personal_use"
                    },
                    {
                        publicId: "assetpre000000003",
                        title: "Preset Card",
                        preset: { format: "glb", subdivision: "0", rigVersion: "classic", bendAll: false, autoRig: false },
                        robloxUserId: "123",
                        robloxUsername: "demo",
                        reviewStatus: "approved",
                        moderationStatus: "active",
                        visibility: "public"
                    }
                ]
            }]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await page.locator('button.nav-item[data-view="community"]').click();
        await expect(page.locator("#view-community")).toBeVisible();
        await expect(page.locator(".community-card")).toHaveCount(2);
        await expect(page.locator("#communityGrid")).not.toContainText("Still Pending");

        const uploadedCard = page.locator('[data-community-card="assetup000000001"]');
        await expect(uploadedCard).toContainText("Uploaded Pack");
        await expect(uploadedCard).toContainText("OBJ");
        await expect(uploadedCard).toContainText("Accessory");
        await expect(uploadedCard).toContainText("CC BY");
        await expect(uploadedCard.locator(".community-card-thumb img")).toBeVisible();
        await expect(uploadedCard.locator(".community-author-avatar img")).toBeVisible();
        const formatSelect = uploadedCard.locator("[data-community-download-format]");
        await expect(formatSelect.locator("option")).toHaveCount(4);
        await expect(formatSelect.locator("option").allTextContents()).resolves.toEqual(["GLB", "glTF", "FBX", "ZIP"]);
        await expect(uploadedCard.locator("[data-community-download]")).toBeVisible();
        await expect(uploadedCard.locator("[data-community-preview]")).toBeVisible();
        await expect(uploadedCard.locator("[data-community-open]")).toHaveCount(0);

        const presetCard = page.locator('[data-community-card="assetpre000000003"]');
        await expect(presetCard).toContainText("Preset");
        await expect(presetCard.locator("[data-community-open]")).toBeVisible();
        await expect(presetCard.locator("[data-community-lookup]")).toBeVisible();

        // Download format dropdown selects glTF and triggers the download URL.
        await formatSelect.selectOption("gltf");
        const downloadPromise = page.waitForEvent("download");
        await uploadedCard.locator("[data-community-download]").click();
        const download = await downloadPromise;
        expect(download.url()).toBe(`${BASE}/api/community/assets/assetup000000001/download/gltf`);
        const downloadHeaders = await page.evaluate(async (url) => {
            const response = await fetch(url);
            return {
                status: response.status,
                contentType: response.headers.get("content-type"),
                disposition: response.headers.get("content-disposition")
            };
        }, download.url());
        expect(downloadHeaders.status).toBe(200);
        expect(downloadHeaders.contentType).toContain("model/gltf+json");
        expect(downloadHeaders.disposition).toContain("model.gltf");

        // 3D preview modal opens and closes cleanly.
        await uploadedCard.locator("[data-community-preview]").click();
        await expect(page.locator("#assetPreviewModal")).toBeVisible();
        await expect(page.locator("#assetPreviewTitle")).toContainText("Uploaded Pack");
        await page.waitForTimeout(600);
        await page.locator("#assetPreviewClose").click();
        await expect(page.locator("#assetPreviewModal")).toBeHidden();

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);

    test("admin Review Queue badge, validation stats, approve/reject flows, and non-admin denial", async ({ page }) => {
        await trackCspViolations(page);
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));

        // Non-admin sees the unauthorized admin view.
        installAuthMocks(page, {
            users: [{
                publicId: "pubdemo000000000",
                username: "demo",
                displayName: "Demo User",
                email: "demo@example.com",
                password: "demo-password",
                role: "user"
            }]
        });
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInWithModal(page, "demo", "demo-password");
        await page.goto(`${BASE}/admin`, { waitUntil: "domcontentloaded" });
        await expect(page.locator("#accountPanel")).toContainText("Administrator access required");

        // Admin review queue with two pending uploaded models.
        const mocks = installAuthMocks(page, {
            users: [
                {
                    publicId: "pubadmin00000000",
                    username: "admin",
                    displayName: "Site Admin",
                    email: "admin@example.com",
                    password: "admin-password",
                    role: "admin"
                },
                {
                    publicId: "pubdemo000000000",
                    username: "demo",
                    displayName: "Demo User",
                    email: "demo@example.com",
                    password: "demo-password",
                    role: "user",
                    assets: [
                        {
                            publicId: "assetreview00001",
                            title: "Pending Sword",
                            description: "Needs review",
                            tags: ["sword"],
                            sourceType: "uploaded_model",
                            sourceFormat: "obj",
                            reviewStatus: "pending_review",
                            moderationStatus: "active",
                            visibility: "public",
                            category: "accessory",
                            license: "cc_by",
                            fileSha256: "a".repeat(64),
                            fileSizeBytes: 2048,
                            thumbnailMediaUrl: "/api/media/models/pending/assetreview00001/thumb.webp",
                            robloxUserId: null,
                            validation: uploadedValidation
                        },
                        {
                            publicId: "assetreview00002",
                            title: "Pending Shield",
                            sourceType: "uploaded_model",
                            sourceFormat: "glb",
                            reviewStatus: "pending_review",
                            moderationStatus: "active",
                            visibility: "public",
                            category: "rig",
                            license: "personal_use",
                            fileSha256: "b".repeat(64),
                            fileSizeBytes: 4096,
                            robloxUserId: null,
                            validation: {
                                triangles: 4,
                                vertices: 4,
                                meshes: 1,
                                textures: 0,
                                warnings: [],
                                sha256: "b".repeat(64),
                                fileSizeBytes: 4096,
                                sourceFormat: "glb"
                            }
                        }
                    ]
                }
            ]
        });
        await page.reload({ waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInWithModal(page, "admin", "admin-password");
        await page.goto(`${BASE}/admin`, { waitUntil: "domcontentloaded" });
        const reviewTab = page.locator('[data-admin-tab="review-queue"]');
        await expect(reviewTab).toContainText("Review Queue (2)");
        await reviewTab.click();
        await expect(page.locator("#adminReviewStatusFilter")).toHaveValue("pending_review");
        await expect(page.locator(".admin-review-card")).toHaveCount(2);

        const swordCard = page.locator('[data-admin-review-asset="assetreview00001"]');
        await expect(swordCard).toContainText("Pending Sword");
        await expect(swordCard).toContainText("@demo");
        await expect(swordCard).toContainText("demo@example.com");
        await expect(swordCard).toContainText("Duplicate SHA-256");
        await expect(swordCard).toContainText("Triangles: 12");
        await expect(swordCard).toContainText("Vertices: 8");
        await expect(swordCard).toContainText("Meshes: 1");
        await expect(swordCard).toContainText("Textures: 1");
        await expect(swordCard.locator("img.asset-thumb-img")).toBeVisible();

        // Approve the sword with an optional note.
        await page.locator("#adminReviewNote_assetreview00001").fill("Looks good");
        await swordCard.locator('[data-admin-action="approve-review"]').click();
        await expect(page.locator(".admin-review-card")).toHaveCount(1);
        await expect(reviewTab).toContainText("Review Queue (1)");
        expect(mocks.adminAuditLogs.some((entry) => entry.action === "admin_asset_approved")).toBe(true);
        const approvedAsset = mocks.assets.find((asset) => asset.publicId === "assetreview00001");
        expect(approvedAsset.reviewStatus).toBe("approved");
        expect(approvedAsset.reviewNote).toBe("Looks good");

        // Reject the shield: reason required, then stored reason displayed under Rejected.
        const shieldCard = page.locator('[data-admin-review-asset="assetreview00002"]');
        await shieldCard.locator('[data-admin-action="reject-review"]').click();
        await expect(page.locator("#toasts")).toContainText("rejection reason is required");
        await page.locator("#adminReviewRejectReason_assetreview00002").fill("Broken mesh");
        await shieldCard.locator('[data-admin-action="reject-review"]').click();
        await expect(page.locator(".admin-review-card")).toHaveCount(0);
        await expect(reviewTab).toContainText("Review Queue (0)");
        expect(mocks.adminAuditLogs.some((entry) => entry.action === "admin_asset_rejected")).toBe(true);

        await page.locator("#adminReviewStatusFilter").selectOption("rejected");
        await expect(page.locator(".admin-review-card")).toHaveCount(1);
        await expect(page.locator('[data-admin-review-asset="assetreview00002"]')).toContainText("Rejected");
        await expect(page.locator('[data-admin-review-asset="assetreview00002"]')).toContainText("Reason: Broken mesh");

        await page.locator("#adminReviewStatusFilter").selectOption("approved");
        await expect(page.locator('[data-admin-review-asset="assetreview00001"]')).toContainText("Approved");

        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 60000);

    test.describe("mobile 360px", () => {
        test.use({ viewport: { width: 360, height: 740 } });

        test("avatar editor, upload modal, community uploads, published assets, and review queue fit at 360px across themes", async ({ page }) => {
            await trackCspViolations(page);
            const consoleErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    consoleErrors.push(msg.text());
                }
            });
            page.on("pageerror", (err) => consoleErrors.push(err.message));

            installAuthMocks(page, {
                users: [{
                    publicId: "pubadmin00000000",
                    username: "admin",
                    displayName: "Site Admin",
                    email: "admin@example.com",
                    password: "admin-password",
                    role: "admin",
                    assets: [
                        {
                            publicId: "assetmob00000001",
                            title: "VeryLongUploadedModelTitleWithoutSpaces".repeat(2),
                            description: "A long description that should wrap cleanly on a 360px viewport. ".repeat(3),
                            tags: ["verylongtagname1234567", "rig"],
                            sourceType: "uploaded_model",
                            sourceFormat: "obj",
                            reviewStatus: "pending_review",
                            moderationStatus: "active",
                            visibility: "public",
                            category: "accessory",
                            license: "cc_by",
                            fileSha256: "c".repeat(64),
                            fileSizeBytes: 2048,
                            thumbnailMediaUrl: "/api/media/models/pending/assetmob00000001/thumb.webp",
                            robloxUserId: null,
                            validation: {
                                triangles: 120000,
                                vertices: 80000,
                                meshes: 12,
                                textures: 4,
                                warnings: [
                                    "Duplicate SHA-256 matches existing asset assetdup000000001 with a very long warning line"
                                ],
                                duplicateOf: "assetdup000000001",
                                sha256: "c".repeat(64),
                                fileSizeBytes: 2048,
                                sourceFormat: "obj"
                            }
                        },
                        {
                            publicId: "assetmob00000002",
                            title: "Rejected Uploaded Model",
                            sourceType: "uploaded_model",
                            sourceFormat: "glb",
                            reviewStatus: "rejected",
                            moderationStatus: "active",
                            visibility: "public",
                            category: "rig",
                            license: "personal_use",
                            reviewNote: "A long rejection reason explaining why this model was rejected. ".repeat(2),
                            robloxUserId: null
                        },
                        {
                            publicId: "assetmob00000003",
                            title: "Approved Mobile Uploaded Model",
                            description: "A long description that should wrap cleanly on a 360px viewport. ".repeat(3),
                            tags: ["mobile", "rig"],
                            sourceType: "uploaded_model",
                            sourceFormat: "obj",
                            reviewStatus: "approved",
                            moderationStatus: "active",
                            visibility: "public",
                            category: "clothing",
                            license: "mit",
                            thumbnailMediaUrl: "/api/media/models/approved/assetmob00000003/thumb.webp",
                            robloxUserId: null,
                            validation: {
                                triangles: 12,
                                vertices: 8,
                                meshes: 1,
                                textures: 1,
                                warnings: [],
                                sha256: "d".repeat(64),
                                fileSizeBytes: 2048,
                                sourceFormat: "obj"
                            }
                        }
                    ]
                }]
            });

            const assertNoOverflow = async (label) => {
                const metrics = await page.evaluate(() => ({
                    scrollWidth: document.documentElement.scrollWidth,
                    bodyScrollWidth: document.body.scrollWidth,
                    innerWidth: window.innerWidth
                }));
                expect(metrics.scrollWidth, `${label} document scrollWidth`).toBeLessThanOrEqual(metrics.innerWidth);
                expect(metrics.bodyScrollWidth, `${label} body scrollWidth`).toBeLessThanOrEqual(metrics.innerWidth);
            };
            const checkThemes = async (label) => {
                for (const theme of ["dark", "light", "blue"]) {
                    await page.evaluate((value) => {
                        document.documentElement.setAttribute("data-theme", value);
                    }, theme);
                    await assertNoOverflow(`${label} ${theme}`);
                }
            };
            const openMobileSidebar = async () => {
                const openBtn = page.locator("#sidebarOpenBtn");
                if (await openBtn.isVisible()) {
                    await openBtn.click();
                    await page.waitForTimeout(200);
                }
            };

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await openMobileSidebar();
            await signInWithModal(page, "admin", "admin-password");

            await openMobileSidebar();
            await page.locator('button.nav-item[data-view="community"]').click();
            await expect(page.locator("#view-community")).toBeVisible();
            await expect(page.locator(".community-card")).toHaveCount(1);
            await checkThemes("community uploaded");

            await page.goto(`${BASE}/u/admin`, { waitUntil: "domcontentloaded" });
            await expect(page.locator("#accountPanel")).toContainText("Site Admin");
            await expect(page.locator("#accountEditProfile")).not.toHaveAttribute("open", "");
            await checkThemes("account overview collapsed");
            await page.locator("#accountEditProfile > summary").click();
            await expect(page.locator("#accountAvatarEditor")).toBeVisible();
            await checkThemes("account overview avatar editor");

            await page.locator('[data-account-tab="published-assets"]').click();
            await expect(page.locator(".published-asset-card")).toHaveCount(3);
            await checkThemes("published assets uploaded");

            await page.locator('[data-account-action="new-asset"]').click();
            await page.locator('[data-asset-mode="uploaded_model"]').click();
            await expect(page.locator("#assetModal")).toBeVisible();
            await checkThemes("upload modal");
            await page.locator("#assetModalClose").click();

            await page.goto(`${BASE}/admin`, { waitUntil: "domcontentloaded" });
            await expect(page.locator("#accountPanel")).toContainText("Site Admin");
            await page.locator('[data-admin-tab="review-queue"]').click();
            await expect(page.locator(".admin-review-card")).toHaveCount(1);
            await checkThemes("admin review queue");

            await page.waitForTimeout(300);
            expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
            expect(consoleErrors).toEqual([]);
        }, 90000);
    });
});

// ---- v1.4.0-beta.7: roles, site controls, inspector, asset power tools ----

async function signInBeta7(page, identifier, password) {
    const openBtn = page.locator("#sidebarOpenBtn");
    if (await openBtn.isVisible()) {
        await openBtn.click();
        await page.waitForTimeout(200);
    }
    await page.locator("#openAuthModalBtn").click();
    await expect(page.locator("#authModal")).toBeVisible();
    await page.locator("#authIdentifier").fill(identifier);
    await page.locator("#authPassword").fill(password);
    await page.locator("#authSubmit").click();
    await expect(page.locator("#authModal")).toBeHidden();
    await expect(page.locator("#sidebarAccountUser")).toBeVisible();
}


test.describe("v1.4.0-beta.7 roles, site controls, and admin inspector", () => {
    test("announcement/paused notices, trusted badge, scoped User Inspector, and Site Controls UI", async ({ page }) => {
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));
        page.on("dialog", (dialog) => dialog.accept());

        const mocks = installAuthMocks(page, {
            siteStatus: {
                announcement: { enabled: true, level: "warn", message: "Scheduled maintenance soon" },
                registrationsPaused: true,
                uploadsPaused: true
            },
            users: [
                {
                    publicId: "pubadmin00000000",
                    username: "admin",
                    displayName: "Site Admin",
                    email: "admin@example.com",
                    password: "admin-password",
                    role: "admin"
                },
                {
                    publicId: "pubtarget0000000",
                    username: "target",
                    displayName: "Target User",
                    email: "target@example.com",
                    password: "target-password",
                    role: "user",
                    assets: [
                        {
                            publicId: "assetinsp000001",
                            title: "Inspector Asset",
                            description: "Inspected",
                            tags: ["insp"],
                            sourceType: "uploaded_model",
                            reviewStatus: "approved",
                            visibility: "public",
                            moderationStatus: "active"
                        }
                    ]
                }
            ]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await expect(page.locator("#siteAnnouncement")).toBeVisible();
        await expect(page.locator("#siteAnnouncement")).toContainText("Scheduled maintenance soon");
        await expect(page.locator("#siteAnnouncement")).toHaveClass(/is-warn/);

        await page.locator("#openRegisterModalBtn").click();
        await expect(page.locator("#authSiteNotice")).toBeVisible();
        await expect(page.locator("#authSiteNotice")).toContainText("registrations are temporarily paused");
        await page.locator("#authModalClose").click();

        await signInBeta7(page, "admin", "admin-password");
        await page.goto(`${BASE}/u/target`, { waitUntil: "domcontentloaded" });
        await expect(page.locator(".account-inspector")).toBeVisible();
        await expect(page.locator(".admin-inspector-facts")).toContainText("1");
        await page.locator("#adminInspectorDisplayName").fill("Trusted Target");
        await page.locator("#adminInspectorRole").selectOption("trusted");
        await page.locator('#adminInspectorForm button[type="submit"]').click();
        await expect(page.locator(".role-badge.is-trusted")).toHaveText("Trusted");
        await expect(page.locator(".account-title-row")).toContainText("Trusted Target");

        await page.locator('[data-inspector-tab="assets"]').click();
        await expect(page.locator(".admin-inspector-body")).toContainText("Inspector Asset");
        await page.locator('[data-inspector-tab="audit-logs"]').click();
        await expect(page.locator(".admin-inspector-body .admin-table")).toContainText("admin_user_updated");

        await page.locator('[data-inspector-tab="summary"]').click();
        await page.locator('[data-admin-action="inspector-revoke-sessions"]').click();
        await expect.poll(() => mocks.adminAuditLogs.some((entry) => entry.action === "admin_sessions_revoked")).toBe(true);

        await page.locator("#adminInspectorConfirmUsername").fill("target");
        await page.locator('#adminInspectorDeleteForm button[type="submit"]').click();
        await expect(page).toHaveURL(`${BASE}/admin`);
        await expect(page.locator(".account-admin")).toBeVisible();
        expect(mocks.adminUserDeletes).toContain("target");

        await page.locator('[data-admin-tab="site-controls"]').click();
        await expect(page.locator("#adminSiteControlsForm")).toBeVisible();
        await expect(page.locator(".admin-disk-grid")).toContainText("Avatars");
        await expect(page.locator("#siteControlRegistrationsPaused")).toBeChecked();
        await page.locator("#siteControlUploadsPaused").uncheck();
        await page.locator("#siteAnnouncementMessage").fill("Updated announcement");
        await page.locator('#adminSiteControlsForm button[type="submit"]').click();
        await expect.poll(() => mocks.siteControlsPatches.length).toBe(1);
        expect(mocks.siteControlsPatches[0].uploadsPaused).toBe(false);
        expect(mocks.siteControlsPatches[0].announcement.message).toBe("Updated announcement");
        await expect(page.locator("#siteAnnouncement")).toContainText("Updated announcement");

        await page.locator('[data-admin-action="prune-site"]').click();
        await expect.poll(() => mocks.siteControlsPrunes.length).toBe(1);
        await page.locator('[data-admin-action="flush-site-cache"]').click();
        await expect.poll(() => mocks.siteControlsFlushes.length).toBe(1);

        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 90000);

    test("admin asset power tools: select/bulk hide, inline edit, transfer ownership, and delete", async ({ page }) => {
        const consoleErrors = [];
        page.on("console", (msg) => {
            if (msg.type() === "error" && !isApiError(msg.text())) {
                consoleErrors.push(msg.text());
            }
        });
        page.on("pageerror", (err) => consoleErrors.push(err.message));
        page.on("dialog", (dialog) => dialog.accept());

        const mocks = installAuthMocks(page, {
            users: [
                {
                    publicId: "pubadmin00000000",
                    username: "admin",
                    displayName: "Site Admin",
                    email: "admin@example.com",
                    password: "admin-password",
                    role: "admin"
                },
                {
                    publicId: "pubowner00000000",
                    username: "owner",
                    displayName: "Owner User",
                    email: "owner@example.com",
                    password: "owner-password",
                    role: "user",
                    assets: [
                        {
                            publicId: "assetpow000001",
                            title: "Power Asset",
                            description: "Bulk editable",
                            tags: ["power"],
                            visibility: "public",
                            moderationStatus: "active"
                        }
                    ]
                },
                {
                    publicId: "pubtarget2000000",
                    username: "target2",
                    displayName: "Target Two",
                    email: "target2@example.com",
                    password: "target2-password",
                    role: "trusted"
                }
            ]
        });

        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await dismissChangelog(page);
        await signInBeta7(page, "admin", "admin-password");
        await page.goto(`${BASE}/admin`, { waitUntil: "domcontentloaded" });
        await page.locator('[data-admin-tab="assets"]').click();
        const row = page.locator('[data-admin-asset="assetpow000001"]');
        await expect(row).toContainText("Power Asset");

        await page.locator('[data-admin-asset-select="assetpow000001"]').check();
        await expect(page.locator(".admin-bulk-count")).toContainText("1 selected");
        await page.locator("#adminAssetBulkAction").selectOption("hide");
        await page.locator('[data-admin-action="bulk-apply-assets"]').click();
        await expect(row).toContainText("Hidden");
        expect(mocks.assetModerations.some((entry) => entry.publicId === "assetpow000001" && entry.status === "hidden")).toBe(true);

        await row.locator('[data-admin-action="edit-asset"]').click();
        await expect(page.locator('[data-admin-asset-edit="assetpow000001"]')).toBeVisible();
        await page.locator("#adminAssetEditTitle_assetpow000001").fill("Renamed Power");
        await page.locator("#adminAssetEditTags_assetpow000001").fill("alpha, beta");
        await page.locator('[data-admin-action="save-asset-edit"]').click();
        await expect(page.locator(".admin-assets-table")).toContainText("Renamed Power");
        expect(mocks.assetUpdates.some((entry) => entry.publicId === "assetpow000001" && entry.body.title === "Renamed Power")).toBe(true);

        const renamedRow = page.locator('[data-admin-asset="assetpow000001"]');
        await renamedRow.locator('[data-admin-action="edit-asset"]').click();
        await page.locator("#adminAssetTransfer_assetpow000001").fill("target2");
        await page.locator('[data-admin-action="transfer-asset"]').click();
        await expect.poll(() => mocks.adminAssetTransfers.length).toBe(1);
        expect(mocks.adminAssetTransfers[0]).toMatchObject({ publicId: "assetpow000001", targetUsername: "target2" });
        await expect(page.locator('[data-admin-asset="assetpow000001"]')).toContainText("@target2");

        await page.locator('[data-admin-asset="assetpow000001"] [data-admin-action="delete-asset"]').click();
        await expect(page.locator('[data-admin-asset="assetpow000001"]')).toHaveCount(0);
        expect(mocks.assetDeletes).toContain("assetpow000001");

        expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
        expect(consoleErrors).toEqual([]);
    }, 90000);

    test.describe("mobile 360px beta.7", () => {
        test.use({ viewport: { width: 360, height: 740 } });

        test("announcement, inspector, site controls, and asset bulk bar fit at 360px across themes", async ({ page }) => {
            const consoleErrors = [];
            page.on("console", (msg) => {
                if (msg.type() === "error" && !isApiError(msg.text())) {
                    consoleErrors.push(msg.text());
                }
            });
            page.on("pageerror", (err) => consoleErrors.push(err.message));

            installAuthMocks(page, {
                siteStatus: {
                    announcement: { enabled: true, level: "info", message: "Mobile announcement with a reasonably long sentence for wrapping." },
                    maintenanceMode: true
                },
                users: [
                    {
                        publicId: "pubadmin00000000",
                        username: "admin",
                        displayName: "Site Admin",
                        email: "admin@example.com",
                        password: "admin-password",
                        role: "admin"
                    },
                    {
                        publicId: "pubtarget0000000",
                        username: "target",
                        displayName: "Target User",
                        email: "target@example.com",
                        password: "target-password",
                        role: "trusted",
                        assets: [
                            {
                                publicId: "assetmobile00001",
                                title: "A very long mobile asset title that should wrap safely",
                                visibility: "public",
                                moderationStatus: "active"
                            }
                        ]
                    }
                ]
            });

            const assertNoOverflow = async (label) => {
                const metrics = await page.evaluate(() => ({
                    scrollWidth: document.documentElement.scrollWidth,
                    bodyScrollWidth: document.body.scrollWidth,
                    innerWidth: window.innerWidth
                }));
                expect(metrics.scrollWidth, `${label} document scrollWidth`).toBeLessThanOrEqual(metrics.innerWidth);
                expect(metrics.bodyScrollWidth, `${label} body scrollWidth`).toBeLessThanOrEqual(metrics.innerWidth);
            };
            const checkThemes = async (label) => {
                for (const theme of ["dark", "light", "blue"]) {
                    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
                    await assertNoOverflow(`${label} ${theme}`);
                }
            };

            await page.goto(BASE, { waitUntil: "domcontentloaded" });
            await dismissChangelog(page);
            await expect(page.locator("#siteAnnouncement")).toBeVisible();
            await expect(page.locator("#siteMaintenanceNotice")).toBeVisible();
            await checkThemes("banners");

            await signInBeta7(page, "admin", "admin-password");
            await page.goto(`${BASE}/u/target`, { waitUntil: "domcontentloaded" });
            await expect(page.locator(".account-inspector")).toBeVisible();
            await expect(page.locator(".role-badge.is-trusted")).toBeVisible();
            await checkThemes("inspector");
            await page.locator('[data-inspector-tab="assets"]').click();
            await expect(page.locator(".admin-inspector-body")).toContainText("mobile asset title");
            await checkThemes("inspector assets");

            await page.goto(`${BASE}/admin`, { waitUntil: "domcontentloaded" });
            await page.locator('[data-admin-tab="site-controls"]').click();
            await expect(page.locator("#adminSiteControlsForm")).toBeVisible();
            await checkThemes("site controls");
            await page.locator('[data-admin-tab="assets"]').click();
            await expect(page.locator(".admin-bulk-bar")).toBeVisible();
            await checkThemes("admin assets bulk");

            await page.waitForTimeout(300);
            expect(await page.evaluate(() => window.__cspViolations || [])).toEqual([]);
            expect(consoleErrors).toEqual([]);
        }, 90000);
    });
});
