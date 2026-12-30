
import * as THREE from "three";

import JSZip from
    "https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm";

import { OrbitControls } from
    "https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/controls/OrbitControls.js";

import { MTLLoader } from
    "https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/loaders/MTLLoader.js";

import { OBJLoader } from
    "https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/loaders/OBJLoader.js";

import { GLTFLoader } from
    "https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/loaders/GLTFLoader.js";

import { FORMAT_OPTION_SUPPORT } from "./format-support.mjs";
import {
    DEFAULT_FILENAME_TEMPLATE,
    normalizeFilenameTemplate,
    snapshotExportIdentity,
    resolveExportFileStem,
    resolveExportDownloadName,
    resolveAssetFiles,
    objMtlFileNames,
    zipEntryName
} from "./naming.mjs";
import { buildConversionParams, compatibilityHasLayeredClothing } from "./convert-params.mjs";
import {
    resolveApiBaseUrl,
    normalizeAccent,
    ACCENT_DEFAULT,
    THEME_DEFAULT,
    THEME_PRESETS,
    normalizeTheme,
    loadStoredTheme,
    cameraPositionForPreset,
    parseAccountPath,
    isOwnProfile,
    toRemotePrefsPayload,
    mergeRemotePrefs,
    formatAccountAge,
    formatJoinedDate,
    formatProfileCount,
    filterGroups,
    formatAssetType,
    filterEquipped,
    isValidAssetId,
    catalogItemUrl,
    formatBytesCompact,
    formatUptimeCompact,
    apiKeyDisplayStatus,
    formatAuditMetadata,
    normalizeWebAuthnCreationOptions,
    normalizeWebAuthnRequestOptions,
    serializeRegistrationCredential,
    serializeAuthenticationCredential,
    isAllowedAssetThumbnailUrl,
    isAllowedMediaPath,
    resolveMediaUrl,
    resolveAssetImageUrl,
    validateAvatarUploadFile,
    validateModelUploadFile,
    validateConverterUploadFile,
    parseConverterKeywords,
    converterErrorKey,
    assetStatusKey,
    assetFormatLabel,
    parseTagInput,
    presetFromPrefs,
    buildCommunityQuery,
    escapeHTML,
    explorerNode,
    disposeMaterialCreator,
    disposeObject
} from "./ui-helpers.mjs";
import { isStatusBusyKey, isStatusErrorKey, isStatusSuccessKey, isIdleStatusKey } from "./status.mjs";
import { getCurrentLang, setLang, t } from "./i18n.mjs";

if (window.__AAE_WEBGL_UNAVAILABLE__) {
    // The inline pre-check already displayed a message; stop before creating
    // a renderer (which would throw and abort the rest of the module).
    throw new Error("WebGL is unavailable; viewer initialization skipped.");
}

function setLanguage(lang) {
    setLang(lang);

    document.querySelectorAll("[data-i18n]").forEach((el) => {
        if (el.hasAttribute("data-i18n-html")) {
            el.innerHTML = t(el.dataset.i18n);
        } else {
            el.textContent = t(el.dataset.i18n);
        }
    });

    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
        el.placeholder = t(el.dataset.i18nPlaceholder);
    });

    document.querySelectorAll("[data-i18n-title]").forEach((el) => {
        el.title = t(el.dataset.i18nTitle);
    });

    document.querySelectorAll("[data-i18n-aria-label]").forEach((el) => {
        el.setAttribute("aria-label", t(el.dataset.i18nAriaLabel));
    });

    const searchInputEl = document.getElementById("searchInput");
    if (searchInputEl) {
        searchInputEl.placeholder = t("usernamePlaceholder");
    }

    const sel = document.getElementById("langSelector");
    if (sel) {
        sel.value = lang;
    }

    if (document.getElementById("view-converter")) {
        renderConverter();
    }

    // Re-apply the last tracked dynamic status so it translates too.
    if (currentStatusKey) {
        renderStatus();
    }

    if (apiStatusState) {
        renderApiStatus(apiStatusState);
    }

    // Keep the download button label and format menu in the active language.
    if (typeof setDownloadButtonLabel === "function") {
        setDownloadButtonLabel();
    }

    // Re-render the model explorer so its labels follow the active language.
    if (currentGroups && typeof renderExplorer === "function") {
        renderExplorer();
    }

    // The flipped-normal badge is built dynamically too.
    if (typeof updateViewerDiagnostics === "function") {
        updateViewerDiagnostics();
    }

    // The account panel is built dynamically, so it needs an explicit refresh.
    if (typeof renderAccountInfo === "function") {
        renderAccountInfo();
    }

    // Auth/account UI is dynamic too; keep its labels in sync.
    if (typeof renderSidebarAccount === "function") {
        renderSidebarAccount();
    }
    if (typeof renderAccountPanel === "function") {
        renderAccountPanel();
    }
    if (typeof updateAuthModalTexts === "function") {
        updateAuthModalTexts();
    }
    if (typeof updateAuthProviderUI === "function") {
        updateAuthProviderUI();
    }

    // User Lookup renders dynamic profile cards, so re-render its labels too.
    if (typeof refreshLookupLanguage === "function") {
        refreshLookupLanguage();
    }
    // Community assets and the publish modal are dynamic as well.
    if (typeof refreshCommunityLanguage === "function") {
        refreshCommunityLanguage();
    }
    if (typeof updateAssetModalTexts === "function") {
        updateAssetModalTexts();
    }
}

let currentStatusKey = null;
let currentStatusParams = {};
// When set, renderStatus shows this message verbatim (e.g. a backend error
// sentence) instead of a translation key, and no spinner runs.
let currentStatusRaw = null;

// Spinner frames for the processing animation (requestAnimationFrame pauses when the tab is hidden).
const STATUS_SPINNER_FRAMES = ["|", "/", "-", "\\"];
let statusSpinnerIndex = 0;
let statusRafId = null;

function stopStatusSpinner() {
    if (statusRafId !== null) {
        cancelAnimationFrame(statusRafId);
        statusRafId = null;
    }
}

function startStatusSpinner() {
    stopStatusSpinner();

    let last = 0;
    const tick = (now) => {
        // 250ms per frame (4 fps): a calm, readable spinner cadence.
        if (now - last > 250) {
            statusSpinnerIndex = (statusSpinnerIndex + 1) % STATUS_SPINNER_FRAMES.length;
            last = now;
            renderStatus();
        }
        statusRafId = requestAnimationFrame(tick);
    };
    statusRafId = requestAnimationFrame(tick);
}

function renderStatus() {
    // A raw message (e.g. a backend error sentence) takes precedence so a
    // stray animation frame can't wipe it out.
    if (currentStatusRaw) {
        status.textContent = currentStatusRaw.message;
        status.classList.remove("is-busy", "is-waiting", "is-success");
        status.classList.toggle("is-error", currentStatusRaw.isError);
        return;
    }

    const key = currentStatusKey;
    if (!key) {
        status.textContent = "";
        status.classList.remove("is-error", "is-busy", "is-waiting", "is-success");
        return;
    }

    const base = t(key, currentStatusParams || {});
    const busy = isStatusBusyKey(key);
    const error = isStatusErrorKey(key);
    const success = isStatusSuccessKey(key);

    status.classList.toggle("is-error", error);
    status.classList.toggle("is-busy", busy);
    status.classList.toggle("is-waiting", !busy && !error && !success);
    status.classList.toggle("is-success", success);

    if (busy) {
        const frame = STATUS_SPINNER_FRAMES[statusSpinnerIndex];
        status.textContent = `[${frame}] ${base}`;
    } else {
        status.textContent = base;
    }
}

function setStatus(key, params = {}) {
    currentStatusRaw = null;
    currentStatusKey = key;
    currentStatusParams = params;
    statusSpinnerIndex = 0;
    renderStatus();

    // Start the spinner exactly once per busy status. renderStatus stays pure
    // so the animation loop can re-render without spawning new loops (which
    // previously left orphaned frames that wiped out later error messages).
    if (isStatusBusyKey(key)) {
        startStatusSpinner();
    } else {
        stopStatusSpinner();
    }
}

// Show an already-assembled message (e.g. a backend error sentence) verbatim in
// the status area, stopping any in-flight spinner. Used when an operation fails
// mid-process so the error is surfaced where the progress was shown.
function setStatusRaw(message, { isError = true } = {}) {
    stopStatusSpinner();
    currentStatusKey = null;
    currentStatusParams = {};
    currentStatusRaw = { message: message || "", isError };
    status.classList.remove("is-busy", "is-waiting", "is-success");
    status.classList.toggle("is-error", isError);
    status.textContent = message || "";
}

function apiHeaders() {
    return {
        "Content-Type": "application/json",
        "Accept-Language": getCurrentLang()
    };
}

// GET/HEAD requests only need localization. Omitting Content-Type keeps them
// CORS-safelisted, avoiding an OPTIONS preflight for every API read.
function acceptLanguageHeaders() {
    return {
        "Accept-Language": getCurrentLang()
    };
}

// Combine multiple AbortSignals into one, aborting when any input aborts.
// Uses AbortSignal.any when available; otherwise falls back to a shared
// controller that listens on each input and aborts with the first reason.
function combineSignals(signals) {
    const list = (signals || []).filter(Boolean);

    if (list.length === 0) {
        return undefined;
    }
    if (list.length === 1) {
        return list[0];
    }
    if (typeof AbortSignal.any === "function") {
        return AbortSignal.any(list);
    }

    const controller = new AbortController();
    const attached = [];

    const cleanup = () => {
        for (const [sig, handler] of attached) {
            sig.removeEventListener("abort", handler);
        }
    };

    for (const sig of list) {
        if (sig.aborted) {
            controller.abort(sig.reason);
            cleanup();
            return controller.signal;
        }
        const handler = () => {
            cleanup();
            controller.abort(sig.reason);
        };
        sig.addEventListener("abort", handler, { once: true });
        attached.push([sig, handler]);
    }

    return controller.signal;
}

// fetch() wrapper: convert network failures into a friendly "API offline"
// error and optionally bound the whole request (headers + body).
async function apiFetch(url, options = {}) {
    const { timeoutMs, ...init } = options;
    const manual = init.signal;

    let timeoutSignal = null;
    if (timeoutMs > 0 &&
        typeof AbortSignal !== "undefined" &&
        typeof AbortSignal.timeout === "function") {
        timeoutSignal = AbortSignal.timeout(timeoutMs);
    }

    // Combine the caller's signal (supersede) and the timeout signal. If
    // AbortSignal.any is unavailable, combineSignals falls back to a manual
    // shared controller so the timeout is still enforced.
    const signal = combineSignals([manual, timeoutSignal]);

    try {
        return await fetch(url, { ...init, signal });
    } catch (error) {
        // An intentional supersede abort (a newer operation started) is not an
        // error the user should see; surface it as a cancellation.
        if (manual && manual.aborted) {
            const cancel = new Error("Request superseded");
            cancel.name = "AbortError";
            cancel.code = "ECANCELLED";
            throw cancel;
        }
        if (error && (error.name === "TimeoutError" || error.name === "AbortError")) {
            const timeoutError = new Error(t("errorTimeout"));
            timeoutError.isTimeout = true;
            throw timeoutError;
        }
        throw apiFetchError();
    }
}

const langSelector = document.getElementById("langSelector");
langSelector.addEventListener("change", () => {
    setLanguage(langSelector.value);
});


// Backend API origin. Override precedence: Settings custom API base URL
// (localStorage) > window.__AAE_BACKEND_URL__ > host-based default. The dev
// servers (3001/5173) proxy to the local API on :3000; every other origin
// defaults to same-origin /api/* (e.g. https://rblx.harrykat.xyz/api/*).
const DEFAULT_BACKEND_URL =
    window.__AAE_BACKEND_URL__ ||
    (location.port === "3001" || location.port === "5173"
        ? `${location.protocol}//${location.hostname}:3000`
        : location.origin);
let storedApiBaseUrl = null;
try {
    storedApiBaseUrl = localStorage.getItem("aae_api_base_url");
} catch {
    storedApiBaseUrl = null;
}
const BACKEND_URL = resolveApiBaseUrl(storedApiBaseUrl, DEFAULT_BACKEND_URL);


// API status indicator in the header (green = online, red = offline).

const apiStatusEl = document.getElementById("apiStatus");
const apiStatusText = document.getElementById("apiStatusText");
let apiStatusState = null;
let apiVersion = null;
let apiStatusRequestSeq = 0;

function renderApiStatus(state) {
    apiStatusState = state;
    const versionEl = document.getElementById("appVersion");
    if (versionEl) {
        versionEl.textContent = apiVersion ? `v${apiVersion}` : "";
    }
    apiStatusEl.classList.toggle("offline", state === "offline");
    apiStatusText.textContent =
        state === "online"
            ? (apiVersion ? `${t("apiOnline")} (v${apiVersion})` : t("apiOnline"))
            : state === "offline" ? t("apiOffline")
                : t("apiChecking");
}

function apiFetchError() {
    const err = new Error(t("errorApiOffline"));
    err.isApiOffline = true;
    return err;
}

// Stacked toast notifications (info/success/warning/error). Auto-dismiss
// after ~4.5s; click a toast to dismiss it immediately.
function showToast(kind, message) {
    const container = document.getElementById("toasts");
    if (!container || !message) {
        return;
    }
    const el = document.createElement("div");
    el.className = `toast is-${kind || "info"}`;
    el.textContent = message;
    const dismiss = () => {
        el.remove();
    };
    el.addEventListener("click", dismiss);
    container.appendChild(el);
    setTimeout(dismiss, 4500);
}

function setStatusError(error) {
    if (error && error.isApiOffline) {
        setStatus("apiOffline");
    } else {
        const message = (error && error.message) || t("errorOccurred", { message: "Unknown error" });
        const isRateLimited = /rate|429|too many/i.test(message);
        showToast(isRateLimited ? "warning" : "error", isRateLimited ? t("toastRateLimited") : message);
        // Show the real error sentence where progress was displayed, so a
        // mid-process failure doesn't leave a stale spinner running.
        setStatusRaw(message);
    }
}

async function checkApiStatus({ notify = false } = {}) {
    const seq = ++apiStatusRequestSeq;
    try {
        const healthSignal =
            typeof AbortSignal !== "undefined" &&
            typeof AbortSignal.timeout === "function"
                ? AbortSignal.timeout(8000)
                : undefined;
        const resp = await fetch(`${BACKEND_URL}/api/health`, {
            cache: "no-store",
            signal: healthSignal
        });
        if (seq !== apiStatusRequestSeq) {
            return;
        }
        if (!resp.ok) throw new Error("bad status");
        const contentType = resp.headers && typeof resp.headers.get === "function"
            ? (resp.headers.get("content-type") || "")
            : "";
        if (!contentType.toLowerCase().includes("application/json")) {
            throw new Error("health check did not return JSON");
        }
        const health = await resp.json().catch(() => null);
        if (seq !== apiStatusRequestSeq) {
            return;
        }
        apiVersion = health && typeof health.version === "string" ? health.version : null;
        renderApiStatus("online");
        if (notify) {
            showToast(
                "success",
                t("toastApiHealthOk", { version: apiVersion || "?" })
            );
        }
        // Clear a stale "API Offline" message once the API is back.
        if (currentStatusKey === "apiOffline") {
            setStatus(currentUserId ? "statusLoaded" : "statusWaiting");
        }
    } catch {
        if (seq !== apiStatusRequestSeq) {
            return;
        }
        renderApiStatus("offline");
        if (notify) {
            showToast("warning", t("toastApiHealthFailed"));
        }
        // Surface "API Offline" only when idle; never overwrite an active
        // download/convert operation or its specific error message.
        if (isIdleStatusKey(currentStatusKey)) {
            setStatus("apiOffline");
        }
    }
}


const viewer = document.getElementById("viewer");
const status = document.getElementById("status");

const searchInput =
    document.getElementById("searchInput");

const searchForm =
    document.getElementById("searchForm");

const searchButton =
    document.getElementById("searchButton");

const accountInfo =
    document.getElementById("accountInfo");

const downloadButton =
    document.getElementById("downloadButton");

const downloadToggle =
    document.getElementById("downloadToggle");

const downloadDropdown =
    document.getElementById("downloadDropdown");

const downloadSplitButton =
    downloadButton.closest(".split-button");

const dropdownItems =
    document.querySelectorAll(".dropdown-item");

let selectedFormat = "obj";
let modelReady = false;

// The Download split button stays neutral until a model is fully loaded and
// both halves are enabled; disabled/loading/cleared states remain neutral.
function refreshDownloadReadyState() {
    if (!downloadSplitButton) {
        return;
    }
    const ready = modelReady && !downloadButton.disabled && !downloadToggle.disabled;
    downloadSplitButton.classList.toggle("is-ready", ready);
}

const DOWNLOAD_LABEL_KEYS = {
    obj: "downloadObj",
    glb: "downloadGlb",
    gltf: "downloadGltf",
    fbx: "downloadFbx"
};

function formatLabel(format) {
    return t(DOWNLOAD_LABEL_KEYS[format] || "downloadObj");
}

function setDownloadButtonLabel() {
    downloadButton.textContent = formatLabel(selectedFormat);
}

// Enable/disable the Reload control based on whether an avatar has been
// submitted. The Download control stays enabled so visitors can pick a format
// up front; the download action itself guards against no avatar being loaded.
function refreshControls() {
    const hasAvatar = Boolean(currentUserId);

    if (reloadButton) {
        reloadButton.disabled = !hasAvatar;
    }
    const publishPresetBtn = document.getElementById("publishPresetBtn");
    if (publishPresetBtn) {
        publishPresetBtn.hidden = !hasAvatar;
    }
    if (typeof syncPublishPresetButton === "function") {
        syncPublishPresetButton();
    }
    refreshDownloadReadyState();
}

function setSelectedFormat(format) {
    selectedFormat = format;

    const separateEl = document.getElementById("separateAssets");
    dropdownItems.forEach((item) => {
        const active = item.dataset.format === format;
        item.classList.toggle("selected", active);
        item.setAttribute("aria-checked", active ? "true" : "false");
    });

    setDownloadButtonLabel();
    updateOptionVisibility();
}

let meshQualityBeforeForce = null;

function applyForcedMeshQuality() {
    const moreJoints = document.getElementById("moreJoints");
    const meshQuality = document.getElementById("meshQuality");

    if (!meshQuality) {
        return;
    }

    // Option values: 0 Default, 1 Low, 2 Medium, 3 High, 4 Extreme.
    const MIN_LOCKED = 3;
    const options = Array.from(meshQuality.options);

    if (moreJoints && moreJoints.checked) {
        // More joints only supports High and Extreme; disable the rest.
        for (const opt of options) {
            opt.disabled = Number(opt.value) < MIN_LOCKED;
        }

        if (Number(meshQuality.value) < MIN_LOCKED) {
            if (meshQualityBeforeForce === null) {
                meshQualityBeforeForce = meshQuality.value;
            }
            meshQuality.value = String(MIN_LOCKED);
        }
    } else {
        for (const opt of options) {
            opt.disabled = false;
        }

        if (meshQualityBeforeForce !== null) {
            meshQuality.value = meshQualityBeforeForce;
            meshQualityBeforeForce = null;
        }
    }
}

function updateOptionVisibility() {
    const support = FORMAT_OPTION_SUPPORT[selectedFormat] || {
        separate: true,
        rig: true
    };

    const autoRig = document.getElementById("autoRig");
    const separate = document.getElementById("separateAssets");
    const autoRigRow = autoRig.closest("label");
    const separateRow = separate.closest("label");

    if (autoRigRow) {
        // OBJ cannot carry the auto-rig skeleton; disable (gray out).
        autoRig.disabled = !support.rig;
        autoRigRow.classList.toggle("disabled", !support.rig);
        if (!support.rig) {
            autoRig.checked = false;
        }
    }

    if (separateRow) {
        // GLB is a single embedded binary and OBJ is always split by part.
        separate.disabled = !support.separate;
        separateRow.classList.toggle("disabled", !support.separate);
        if (!support.separate) {
            separate.checked = false;
        }
    }

    const moreJoints = document.getElementById("moreJoints");
    const moreJointsRow = document.getElementById("moreJointsRow");
    const showMoreJoints = autoRig.checked && currentRigType === "R6";

    if (moreJointsRow) {
        // Extra R6 attachment joints only make sense with auto-rig on R6.
        moreJointsRow.hidden = !showMoreJoints;
        if (!showMoreJoints) {
            moreJoints.checked = false;
        }
    }

    const bendAccessoriesRow = document.getElementById("bendAccessoriesRow");
    if (bendAccessoriesRow) {
        // Only relevant when an auto-rig skeleton is being generated.
        bendAccessoriesRow.hidden = !autoRig.checked;
    }

    const rigVersionEl = document.getElementById("rigVersion");
    if (rigVersionEl) {
        // Rig version only matters when auto-rig is on; dim it otherwise.
        rigVersionEl.disabled = !autoRig.checked;
        rigVersionEl.closest("label").classList.toggle("disabled", !autoRig.checked);
    }

    applyForcedMeshQuality();
}

const reloadButton =
    document.getElementById("reloadButton");


const scene = new THREE.Scene();

function readThemeToken(name, fallback) {
    try {
        const value = getComputedStyle(document.documentElement)
            .getPropertyValue(name)
            .trim();
        return value || fallback;
    } catch {
        return fallback;
    }
}

let viewerGridCenter = "";
let viewerGridColor = "";
let viewerGridOpacity = 0.45;

function createGridHelper() {
    viewerGridCenter = readThemeToken("--aae-viewer-grid-center", "#3f3f46");
    viewerGridColor = readThemeToken("--aae-viewer-grid", "#27272a");
    const opacity = Number(readThemeToken("--aae-viewer-grid-opacity", "0.45"));
    viewerGridOpacity = Number.isFinite(opacity) ? opacity : 0.45;
    const center = new THREE.Color(viewerGridCenter).getHex();
    const grid = new THREE.Color(viewerGridColor).getHex();
    const helper = new THREE.GridHelper(24, 24, center, grid);
    helper.material.transparent = true;
    helper.material.opacity = viewerGridOpacity;
    return helper;
}

const initialViewerBg = readThemeToken("--aae-viewer-bg", "#09090b");
scene.background = new THREE.Color(initialViewerBg);
let viewerBoxColor = readThemeToken("--aae-viewer-box", "#e4e4e7");
let viewerHighlightColor = readThemeToken("--aae-viewer-highlight", "#fde047");


const initialViewerWidth = viewer.clientWidth || window.innerWidth || 800;
const initialViewerHeight = viewer.clientHeight || 500;

const camera = new THREE.PerspectiveCamera(
    45,
    initialViewerWidth / initialViewerHeight,
    0.1,
    1000
);

camera.position.set(0, 0, 12);


const renderer = new THREE.WebGLRenderer({
    antialias: true,
    outputColorSpace: THREE.SRGBColorSpace
});

renderer.setSize(
    initialViewerWidth,
    initialViewerHeight
);

renderer.setPixelRatio(
    Math.min(window.devicePixelRatio, 2)
);

viewer.appendChild(renderer.domElement);

// WebGL context loss: show a localized message and let three.js re-initialize
// on restore. We only surface the message; three.js handles the GPU rebuild.
let preLossStatus = null;
renderer.domElement.addEventListener("webglcontextlost", (event) => {
    // Allow the browser to fire webglcontextrestored.
    event.preventDefault();
    preLossStatus = {
        key: currentStatusKey,
        params: currentStatusParams,
        raw: currentStatusRaw ? { ...currentStatusRaw } : null
    };
    setStatusRaw(t("webglContextLost"), { isError: true });
});
renderer.domElement.addEventListener("webglcontextrestored", () => {
    if (preLossStatus) {
        if (preLossStatus.raw) {
            setStatusRaw(preLossStatus.raw.message, { isError: preLossStatus.raw.isError });
        } else if (preLossStatus.key) {
            setStatus(preLossStatus.key, preLossStatus.params || {});
        }
        preLossStatus = null;
    }
});


const controls = new OrbitControls(
    camera,
    renderer.domElement
);

controls.enableDamping = true;

// Ground grid aligned with the centered model's feet (repositioned on load).
let gridHelper = createGridHelper();
scene.add(gridHelper);

// Camera framing state: distance/target are set from the loaded model's
// bounds; presets (3/4, Front, Side, Back, Reset) reuse them.
let currentFraming = { distance: 12, target: [0, 0, 0] };

function applyCameraPreset(presetName) {
    const [x, y, z] = cameraPositionForPreset(
        presetName,
        currentFraming.target,
        currentFraming.distance
    );
    camera.position.set(x, y, z);
    controls.target.set(...currentFraming.target);
    camera.lookAt(...currentFraming.target);
    controls.update();
}

// Default Blender-style 3/4 perspective (38° azimuth, 20° elevation).
applyCameraPreset("threequarter");

// Optional bounding-box overlay (debug panel), rebuilt when toggled or
// when a new model loads.
let boundingBoxHelper = null;

function disposeHelper(helper) {
    if (!helper) {
        return;
    }
    scene.remove(helper);
    if (helper.geometry && typeof helper.geometry.dispose === "function") {
        helper.geometry.dispose();
    }
    const materials = Array.isArray(helper.material)
        ? helper.material
        : [helper.material];
    for (const material of materials) {
        if (material && typeof material.dispose === "function") {
            material.dispose();
        }
    }
}

function applySceneTheme() {
    const bg = readThemeToken("--aae-viewer-bg", "#09090b");
    scene.background.set(bg);
    viewerBoxColor = readThemeToken("--aae-viewer-box", "#e4e4e7");
    viewerHighlightColor = readThemeToken("--aae-viewer-highlight", "#fde047");

    const previous = gridHelper;
    const visible = previous ? previous.visible : true;
    const y = previous ? previous.position.y : 0;
    if (previous) {
        scene.remove(previous);
        disposeHelper(previous);
    }
    gridHelper = createGridHelper();
    gridHelper.visible = visible;
    gridHelper.position.y = y;
    scene.add(gridHelper);

    if (boundingBoxHelper) {
        updateBoundingBoxHelper();
    }
    renderer.render(scene, camera);
}

function updateBoundingBoxHelper() {
    if (boundingBoxHelper) {
        disposeHelper(boundingBoxHelper);
        boundingBoxHelper = null;
    }
    const toggle = document.getElementById("sidebarDebugBBox");
    if (toggle && toggle.checked && currentModel) {
        boundingBoxHelper = new THREE.Box3Helper(
            new THREE.Box3().setFromObject(currentModel),
            new THREE.Color(viewerBoxColor).getHex()
        );
        scene.add(boundingBoxHelper);
    }
}

function countModelVerticesAndBones() {
    let vertices = 0;
    let bones = 0;
    if (currentModel) {
        currentModel.traverse((obj) => {
            if (obj.isBone) bones += 1;
            const geometry = obj.geometry;
            const position = geometry && geometry.getAttribute("position");
            if (position) vertices += position.count;
        });
    }
    return { vertices, bones };
}

function updateDebugStats() {
    const setText = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.textContent = value;
    };
    setText("dbgTriangles", String(renderer.info.render.triangles));
    setText("dbgDrawCalls", String(renderer.info.render.calls));
    const { vertices } = countModelVerticesAndBones();
    setText("dbgVertices", String(vertices));
    // Use currentBones from the backend (authoritative bone list) instead of
    // traversing currentModel for obj.isBone, which misses bones that aren't
    // Three.js Bone instances. Update live when avatar loads, auto-rig toggles,
    // or Rig version changes — matching the RIG (N) count in Model Explorer.
    const boneCount = Array.isArray(currentBones) ? currentBones.length : 0;
    setText(
        "dbgRig",
        currentRigType ? `${currentRigType} · ${boneCount} bones` : "—"
    );
    setText(
        "dbgLayered",
        String(compatibilityHasLayeredClothing(currentCompatibility))
    );
    // Mirror stats to the right-side inspector sidebar.
    setText("sidebarDbgTriangles", String(renderer.info.render.triangles));
    setText("sidebarDbgDrawCalls", String(renderer.info.render.calls));
    setText("sidebarDbgBones", currentRigType ? `${boneCount} bones` : "–");
    setText("sidebarDbgLayered", String(compatibilityHasLayeredClothing(currentCompatibility)));
}

scene.add(
    new THREE.AmbientLight(0xffffff, 0.5)
);


const light = new THREE.DirectionalLight(
    0xffffff,
    1.2
);

light.position.set(5, 10, 7);
light.castShadow = false;

scene.add(light);

// Fill light to prevent black/dark areas on sides not facing main light
const fillLight = new THREE.HemisphereLight(0xffffff, 0x444444, 0.8);
scene.add(fillLight);

// Front fill light to brighten legs and front-facing surfaces
const frontLight = new THREE.DirectionalLight(0xffffff, 0.8);
frontLight.position.set(0, 5, 10);
scene.add(frontLight);

// Back/top rim light to keep silhouettes and shaded edges readable.
const rimLight = new THREE.DirectionalLight(0xffffff, 0.45);
rimLight.position.set(-6, 5, -6);
scene.add(rimLight);


let currentModel = null;
let currentUserId = null;
let currentAccountUserId = null;
let currentDisplayName = null;
let currentUsername = null;
let currentRigType = null;
let currentCompatibility = null;
let currentAssetFiles = null;
let currentHeadshotUrl = null;
let currentFlippedNormals = new Set();
let backfaceCullingEnabled = true;

// Monotonic tokens invalidate late async callbacks after a newer search or a
// preview reset, so an old model cannot overwrite the current one.
let modelLoadToken = 0;
let explorerLoadToken = 0;

// Invalidates the *entire* search/reload workflow. Model and explorer tokens
// alone are not enough: a slow search can call loadModel() after a newer
// search has already finished, which would make the old request the newest.
let operationToken = 0;

// Per-operation AbortControllers. Starting a new operation of a kind aborts the
// previous in-flight one (in addition to the timeout and the token checks), so
// superseded upstream work is actually cancelled. An intentional abort surfaces
// as ECANCELLED and is never shown to the user.
let userAbort = null;
let downloadAbort = null;
let partsAbort = null;
let convertAbort = null;
let convertSeq = 0;

function newAbort(previous) {
    if (previous) {
        try { previous.abort(); } catch (e) { /* ignore */ }
    }
    return new AbortController();
}



function normalizePreviewName(name) {
    return String(name || "").replace(/\s+/g, "").toLowerCase();
}

function updateViewerDiagnostics() {
    const toggle = document.getElementById("sidebarBackfaceCulling");
    const warning = document.getElementById("flipWarning");
    const warningText = document.getElementById("flipWarningText");
    const hasModel = Boolean(currentModel);

    if (toggle) {
        toggle.disabled = !hasModel;
        toggle.checked = backfaceCullingEnabled;
    }
    if (warning) {
        warning.hidden = currentFlippedNormals.size === 0;
    }
    if (warningText) {
        warningText.textContent = t("viewerFlippedNormals", {
            count: currentFlippedNormals.size
        });
    }
}

function applyBackfaceCulling(enabled) {
    backfaceCullingEnabled = Boolean(enabled);

    const toggle = document.getElementById("sidebarBackfaceCulling");
    if (toggle) {
        toggle.checked = backfaceCullingEnabled;
    }

    if (!currentModel) {
        return;
    }

    currentModel.traverse((child) => {
        if (!child.isMesh) {
            return;
        }

        const materials = Array.isArray(child.material)
            ? child.material
            : [child.material];

        for (const material of materials) {
            if (!material) {
                continue;
            }
            material.side = backfaceCullingEnabled
                ? THREE.FrontSide
                : THREE.DoubleSide;
            material.shadowSide = backfaceCullingEnabled
                ? THREE.FrontSide
                : THREE.DoubleSide;
            material.needsUpdate = true;
        }
    });
}

// Make a loaded model render correctly regardless of how its faces/normals are
// wound. Roblox exports some accessories "inside-out" (inverted winding and/or
// normals); with backface culling they'd be invisible or badly lit. We:
//   1. Force every material to render double-sided (visible from both sides).
//   2. If a mesh's vertex normals oppose its triangle winding, flip the normals
//      so they agree with the winding. Combined with double-siding, three.js
//      then lights whichever side faces the camera correctly.
// Returns the normalized names of meshes whose normals were auto-corrected.
function prepareModel(root) {

    const flippedNames = new Set();
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const ab = new THREE.Vector3();
    const ac = new THREE.Vector3();
    const faceNormal = new THREE.Vector3();
    const vertexNormal = new THREE.Vector3();

    root.traverse((child) => {

        if (!child.isMesh) {
            return;
        }

        child.userData.flippedNormals = false;
        const geometry = child.geometry;

        // 1. Double-sided materials (also covers materials OBJLoader created
        //    as a fallback, which the MTL pass never touched).
        const meshMaterials = Array.isArray(child.material)
            ? child.material
            : [child.material];

        for (const material of meshMaterials) {
            if (!material) {
                continue;
            }
            material.side = THREE.DoubleSide;
            material.shadowSide = THREE.DoubleSide;
            material.needsUpdate = true;
        }

        // 2. Fix normals that oppose the triangle winding.
        const position = geometry.getAttribute
            && geometry.getAttribute("position");
        const normal = geometry.getAttribute
            && geometry.getAttribute("normal");

        if (!position || !normal) {
            return;
        }

        const index = geometry.getIndex();
        const triangleCount =
            Math.floor((index ? index.count : position.count) / 3);

        let windingDot = 0;

        for (let t = 0; t < triangleCount; t++) {

            let i0;
            let i1;
            let i2;

            if (index) {
                i0 = index.getX(t * 3);
                i1 = index.getX(t * 3 + 1);
                i2 = index.getX(t * 3 + 2);
            } else {
                i0 = t * 3;
                i1 = t * 3 + 1;
                i2 = t * 3 + 2;
            }

            a.fromBufferAttribute(position, i0);
            b.fromBufferAttribute(position, i1);
            c.fromBufferAttribute(position, i2);

            ab.subVectors(b, a);
            ac.subVectors(c, a);
            faceNormal.crossVectors(ab, ac);

            if (faceNormal.lengthSq() < 1e-12) {
                continue;
            }

            faceNormal.normalize();

            vertexNormal.set(
                normal.getX(i0) + normal.getX(i1) + normal.getX(i2),
                normal.getY(i0) + normal.getY(i1) + normal.getY(i2),
                normal.getZ(i0) + normal.getZ(i1) + normal.getZ(i2)
            );

            if (vertexNormal.lengthSq() < 1e-12) {
                continue;
            }

            vertexNormal.normalize();
            windingDot += faceNormal.dot(vertexNormal);
        }

        if (windingDot < 0) {
            // Normals point opposite the winding: flip them to match.
            for (let i = 0; i < normal.count; i++) {
                normal.setXYZ(
                    i,
                    -normal.getX(i),
                    -normal.getY(i),
                    -normal.getZ(i)
                );
            }
            normal.needsUpdate = true;

            child.userData.flippedNormals = true;
            if (child.name) {
                flippedNames.add(normalizePreviewName(child.name));
            }
            if (child.parent && child.parent.name) {
                flippedNames.add(normalizePreviewName(child.parent.name));
            }
        }
    });

    return flippedNames;
}

function loadModel(userId = null, bustCache = false) {

    const loadToken = ++modelLoadToken;
    modelReady = false;
    refreshDownloadReadyState();
    const cacheBustVersion = bustCache ? String(Date.now()) : "";
    const cacheBust = bustCache ? `?v=${cacheBustVersion}` : "";

    const assetPath = userId
        ? `${BACKEND_URL}/assets/${encodeURIComponent(userId)}/`
        : `${BACKEND_URL}/assets/`;

    setStatus("statusLoadingMaterial");

    const mtlLoader = new MTLLoader();

    mtlLoader.setPath(assetPath);

    // On reload, rewrite MTL texture references with a version query so the
    // freshly downloaded textures are used instead of a stale cached copy.
    if (bustCache) {
        const manager = new THREE.LoadingManager();
        manager.setURLModifier((url) => {
            const clean = url.split("#")[0];
            if (/\.(png|jpe?g|webp|gif|bmp|tga)$/i.test(clean)) {
                return clean + (clean.includes("?") ? "&" : "?") + "v=" + cacheBustVersion;
            }
            return url;
        });
        mtlLoader.manager = manager;
    }

    mtlLoader.load(
        "avatar.mtl" + cacheBust,

        materials => {

            if (loadToken !== modelLoadToken) {
                disposeMaterialCreator(materials);
                return;
            }

            materials.preload();

            materials.materials = materials.materials || {};
            Object.values(materials.materials).forEach((material) => {
                if (!material) return;

                material.side = THREE.DoubleSide;

                // Fix transparency: MTL "d" / "Tr" can force transparent:true
                // Keep opaque unless explicitly set in MTL
                if (material.transparent && material.opacity === 1) {
                    material.transparent = false;
                }

                // Ensure base color is white so MTL tint doesn't discolor textures (blue torso, etc.)
                material.color.setHex(0xffffff);

                // Default PBR values so legs don't go black in shadow
                material.roughness = material.roughness !== undefined ? material.roughness : 0.6;
                material.metalness = material.metalness !== undefined ? material.metalness : 0.05;

                // Fix texture color space (sRGB for diffuse/albedo maps)
                if (material.map) {
                    material.map.colorSpace = THREE.SRGBColorSpace;
                    material.map.needsUpdate = true;
                }
                if (material.aoMap) {
                    material.aoMap.colorSpace = THREE.SRGBColorSpace;
                    material.aoMap.needsUpdate = true;
                }
                if (material.emissiveMap) {
                    material.emissiveMap.colorSpace = THREE.SRGBColorSpace;
                    material.emissiveMap.needsUpdate = true;
                }
                if (material.specularMap) {
                    material.specularMap.colorSpace = THREE.SRGBColorSpace;
                    material.specularMap.needsUpdate = true;
                }
                if (material.alphaMap) {
                    material.alphaMap.colorSpace = THREE.SRGBColorSpace;
                    material.alphaMap.needsUpdate = true;
                }

                material.needsUpdate = true;
            });

            const objLoader = new OBJLoader();

            objLoader.setMaterials(materials);

            objLoader.setPath(assetPath);

            setStatus("statusLoadingModel");

            objLoader.load(
                "avatar.obj" + cacheBust,

                object => {

                    if (loadToken !== modelLoadToken) {
                        disposeObject(object);
                        disposeMaterialCreator(materials);
                        return;
                    }

                    if (currentModel) {
                        scene.remove(currentModel);
                        disposeObject(currentModel);
                        currentModel = null;
                    }

                    // Support inside-out / inverted accessories: double-side
                    // all materials and fix normals that oppose the winding.
                    currentFlippedNormals = prepareModel(object);

                    currentModel = object;

                    scene.add(object);
                    applyBackfaceCulling(backfaceCullingEnabled);
                    updateViewerDiagnostics();
                    if (currentGroups) {
                        renderExplorer();
                    }

                    const box = new THREE.Box3()
                        .setFromObject(object);

                    const center = box.getCenter(
                        new THREE.Vector3()
                    );

                    const size = box.getSize(
                        new THREE.Vector3()
                    );

                    object.position.sub(center);

                    const maxSize = Math.max(
                        size.x,
                        size.y,
                        size.z
                    );

                    // Frame at the model's torso height with the default
                    // 3/4 preset; the grid sits at the model's feet.
                    currentFraming = {
                        distance: maxSize * 2.5,
                        target: [0, size.y * 0.1, 0]
                    };
                    gridHelper.position.y = -size.y / 2;
                    updateBoundingBoxHelper();
                    applyCameraPreset("threequarter");

                    setStatus("statusLoaded");
                    modelReady = true;
                    refreshControls();

                },

                undefined,

                error => {

                    disposeMaterialCreator(materials);

                    if (loadToken !== modelLoadToken) {
                        return;
                    }

                    console.error(error);

                    modelReady = false;
                    refreshControls();

                    setStatus(userId ? "statusLoadObjFailed" : "statusNoLocalModel");

                }
            );

        },

        undefined,

        error => {

            if (loadToken !== modelLoadToken) {
                return;
            }

            console.error(error);

            modelReady = false;
            refreshControls();

            setStatus(userId ? "statusLoadMtlFailed" : "statusNoLocalModel");

        }
    );

}



function clearPreview() {

    // Invalidate in-flight model/explorer requests and release their GPU
    // resources instead of just detaching the object from the scene.
    operationToken += 1;
    modelLoadToken += 1;
    explorerLoadToken += 1;
    // Cancel any in-flight export so a cleared/new search cannot keep
    // downloading or generate a file for stale identity state.
    convertAbort = newAbort(convertAbort);

    if (currentModel) {

        scene.remove(currentModel);

        disposeObject(currentModel);

        currentModel = null;

    }

    currentFlippedNormals = new Set();
    updateViewerDiagnostics();

    currentFraming = { distance: 12, target: [0, 0, 0] };
    gridHelper.position.y = 0;
    clearHighlight();
    updateBoundingBoxHelper();
    applyCameraPreset("threequarter");

    renderer.render(scene, camera);

    currentUserId = null;

    currentAccountUserId = null;

    currentRigType = null;

    currentCompatibility = null;

    currentAssetFiles = null;
    currentHeadshotUrl = null;

    currentUsername = null;

    accountInfo.style.display = "none";

    modelReady = false;

    buildExplorer(null);

    refreshControls();

}

function setAccountAvatarType(rigType, compatibility) {
    currentRigType = rigType || null;
    currentCompatibility = compatibility || null;

    // Layered clothing (jackets/trousers) should bend with the body by
    // default: auto-check "Bend accessories" for such avatars. This only
    // sets the initial state per loaded avatar; the user can uncheck it,
    // and the backend also auto-enables it when no explicit value is sent.
    const hasLayered = compatibilityHasLayeredClothing(currentCompatibility);
    const bendHintEl = document.getElementById("bendAutoHint");
    if (bendHintEl) {
        bendHintEl.hidden = !hasLayered;
    }
    const bendAccessoriesEl = document.getElementById("bendAccessories");
    // "Bend accessories by default (All type)" preference auto-checks the
    // control for every avatar, not just layered-clothing ones.
    let bendAllByDefault = false;
    try {
        const raw = localStorage.getItem("aae_prefs");
        if (raw) {
            const parsed = JSON.parse(raw);
            bendAllByDefault = parsed.bendAllByDefault === true || parsed.bendAllByDefault === "true";
        }
    } catch { /* ignore */ }
    // Reset per avatar: preference OR layered clothing decides the initial
    // state, so a previous layered avatar cannot leave the box stuck on.
    const bendDefault = bendAllByDefault || hasLayered;
    if (bendAccessoriesEl) {
        const wasChecked = bendAccessoriesEl.checked;
        bendAccessoriesEl.checked = bendDefault;
        if (!bendAllByDefault && hasLayered && !wasChecked) {
            showToast("info", t("toastLayeredAuto"));
        }
    }

    const el = document.getElementById("accountAvatarType");
    if (el) {
        el.textContent = currentRigType || t("avatarTypeUnknown");

        // compatibilityBadge() returns null when no report is available
        // (e.g. an older backend). appendChild(null) would throw and abort the
        // whole search, so only append when a node was produced.
        const badge = compatibilityBadge(currentCompatibility);
        if (badge) {
            el.appendChild(badge);
        }
    }

    updateOptionVisibility();
}

// Rebuild the account panel from state so it can follow language changes and
// version-skewed backends without duplicating translation strings.
function renderAccountInfo() {
    const userId = currentAccountUserId || currentUserId;

    if (!userId) {
        accountInfo.style.display = "none";
        accountInfo.innerHTML = "";
        return;
    }

    const displayName = currentDisplayName || currentUsername || "Roblox";
    const safeDisplay = escapeHTML(displayName);
    const safeUsername = currentUsername ? escapeHTML(currentUsername) : "";

    accountInfo.innerHTML = `
        <div class="account-title"><strong>${escapeHTML(t("accountInfoTitle"))}</strong></div>
        <div class="account-row">
            <span class="account-label">${escapeHTML(t("userLabel"))}:</span>
            <span class="account-value">${safeDisplay}${safeUsername ? ` (@${safeUsername})` : ""}</span>
        </div>
        <div class="account-row">
            <span class="account-label">${escapeHTML(t("userIdLabel"))}:</span>
            <span class="account-value">${escapeHTML(String(userId))}</span>
        </div>
        <div class="account-row account-type-row">
            <span class="account-label">${escapeHTML(t("avatarTypeLabel"))}:</span>
            <span id="accountAvatarType" class="account-value">${escapeHTML(t("avatarTypeUnknown"))}</span>
        </div>
    `;
    accountInfo.style.display = "block";

    setAccountAvatarType(currentRigType, currentCompatibility);
}

// Small inline badge summarising how completely the avatar's body was matched
// (compatible / partial / incompatible). Returns null when there's nothing to
// show.
function compatibilityBadge(compatibility) {
    if (!compatibility || !compatibility.status) {
        return null;
    }

    const badge = document.createElement("span");
    badge.className = `compat-badge compat-${compatibility.status}`;

    const statusKey = {
        compatible: "compatCompatible",
        partial: "compatPartial",
        incompatible: "compatIncompatible"
    }[compatibility.status] || "compatUnknown";

    let label = t(statusKey);
    if (compatibility.status === "partial" &&
        typeof compatibility.matched === "number" &&
        typeof compatibility.expected === "number") {
        label += ` (${compatibility.matched}/${compatibility.expected})`;
    }

    badge.textContent = label;
    badge.title = compatibility.status === "partial" && Array.isArray(compatibility.missing)
        ? `${t("compatMissing")}: ${compatibility.missing.join(", ")}`
        : "";

    return badge;
}


// Model explorer sidebar

function formatSize(bytes) {
    if (!bytes || bytes < 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function setExplorerSize(bytes) {
    const sizeEl = document.getElementById("explorerSize");
    if (sizeEl) sizeEl.textContent = formatSize(bytes);
}

let currentGroups = null;
let currentBones = null;

// Opt-in, read-only diagnostics for integration tests. Disabled unless the
// page is opened with ?debug=1; exposes no credentials or remote data.
if (new URLSearchParams(location.search).has("debug")) {
    Object.defineProperty(window, "__AAE_DEBUG__", {
        configurable: true,
        value: {
            state: () => ({
                userId: currentUserId,
                accountUserId: currentAccountUserId,
                modelLoaded: Boolean(currentModel),
                modelChildren: currentModel ? currentModel.children.length : 0,
                rigType: currentRigType,
                groupCount: Array.isArray(currentGroups) ? currentGroups.length : 0,
                flippedNormalMeshes: currentFlippedNormals.size,
                backfaceCulling: backfaceCullingEnabled,
                boundingBox: Boolean(boundingBoxHelper),
                highlight: Boolean(highlightHelper),
                sceneChildren: scene.children.length,
                sceneBackground: scene.background ? `#${scene.background.getHexString()}` : null,
                gridCenter: viewerGridCenter,
                gridColor: viewerGridColor,
                gridOpacity: viewerGridOpacity
            }),
            memory: () => ({
                geometries: renderer.info.memory.geometries,
                textures: renderer.info.memory.textures
            }),
            lights: () => scene.children
                .filter((child) => child.isLight)
                .map((lightSource) => ({
                    type: lightSource.type,
                    intensity: lightSource.intensity,
                    color: lightSource.color
                        ? `#${lightSource.color.getHexString()}`
                        : null,
                    visible: lightSource.visible,
                    position: lightSource.position
                        ? [lightSource.position.x, lightSource.position.y, lightSource.position.z]
                        : null
                })),
            materials: () => {
                const found = [];
                const seen = new Set();
                if (currentModel) {
                    currentModel.traverse((child) => {
                        if (!child.isMesh) {
                            return;
                        }
                        const list = Array.isArray(child.material)
                            ? child.material
                            : [child.material];
                        for (const material of list) {
                            if (!material || seen.has(material.uuid)) {
                                continue;
                            }
                            seen.add(material.uuid);
                            found.push({
                                type: material.type,
                                color: material.color
                                    ? `#${material.color.getHexString()}`
                                    : null,
                                map: Boolean(material.map),
                                mapHasImage: Boolean(material.map && material.map.image),
                                mapComplete: Boolean(
                                    material.map && material.map.image && material.map.image.complete
                                ),
                                mapColorSpace: material.map && material.map.colorSpace
                                    ? material.map.colorSpace
                                    : null,
                                side: material.side,
                                transparent: Boolean(material.transparent),
                                opacity: material.opacity,
                                vertexColors: Boolean(material.vertexColors)
                            });
                        }
                    });
                }
                return found;
            },
            renderer: () => ({
                toneMapping: renderer.toneMapping,
                toneMappingExposure: renderer.toneMappingExposure,
                outputColorSpace: renderer.outputColorSpace,
                environment: scene.environment ? true : false
            })
        }
    });
}

// Preferred top-to-bottom ordering for body parts in the Player section.
const PART_ORDER = {
    R6: ["Head", "Torso", "Left Arm", "Right Arm", "Left Leg", "Right Leg"],
    R15: [
        "Head", "UpperTorso", "LowerTorso",
        "LeftUpperArm", "LeftLowerArm", "LeftHand",
        "RightUpperArm", "RightLowerArm", "RightHand",
        "LeftUpperLeg", "LeftLowerLeg", "LeftFoot",
        "RightUpperLeg", "RightLowerLeg", "RightFoot"
    ]
};

function partOrderIndex(rigType, part) {
    const order = PART_ORDER[rigType] || [];
    const i = order.indexOf(part);
    return i === -1 ? order.length + 1 : i;
}

// Mesh subdivision refines the body (Head and Handle* excluded); each level
// roughly quadruples the vertex count. Simulates the displayed amount.
function simulatedVertices(group) {
    if (!group || group.type !== "player") {
        return group ? group.vertices : 0;
    }
    if (group.part === "Head") {
        return group.vertices;
    }
    const level = Number((document.getElementById("meshQuality") || {}).value) || 0;
    if (level <= 0) {
        return group.vertices;
    }
    return Math.round(group.vertices * Math.pow(4, level));
}

function buildRigTree(bones) {
    const names = new Set(bones.map((b) => b.name));
    const childrenOf = new Map();
    for (const b of bones) {
        const key = b.parent && names.has(b.parent) ? b.parent : null;
        if (!childrenOf.has(key)) childrenOf.set(key, []);
        childrenOf.get(key).push(b.name);
    }
    const lines = [];
    const walk = (parentName, depth) => {
        for (const name of childrenOf.get(parentName) || []) {
            lines.push({ name, depth });
            walk(name, depth + 1);
        }
    };
    for (const name of childrenOf.get(null) || []) {
        lines.push({ name, depth: 0 });
        walk(name, 1);
    }
    return lines;
}

// --- Explorer <-> preview linking: visibility toggles + click highlight ---
let highlightHelper = null;

function clearHighlight() {
    if (highlightHelper) {
        disposeHelper(highlightHelper);
        highlightHelper = null;
    }
    document.querySelectorAll(".explorer-node.is-selected")
        .forEach((el) => el.classList.remove("is-selected"));
}

function findPreviewObject(targetName) {
    if (!currentModel || !targetName) {
        return null;
    }
    const wanted = normalizePreviewName(targetName);
    let match = null;
    currentModel.traverse((obj) => {
        if (match || !obj.name) return;
        if (obj.name === targetName || normalizePreviewName(obj.name) === wanted) {
            match = obj;
        }
    });
    return match;
}

function selectPreviewObject(rowEl, targetName) {
    clearHighlight();
    const target = findPreviewObject(targetName);
    if (!target) {
        return;
    }
    highlightHelper = new THREE.BoxHelper(
        target,
        new THREE.Color(viewerHighlightColor).getHex()
    );
    scene.add(highlightHelper);
    if (rowEl) rowEl.classList.add("is-selected");
}

function wireExplorerInteractions(treeEl) {
    if (!treeEl || treeEl.dataset.wired) {
        return;
    }
    treeEl.dataset.wired = "1";
    const activate = (event) => {
        const eye = event.target.closest("[data-eye-target]");
        if (eye) {
            const obj = findPreviewObject(eye.dataset.eyeTarget);
            if (obj) {
                obj.visible = !obj.visible;
                eye.classList.toggle("is-off", !obj.visible);
            }
            return;
        }
        const row = event.target.closest("[data-preview-target]");
        if (row) {
            selectPreviewObject(row, row.dataset.previewTarget);
        }
    };
    treeEl.addEventListener("click", activate);
    treeEl.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
            activate(event);
        }
    });
}

function renderExplorer() {
    const treeEl = document.getElementById("explorerTree");
    const countEl = document.getElementById("explorerCount");

    if (!currentGroups || !currentGroups.length) {
        treeEl.innerHTML = `<div class="explorer-empty">${t("explorerEmpty")}</div>`;
        if (countEl) countEl.textContent = "";
        return;
    }

    const groups = currentGroups;
    const playerGroups = groups.filter((g) => g.type === "player");
    const handleGroups = groups.filter((g) => g.type === "handle");
    const otherGroups = groups.filter((g) => g.type === "other");

    const flippedWarning = (group) => {
        if (!currentFlippedNormals.size) {
            return null;
        }
        const names = [group.name, group.part]
            .filter(Boolean)
            .map(normalizePreviewName);
        return names.some((name) => currentFlippedNormals.has(name))
            ? t("explorerFlippedNormals")
            : null;
    };

    const handlesByPart = new Map();
    for (const h of handleGroups) {
        const key = h.part || "__none__";
        if (!handlesByPart.has(key)) handlesByPart.set(key, []);
        handlesByPart.get(key).push(h);
    }

    const primaryPlayers = playerGroups.filter((g) => !g.extraPart);
    const extraPlayers = playerGroups.filter((g) => g.extraPart && !g.part);
    const extrasByPart = new Map();
    for (const g of extraPlayers) {
        if (!extrasByPart.has(g.extraPart)) extrasByPart.set(g.extraPart, []);
        extrasByPart.get(g.extraPart).push(g);
    }

    const sortedPlayers = [...primaryPlayers].sort(
        (a, b) => partOrderIndex(currentRigType, a.part || a.name)
            - partOrderIndex(currentRigType, b.part || b.name)
    );

    let html = "";

    const totalParts = playerGroups.length + handleGroups.length + otherGroups.length;
    html += `<div class="explorer-section-label">${t("explorerSectionPlayer")} (${totalParts})</div>`;

    const usedHandles = new Set();
    const usedExtras = new Set();
    for (let i = 0; i < sortedPlayers.length; i++) {
        const g = sortedPlayers[i];
        const label = g.part || g.name;
        const isLastPlayer = i === sortedPlayers.length - 1;
        const extras = extrasByPart.get(g.part) || extrasByPart.get(g.name) || [];
        const handles = handlesByPart.get(g.part) || handlesByPart.get(g.name) || [];
        const hasChildren = extras.length > 0 || handles.length > 0;
        html += explorerNode(
            label,
            `${simulatedVertices(g)} v`,
            "player",
            0,
            flippedWarning(g),
            g.name,
            isLastPlayer && !hasChildren
        );

        for (let j = 0; j < extras.length; j++) {
            const extra = extras[j];
            usedExtras.add(extra.name);
            const isLastExtra = j === extras.length - 1 && handles.length === 0;
            html += explorerNode(
                extra.name,
                `${extra.vertices} v · ${t("explorerExtra")}`,
                "extra",
                1,
                flippedWarning(extra),
                extra.name,
                isLastExtra
            );
        }

        for (let j = 0; j < handles.length; j++) {
            const h = handles[j];
            usedHandles.add(h.name);
            const isLastHandle = j === handles.length - 1 && isLastPlayer;
            html += explorerNode(
                h.baseName || h.name || "Handle",
                `${h.vertices} v`,
                "handle",
                1,
                flippedWarning(h),
                h.name,
                isLastHandle
            );
        }
    }

    for (let i = 0; i < handleGroups.length; i++) {
        const h = handleGroups[i];
        if (usedHandles.has(h.name)) continue;
        const isLastHandle = i === handleGroups.length - 1;
        html += explorerNode(
            h.baseName || h.name || "Handle",
            `${h.vertices} v`,
            "handle",
            0,
            flippedWarning(h),
            h.name,
            isLastHandle
        );
    }

    for (let i = 0; i < extraPlayers.length; i++) {
        const g = extraPlayers[i];
        if (usedExtras.has(g.name)) continue;
        const isLastExtra = i === extraPlayers.length - 1;
        html += explorerNode(
            g.name,
            `${g.vertices} v · ${t("explorerExtra")}`,
            "extra",
            0,
            flippedWarning(g),
            g.name,
            isLastExtra
        );
    }

    for (let i = 0; i < otherGroups.length; i++) {
        const g = otherGroups[i];
        const isLastOther = i === otherGroups.length - 1;
        html += explorerNode(
            g.name,
            `${g.vertices} v`,
            "other",
            0,
            flippedWarning(g),
            g.name,
            isLastOther
        );
    }

    const autoRigEl = document.getElementById("autoRig");
    if (autoRigEl && autoRigEl.checked && Array.isArray(currentBones) && currentBones.length) {
        html += `<div class="explorer-section-label">${t("explorerSectionRig")} (${currentBones.length})</div>`;
        const rigLines = buildRigTree(currentBones);
        // Mark the last node at each depth so CSS trunk lines stop correctly.
        const lastIdxByDepth = new Map();
        for (let i = 0; i < rigLines.length; i++) {
            const d = rigLines[i].depth;
            lastIdxByDepth.set(d, i);
        }
        for (let i = 0; i < rigLines.length; i++) {
            const line = rigLines[i];
            const isLast = i === lastIdxByDepth.get(line.depth);
            html += explorerNode(line.name, null, "bone", line.depth, null, null, isLast);
        }
    }

    treeEl.innerHTML = html || `<div class="explorer-empty">${t("explorerEmpty")}</div>`;
    wireExplorerInteractions(treeEl);
    if (countEl) countEl.textContent = `${groups.length}`;
}

// Add the extra R6 bones (waist, elbows, knees, feet) client-side so the Rig
// tree updates even if the backend hasn't been restarted with the newer code.
function bonesWithMoreJoints(bones, rigType) {
    if (!Array.isArray(bones) || rigType !== "R6") {
        return bones;
    }

    const names = new Set(bones.map((b) => b.name));
    const reparent = {};
    const extra = [];

    const add = (name, parent) => {
        if (names.has(name)) return;
        names.add(name);
        extra.push({ name, parent });
    };

    add("Waist", "HumanoidRootPart");
    reparent.Torso = "Waist";

    add("Left LowerArm", "Left Arm");
    reparent["Left Hand"] = "Left LowerArm";

    add("Right LowerArm", "Right Arm");
    reparent["Right Hand"] = "Right LowerArm";

    add("Left LowerLeg", "Left Leg");
    add("Left Foot", "Left LowerLeg");

    add("Right LowerLeg", "Right Leg");
    add("Right Foot", "Right LowerLeg");

    const result = bones.map((b) =>
        reparent[b.name] ? { name: b.name, parent: reparent[b.name] } : b
    );

    // Prepend the extra bones to keep the natural top-down order.
    return extra.concat(result);
}

async function buildExplorer(userId) {

    const treeEl = document.getElementById("explorerTree");

    const countEl = document.getElementById("explorerCount");

    if (!userId) {

        currentGroups = null;
        currentBones = null;

        treeEl.innerHTML = `<div class="explorer-empty">${t("explorerEmpty")}</div>`;

        countEl.textContent = "";

        setExplorerSize(null);

        return;

    }

    const requestToken = ++explorerLoadToken;
    // A new explorer request supersedes any in-flight parts lookup.
    partsAbort = newAbort(partsAbort);
    let groups = null;
    let bones = null;
    let compatibility = null;

    // Try the backend part-mapping endpoint first (gives body-part names + bones).
    try {

        const moreJointsEl = document.getElementById("moreJoints");
        const moreJoints = !!(moreJointsEl && moreJointsEl.checked);
        const rigVersionEl = document.getElementById("rigVersion");
        const rigVersion = rigVersionEl ? rigVersionEl.value : "classic";
        const partsUrl =
            `${BACKEND_URL}/api/roblox/parts/${encodeURIComponent(userId)}` +
            (moreJoints ? "?moreJoints=1" : "") +
            (rigVersion && rigVersion !== "classic" ? (moreJoints ? "&" : "?") + "rigVersion=" + rigVersion : "");

        const resp = await apiFetch(

            partsUrl,

            { headers: acceptLanguageHeaders(), timeoutMs: 30000, signal: partsAbort.signal }

        );

        if (resp.ok) {

            const data = await resp.json();

            // Do not let a superseded explorer request update the account
            // badge/rig state before the final token check below.
            if (requestToken !== explorerLoadToken) {
                return;
            }

            if (data.success && Array.isArray(data.groups)) {

                groups = data.groups;
                if (Array.isArray(data.bones)) {
                    bones = moreJoints
                        ? bonesWithMoreJoints(data.bones, data.rigType)
                        : data.bones;
                }
                compatibility = data.compatibility || null;
                // Keep the account badge in sync with the authoritative
                // detected rig type and compatibility from the backend.
                if (data.rigType || compatibility) {
                    setAccountAvatarType(data.rigType, compatibility);
                }

            }

        }

    } catch (e) {

        if (!(e && e.code === "ECANCELLED")) {
            console.warn("Parts endpoint failed, falling back to client-side parse", e);
        }

    }

    if (requestToken !== explorerLoadToken) {
        return;
    }

    // Fallback: parse the OBJ client-side (group names only, no body-part mapping).
    if (!groups) {

        try {

            const assetPath = `${BACKEND_URL}/assets/${encodeURIComponent(userId)}/`;

            const response = await apiFetch(assetPath + "avatar.obj", {
                timeoutMs: 60000,
                signal: partsAbort.signal
            });

            if (!response.ok) throw new Error("Failed to fetch OBJ");

            const text = await response.text();

            const parsed = {};

            let currentGroup = null;

            for (const raw of text.split(/\r?\n/)) {

                const line = raw.trim();

                if (line.startsWith("g ")) {

                    currentGroup = line.slice(2).trim() || null;

                    if (currentGroup && !parsed[currentGroup]) {

                        parsed[currentGroup] = { faces: 0, vertices: new Set() };

                    }

                } else if (line.startsWith("f ") && currentGroup) {

                    parsed[currentGroup].faces++;

                    const parts = line.split(/\s+/);

                    for (let i = 1; i < parts.length; i++) {

                        const v = parts[i].split("/")[0];

                        if (v) parsed[currentGroup].vertices.add(parseInt(v, 10));

                    }

                }

            }

            groups = Object.keys(parsed)

                .filter(n => parsed[n].faces > 0)

                .map(name => {

                    const type = name.startsWith("Player") ? "player"

                        : name.startsWith("Handle") ? "handle" : "other";

                    return { name, vertices: parsed[name].vertices.size, faces: parsed[name].faces, type, part: null };

                });

        } catch (e) {

            if (e && e.code === "ECANCELLED") {
                return;
            }
            console.error(e);

            groups = [];

        }

    }

    // A newer search/clear has superseded this response.
    if (requestToken !== explorerLoadToken) {
        return;
    }

    currentGroups = groups;
    currentBones = bones;

    renderExplorer();

}



searchButton.addEventListener(
    "click",
    async () => {

        const username = searchInput.value.trim();

        if (!username) {

            setStatus("errorEmptyUsername");

            return;

        }

        clearPreview();
        currentHeadshotUrl = null;

        const requestToken = ++operationToken;
        // A new search supersedes any in-flight user lookup, download, and export.
        userAbort = newAbort(userAbort);
        downloadAbort = newAbort(downloadAbort);
        convertAbort = newAbort(convertAbort);
        searchButton.disabled = true;

        searchButton.textContent = t("searchButtonSearching");

        accountInfo.style.display = "none";

        try {

            setStatus("statusSearching");

            const userResponse = await apiFetch(
                BACKEND_URL + "/api/roblox/user",
                {
                    method: "POST",
                    headers: apiHeaders(),
                    timeoutMs: 30000,
                    signal: userAbort.signal,
                    body: JSON.stringify({
                        username: username
                    })
                }
            );

            const userResult = await userResponse.json();

            if (requestToken !== operationToken) {
                return;
            }

            if (!userResponse.ok || !userResult.success) {
                throw new Error(
                    userResult.message ||
                    t("errorNotFound")
                );
            }

            const user = userResult.user;
            currentDisplayName = user.displayName || user.username;
            currentUsername = user.username || null;
            currentAccountUserId = user.id;
            currentRigType = null;
            currentCompatibility = null;

            renderAccountInfo();

            // The download endpoint performs the metadata lookup itself, so
            // the extra /avatar round-trip (and its retries) is redundant.
            setStatus("statusDownloadAssets");

            const downloadResponse = await apiFetch(
                BACKEND_URL +
                "/api/roblox/download/" +
                encodeURIComponent(user.id),
                { headers: acceptLanguageHeaders(), timeoutMs: 300000, signal: downloadAbort.signal }
            );

            const downloadResult = await downloadResponse.json();

            if (requestToken !== operationToken) {
                return;
            }

            if (!downloadResponse.ok || !downloadResult.success) {
                throw new Error(
                    downloadResult.message ||
                    t("errorDownloadAssets")
                );
            }

            currentUserId = user.id;
            currentUsername = user.username || null;

            setAccountAvatarType(downloadResult.rigType, downloadResult.compatibility);

            currentAssetFiles = Array.isArray(downloadResult.files)
                ? downloadResult.files
                : null;

            setStatus("statusDownloaded");

            setExplorerSize(downloadResult.totalSize);

            // Avatar now exists (Reload enabled); Download waits for the model.
            refreshControls();

            loadModel(currentUserId);

            buildExplorer(currentUserId);

        } catch (error) {

            if (requestToken === operationToken) {
                if (error && error.code === "ECANCELLED") {
                    return;
                }
                console.error(error);
                setStatusError(error);
            }

        } finally {

            if (requestToken === operationToken) {
                searchButton.disabled = false;
                searchButton.textContent = t("searchButton");
                refreshControls();
            }

        }

    }
);



searchForm.addEventListener("submit", (event) => {

    event.preventDefault();

    searchButton.click();

});



// ===== User Lookup view =====
const lookupForm = document.getElementById("lookupForm");
const lookupInput = document.getElementById("lookupInput");
const lookupButton = document.getElementById("lookupButton");
const lookupStateEl = document.getElementById("lookupState");
const lookupProfileEl = document.getElementById("lookupProfile");

let activateView = () => {};
let lookupAbort = null;
let lookupSeq = 0;
let lookupViewState = { kind: "empty", key: null };
let currentLookupProfile = null;
let lookupCopyTimer = null;

function makeLookupEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) {
        el.className = className;
    }
    if (text !== undefined && text !== null) {
        el.textContent = String(text);
    }
    return el;
}

function renderLookupLoading() {
    lookupStateEl.setAttribute("aria-busy", "true");
    lookupStateEl.replaceChildren();

    const skeleton = makeLookupEl("div", "lookup-skeleton");
    skeleton.setAttribute("role", "status");
    skeleton.setAttribute("aria-label", t("lookupLoading"));
    skeleton.append(makeLookupEl("div", "lookup-skeleton-avatar"));

    const lines = makeLookupEl("div", "lookup-skeleton-lines");
    lines.append(makeLookupEl("div", "lookup-skeleton-line"));
    lines.append(makeLookupEl("div", "lookup-skeleton-line medium"));
    lines.append(makeLookupEl("div", "lookup-skeleton-line short"));
    skeleton.append(lines);

    lookupStateEl.append(skeleton);
    lookupStateEl.append(makeLookupEl("p", "lookup-loading-text", t("lookupLoading")));
}

function renderLookupView() {
    if (lookupViewState.kind === "profile" && currentLookupProfile) {
        lookupStateEl.hidden = true;
        lookupStateEl.setAttribute("aria-busy", "false");
        lookupProfileEl.hidden = false;
        renderLookupProfile(currentLookupProfile);
        return;
    }

    lookupProfileEl.hidden = true;
    lookupProfileEl.replaceChildren();
    lookupStateEl.hidden = false;

    if (lookupViewState.kind === "loading") {
        renderLookupLoading();
        return;
    }

    lookupStateEl.setAttribute("aria-busy", "false");
    lookupStateEl.replaceChildren();

    if (lookupViewState.kind === "error") {
        const message = t(lookupViewState.key || "lookupError");
        lookupStateEl.append(makeLookupEl("div", "lookup-error", message));
        return;
    }

    lookupStateEl.append(makeLookupEl("div", "lookup-empty", t("lookupEmptyState")));
}

function copyLookupUserId(id, button) {
    const text = String(id);
    const showCopied = () => {
        if (!button || !button.isConnected) {
            return;
        }
        if (lookupCopyTimer) {
            clearTimeout(lookupCopyTimer);
        }
        button.textContent = t("lookupCopied");
        button.classList.add("is-copied");
        lookupCopyTimer = setTimeout(() => {
            lookupCopyTimer = null;
            if (button.isConnected) {
                button.textContent = `${t("lookupUserIdLabel")}: ${text}`;
                button.classList.remove("is-copied");
            }
        }, 1500);
    };

    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            navigator.clipboard.writeText(text).then(showCopied, () => {
                showCopied();
            });
            return;
        }
    } catch {
        // fall through to the textarea fallback
    }

    try {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        textarea.remove();
    } catch {
        // best effort; still show the brief Copied feedback
    }
    showCopied();
}

function openProfileInExporter(profile) {
    if (!profile) {
        return;
    }
    const query = profile.name || (profile.id !== undefined && profile.id !== null
        ? String(profile.id)
        : "");
    if (!query) {
        return;
    }
    activateView("exporter");
    searchInput.value = query;
    // Allow a fresh search even if a previous exporter lookup was in-flight;
    // the search handler aborts/supersedes the old operation.
    searchButton.disabled = false;
    searchButton.click();
}

function renderLookupEquippedCard(profile) {
    const equipped = profile.equipped;
    const avatarType = profile.avatarType === "R6" || profile.avatarType === "R15"
        ? profile.avatarType
        : null;
    const card = makeLookupEl("section", "lookup-card lookup-equipped-card");

    const header = makeLookupEl("div", "lookup-equipped-header");
    const titleRow = makeLookupEl("div", "lookup-equipped-title-row");
    const countText = equipped === null || equipped === undefined
        ? "—"
        : Array.isArray(equipped) ? String(equipped.length) : "—";
    titleRow.append(makeLookupEl(
        "h3",
        "lookup-card-title",
        t("lookupEquippedCount", { count: countText })
    ));
    if (avatarType) {
        titleRow.append(makeLookupEl("span", "lookup-avatar-type-pill", avatarType));
    }
    header.append(titleRow);
    card.append(header);

    if (equipped === null || equipped === undefined) {
        card.append(makeLookupEl("div", "lookup-equipped-empty", t("lookupEquippedUnavailable")));
        return card;
    }

    if (!Array.isArray(equipped) || equipped.length === 0) {
        card.append(makeLookupEl("div", "lookup-equipped-empty", t("lookupEquippedEmpty")));
        return card;
    }

    let filterInput = null;
    if (equipped.length > 8) {
        const filterWrap = makeLookupEl("div", "lookup-equipped-filter");
        filterInput = document.createElement("input");
        filterInput.type = "search";
        filterInput.id = "lookupEquippedFilter";
        filterInput.placeholder = t("lookupEquippedFilterPlaceholder");
        filterInput.setAttribute("aria-label", t("lookupEquippedFilterPlaceholder"));
        filterInput.autocomplete = "off";
        filterWrap.append(filterInput);
        card.append(filterWrap);
    }

    const grid = makeLookupEl("div", "lookup-equipped-grid");
    grid.id = "lookupEquippedGrid";

    const renderTiles = (query = "") => {
        grid.replaceChildren();
        const filtered = filterEquipped(equipped, query);
        if (!filtered.length) {
            grid.append(makeLookupEl(
                "div",
                "lookup-equipped-empty lookup-equipped-no-matches",
                t("lookupEquippedNoMatches")
            ));
            return;
        }

        for (const item of filtered) {
            if (!item || typeof item !== "object") {
                continue;
            }

            const catalogUrl = catalogItemUrl(item.id);
            const tile = makeLookupEl(catalogUrl ? "a" : "div", "lookup-item-tile");
            if (catalogUrl) {
                tile.href = catalogUrl;
                tile.target = "_blank";
                tile.rel = "noopener noreferrer";
            }
            if (isValidAssetId(item.id)) {
                tile.dataset.assetId = String(item.id);
            }

            const thumb = makeLookupEl("div", "lookup-item-thumb");
            const fallback = makeLookupEl("div", "lookup-item-fallback");
            fallback.setAttribute("aria-label", t("lookupEquippedNoThumbnail"));
            fallback.title = t("lookupEquippedNoThumbnail");
            const fallbackGlyph = makeLookupEl("span", "lookup-item-fallback-glyph", "▣");
            fallbackGlyph.setAttribute("aria-hidden", "true");
            fallback.append(fallbackGlyph);

            const nameText = typeof item.name === "string" && item.name.trim()
                ? item.name
                : t("lookupEquippedUnknownName");

            if (typeof item.thumbnailUrl === "string" && /^https:\/\//i.test(item.thumbnailUrl)) {
                const img = document.createElement("img");
                img.alt = t("lookupEquippedThumbAlt", { name: nameText });
                img.loading = "lazy";
                img.decoding = "async";
                img.referrerPolicy = "no-referrer";
                img.addEventListener("error", () => {
                    img.remove();
                    if (!thumb.querySelector(".lookup-item-fallback")) {
                        thumb.append(fallback);
                    }
                });
                img.src = item.thumbnailUrl;
                thumb.append(img);
            } else {
                thumb.append(fallback);
            }
            tile.append(thumb);

            const body = makeLookupEl("div", "lookup-item-body");
            const nameEl = makeLookupEl("div", "lookup-item-name", nameText);
            nameEl.title = nameText;
            body.append(nameEl);

            const typeLabel = formatAssetType(item.assetType) || t("lookupAssetTypeUnknown");
            const typePill = makeLookupEl("span", "lookup-item-type", typeLabel);
            typePill.title = typeLabel;
            body.append(typePill);

            tile.append(body);
            grid.append(tile);
        }
    };

    renderTiles("");
    if (filterInput) {
        filterInput.addEventListener("input", () => renderTiles(filterInput.value));
    }
    card.append(grid);
    return card;
}

function renderLookupProfile(profile) {
    if (lookupCopyTimer) {
        clearTimeout(lookupCopyTimer);
        lookupCopyTimer = null;
    }

    lookupProfileEl.replaceChildren();
    if (!profile) {
        return;
    }

    const lang = getCurrentLang();
    const displayName = profile.displayName || profile.name || `#${profile.id}`;
    const username = profile.name ? `@${profile.name}` : `#${profile.id}`;
    const counts = profile.counts && typeof profile.counts === "object" ? profile.counts : {};

    // Header card
    const headerCard = makeLookupEl("section", "lookup-card lookup-header-card");
    const avatarFrame = makeLookupEl("div", "lookup-avatar-frame");
    const monogram = String(displayName).trim().charAt(0).toUpperCase() || "?";
    const fallback = makeLookupEl("div", "lookup-avatar-fallback", monogram);
    fallback.setAttribute("aria-label", t("lookupNoHeadshot"));
    fallback.title = t("lookupNoHeadshot");

    if (typeof profile.headshotUrl === "string" && /^https:\/\//i.test(profile.headshotUrl)) {
        const img = document.createElement("img");
        img.alt = t("lookupAvatarAlt", { name: displayName });
        img.loading = "lazy";
        img.decoding = "async";
        img.referrerPolicy = "no-referrer";
        img.addEventListener("error", () => {
            img.remove();
            if (!avatarFrame.querySelector(".lookup-avatar-fallback")) {
                avatarFrame.append(fallback);
            }
        });
        img.src = profile.headshotUrl;
        avatarFrame.append(img);
    } else {
        avatarFrame.append(fallback);
    }
    headerCard.append(avatarFrame);

    const headerMain = makeLookupEl("div", "lookup-header-main");
    const nameRow = makeLookupEl("div", "lookup-name-row");
    nameRow.append(makeLookupEl("h2", "lookup-display-name", displayName));

    const badges = makeLookupEl("div", "lookup-badges");
    if (profile.hasVerifiedBadge) {
        badges.append(makeLookupEl("span", "lookup-badge lookup-badge-verified", t("lookupVerified")));
    }
    if (profile.isBanned) {
        badges.append(makeLookupEl("span", "lookup-badge lookup-badge-banned", t("lookupBanned")));
    }
    if (badges.childNodes.length) {
        nameRow.append(badges);
    }
    headerMain.append(nameRow);
    headerMain.append(makeLookupEl("div", "lookup-username", username));

    const metaRow = makeLookupEl("div", "lookup-meta-row");
    const copyButton = makeLookupEl("button", "lookup-copy-btn", `${t("lookupUserIdLabel")}: ${profile.id}`);
    copyButton.type = "button";
    copyButton.setAttribute("aria-label", t("lookupCopyId"));
    copyButton.title = t("lookupCopyId");
    copyButton.addEventListener("click", () => copyLookupUserId(profile.id, copyButton));
    metaRow.append(copyButton);

    const openExporterButton = makeLookupEl("button", "lookup-open-exporter", t("lookupOpenInExporter"));
    openExporterButton.type = "button";
    openExporterButton.addEventListener("click", () => openProfileInExporter(profile));
    metaRow.append(openExporterButton);

    const robloxLink = makeLookupEl("a", "lookup-roblox-link", t("lookupOpenRoblox"));
    robloxLink.href = `https://www.roblox.com/users/${encodeURIComponent(String(profile.id))}/profile`;
    robloxLink.target = "_blank";
    robloxLink.rel = "noopener noreferrer";
    metaRow.append(robloxLink);
    headerMain.append(metaRow);
    headerCard.append(headerMain);
    lookupProfileEl.append(headerCard);

    // Stats row
    const statsGrid = makeLookupEl("div", "lookup-stats-grid");
    const stats = [
        { label: "lookupFriends", value: formatProfileCount(counts.friends, lang) },
        { label: "lookupFollowers", value: formatProfileCount(counts.followers, lang) },
        { label: "lookupFollowing", value: formatProfileCount(counts.following, lang) },
        {
            label: "lookupJoined",
            value: formatJoinedDate(profile.created, lang),
            sub: formatAccountAge(profile.created)
        }
    ];
    for (const stat of stats) {
        const tile = makeLookupEl("div", "lookup-stat");
        tile.append(makeLookupEl("span", "lookup-stat-label", t(stat.label)));
        tile.append(makeLookupEl("span", "lookup-stat-value", stat.value));
        if (stat.sub) {
            tile.append(makeLookupEl("span", "lookup-stat-sub", stat.sub));
        }
        statsGrid.append(tile);
    }
    lookupProfileEl.append(statsGrid);

    // Bio card
    const bioCard = makeLookupEl("section", "lookup-card lookup-bio-card");
    bioCard.append(makeLookupEl("h3", "lookup-card-title", t("lookupBio")));
    const hasBio = typeof profile.description === "string" && profile.description.length > 0;
    const bioText = makeLookupEl(
        "p",
        `lookup-bio-text${hasBio ? "" : " lookup-bio-empty"}`,
        hasBio ? profile.description : t("lookupNoBio")
    );
    bioCard.append(bioText);
    lookupProfileEl.append(bioCard);

    // Currently wearing / equipped items card
    lookupProfileEl.append(renderLookupEquippedCard(profile));

    // Groups & roles card
    const groupsCard = makeLookupEl("section", "lookup-card lookup-groups-card");
    const details = document.createElement("details");
    details.open = true;
    details.className = "lookup-groups-details";
    const summary = document.createElement("summary");
    const groups = profile.groups;
    const groupsCount = groups === null || groups === undefined ? "—" : String(groups.length);
    summary.append(makeLookupEl("span", "lookup-card-title", t("lookupGroupsCount", { count: groupsCount })));
    const chevron = makeLookupEl("span", "lookup-groups-chevron", "▸");
    chevron.setAttribute("aria-hidden", "true");
    summary.append(chevron);
    details.append(summary);

    const groupsBody = makeLookupEl("div", "lookup-groups-body");
    if (groups === null || groups === undefined) {
        groupsBody.append(makeLookupEl("div", "lookup-groups-empty", t("lookupGroupsUnavailable")));
    } else if (!Array.isArray(groups) || groups.length === 0) {
        groupsBody.append(makeLookupEl("div", "lookup-groups-empty", t("lookupNoGroups")));
    } else {
        let filterInput = null;
        if (groups.length > 5) {
            const filterWrap = makeLookupEl("div", "lookup-group-filter");
            filterInput = document.createElement("input");
            filterInput.type = "search";
            filterInput.id = "lookupGroupsFilter";
            filterInput.placeholder = t("lookupGroupFilterPlaceholder");
            filterInput.setAttribute("aria-label", t("lookupGroupFilterPlaceholder"));
            filterInput.autocomplete = "off";
            filterWrap.append(filterInput);
            groupsBody.append(filterWrap);
        }

        const list = makeLookupEl("div", "lookup-groups-list");
        list.id = "lookupGroupsList";
        const renderRows = (query = "") => {
            list.replaceChildren();
            const filtered = filterGroups(groups, query);
            if (!filtered.length) {
                list.append(makeLookupEl("div", "lookup-groups-empty", t("lookupNoMatchingGroups")));
                return;
            }
            for (const entry of filtered) {
                if (!entry || typeof entry !== "object") {
                    continue;
                }
                const row = makeLookupEl("div", "lookup-group-row");
                const groupLink = makeLookupEl(
                    "a",
                    "lookup-group-name",
                    entry.name || `#${entry.id}`
                );
                groupLink.href = `https://www.roblox.com/groups/${encodeURIComponent(String(entry.id))}`;
                groupLink.target = "_blank";
                groupLink.rel = "noopener noreferrer";
                row.append(groupLink);

                if (entry.role && entry.role.name) {
                    row.append(makeLookupEl("span", "lookup-group-role", entry.role.name));
                }
                if (entry.role && Number.isFinite(Number(entry.role.rank))) {
                    row.append(makeLookupEl(
                        "span",
                        "lookup-rank-badge",
                        t("lookupRankLabel", { rank: entry.role.rank })
                    ));
                }
                if (
                    entry.memberCount !== null &&
                    entry.memberCount !== undefined &&
                    Number.isFinite(Number(entry.memberCount))
                ) {
                    row.append(makeLookupEl(
                        "span",
                        "lookup-group-members",
                        t("lookupMembersCount", {
                            count: formatProfileCount(entry.memberCount, lang)
                        })
                    ));
                }
                list.append(row);
            }
        };
        renderRows("");
        if (filterInput) {
            filterInput.addEventListener("input", () => renderRows(filterInput.value));
        }
        groupsBody.append(list);
    }
    details.append(groupsBody);
    groupsCard.append(details);
    lookupProfileEl.append(groupsCard);
}

function refreshLookupLanguage() {
    renderLookupView();
}

function setLookupState(nextState) {
    if (nextState.kind !== "profile") {
        currentLookupProfile = null;
    }
    lookupViewState = nextState;
    renderLookupView();
}

function lookupErrorKeyForStatus(status) {
    if (status === 404) {
        return "lookupNotFound";
    }
    if (status === 429) {
        return "lookupRateLimited";
    }
    return "lookupError";
}

async function runUserLookup(rawQuery) {
    const query = String(rawQuery || "").trim();
    if (!query) {
        lookupSeq += 1;
        lookupAbort = newAbort(lookupAbort);
        setLookupState({ kind: "error", key: "lookupEmptyQuery" });
        return;
    }

    const seq = ++lookupSeq;
    lookupAbort = newAbort(lookupAbort);
    const signal = lookupAbort.signal;
    setLookupState({ kind: "loading", key: null });

    try {
        let userId = null;

        if (/^[1-9]\d{0,19}$/.test(query)) {
            userId = query;
        } else {
            const userResponse = await apiFetch(
                BACKEND_URL + "/api/roblox/user",
                {
                    method: "POST",
                    headers: apiHeaders(),
                    timeoutMs: 30000,
                    signal,
                    body: JSON.stringify({ username: query })
                }
            );
            const userResult = await userResponse.json().catch(() => null);

            if (seq !== lookupSeq) {
                return;
            }

            if (!userResponse.ok || !userResult || !userResult.success || !userResult.user) {
                setLookupState({
                    kind: "error",
                    key: lookupErrorKeyForStatus(userResponse.status)
                });
                return;
            }

            userId = userResult.user.id;
        }

        const profileResponse = await apiFetch(
            `${BACKEND_URL}/api/roblox/profile/${encodeURIComponent(String(userId))}`,
            {
                headers: acceptLanguageHeaders(),
                timeoutMs: 30000,
                signal
            }
        );
        const profileResult = await profileResponse.json().catch(() => null);

        if (seq !== lookupSeq) {
            return;
        }

        if (!profileResponse.ok || !profileResult || !profileResult.success || !profileResult.profile) {
            setLookupState({
                kind: "error",
                key: lookupErrorKeyForStatus(profileResponse.status)
            });
            return;
        }

        currentLookupProfile = profileResult.profile;
        setLookupState({ kind: "profile", key: null });
    } catch (error) {
        if (seq !== lookupSeq) {
            return;
        }
        if (error && error.code === "ECANCELLED") {
            return;
        }
        if (error && error.isApiOffline) {
            setLookupState({ kind: "error", key: "lookupOffline" });
        } else if (error && /rate|429|too many/i.test(error.message || "")) {
            setLookupState({ kind: "error", key: "lookupRateLimited" });
        } else {
            setLookupState({ kind: "error", key: "lookupError" });
        }
    }
}

lookupForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    runUserLookup(lookupInput ? lookupInput.value : "");
});

renderLookupView();



reloadButton.addEventListener(
    "click",
    async () => {

        if (!currentUserId) {
            setStatus("reloadNoAvatar");
            return;
        }

        const requestToken = ++operationToken;
        const userId = currentUserId;
        downloadAbort = newAbort(downloadAbort);
        reloadButton.disabled = true;
        modelReady = false;
        refreshDownloadReadyState();

        try {

            setStatus("statusDownloadAssets");

            // Always re-download from the endpoint so the preview is fresh,
            // instead of reusing files already cached in downloads/.
            const response = await apiFetch(
                BACKEND_URL +
                "/api/roblox/download/" +
                encodeURIComponent(userId),
                { headers: acceptLanguageHeaders(), timeoutMs: 300000, signal: downloadAbort.signal }
            );

            const result = await response.json();

            if (requestToken !== operationToken) {
                return;
            }

            if (!response.ok || !result.success) {
                throw new Error(
                    result.message ||
                    t("errorDownloadAssets")
                );
            }

            setAccountAvatarType(result.rigType, result.compatibility);

            currentAssetFiles = Array.isArray(result.files)
                ? result.files
                : null;

            setStatus("statusDownloaded");

            setExplorerSize(result.totalSize);

            loadModel(userId, true);

            buildExplorer(userId);

        } catch (error) {

            if (requestToken === operationToken) {
                if (error && error.code === "ECANCELLED") {
                    return;
                }
                console.error(error);
                setStatusError(error);
            }

        } finally {

            if (requestToken === operationToken) {
                refreshControls();
            }

        }

    }
);



function closeDropdown() {

    downloadDropdown.classList.remove("show");
    downloadToggle.setAttribute("aria-expanded", "false");

}

function positionDropdown() {

    const anchor = downloadToggle.parentElement.getBoundingClientRect();
    downloadDropdown.classList.add("show");
    const dropRect = downloadDropdown.getBoundingClientRect();
    const gap = 6;

    let top = anchor.bottom + gap;

    if (top + dropRect.height > window.innerHeight - 8) {
        top = anchor.top - dropRect.height - gap;
        if (top < 8) top = 8;
    }

    let left = anchor.right - dropRect.width;
    if (left < 8) left = 8;
    if (left + dropRect.width > window.innerWidth - 8) {
        left = window.innerWidth - dropRect.width - 8;
    }

    downloadDropdown.style.top = `${Math.round(top)}px`;
    downloadDropdown.style.left = `${Math.round(left)}px`;

}

function openDropdown() {

    updateOptionVisibility();
    positionDropdown();
    downloadToggle.setAttribute("aria-expanded", "true");

}

downloadToggle.addEventListener("click", (event) => {

    event.stopPropagation();

    if (downloadDropdown.classList.contains("show")) {
        closeDropdown();
    } else {
        openDropdown();
    }

});

document.addEventListener("click", closeDropdown);

document
    .getElementById("autoRig")
    .addEventListener("change", () => {
        updateOptionVisibility();
        if (currentGroups) renderExplorer();
    });

document
    .getElementById("moreJoints")
    .addEventListener("change", () => {
        applyForcedMeshQuality();
        // Refresh the explorer: the Rig tree changes shape with the extra joints.
        if (currentUserId) {
            buildExplorer(currentUserId);
        } else if (currentGroups) {
            renderExplorer();
        }
    });

document
    .getElementById("meshQuality")
    .addEventListener("change", () => {
        if (currentGroups) renderExplorer();
    });

document
    .getElementById("rigVersion")
    .addEventListener("change", () => {
        updateOptionVisibility();
        if (currentGroups) renderExplorer();
    });

window.addEventListener("resize", () => {
    if (downloadDropdown.classList.contains("show")) {
        positionDropdown();
    }
});

window.addEventListener("scroll", () => {
    if (downloadDropdown.classList.contains("show")) {
        positionDropdown();
    }
}, true);


// Choosing an option only selects the format; the main button downloads it.
dropdownItems.forEach((item) => {

    item.addEventListener("click", (event) => {

        event.stopPropagation();

        setSelectedFormat(item.dataset.format);
        closeDropdown();

    });

});


async function runDownload(format) {

    if (!currentUserId) {

        alert(t("errorNoAvatarZip"));
        return;

    }

    // A new export supersedes any in-flight one; only the latest run re-enables
    // the buttons in finally.
    const seq = ++convertSeq;
    convertAbort = newAbort(convertAbort);

    downloadButton.disabled = true;
    downloadToggle.disabled = true;
    refreshDownloadReadyState();

    try {

        if (format === "obj") {
            await downloadZip();
        } else {
            await downloadConverted(format);
        }

    } catch (error) {

        // An intentional supersede abort is not shown to the user.
        if (error && error.code === "ECANCELLED") {
            return;
        }

        // Backend errors already carry a full, localized sentence; show it
        // verbatim instead of double-wrapping it.
        const message = error.fromApi
            ? error.message
            : t(
                format === "obj" ? "alertZipFailed" : "errorConvertFailed",
                { message: error.message }
            );

        // Surface the failure in the status line too (cancel any spinner),
        // then also alert so it's not missed.
        setStatusRaw(message);
        alert(message);

    } finally {

        if (seq === convertSeq) {
            downloadButton.disabled = false;
            downloadToggle.disabled = false;
            setDownloadButtonLabel();
            refreshControls();
            refreshDownloadReadyState();
        }

    }

}

downloadButton.addEventListener("click", () => {

    runDownload(selectedFormat);

});

updateOptionVisibility();
setSelectedFormat(selectedFormat);


async function downloadZip() {

    downloadButton.textContent = t("downloadCreating");

    // Snapshot identity before any await so clearing or starting a new search
    // cannot change the target user or turn filenames into `..._null.zip`.
    const identity = snapshotExportIdentity({
        userId: currentUserId,
        username: currentUsername,
        displayName: currentDisplayName,
        rigType: currentRigType
    });
    const assetFiles = currentAssetFiles;
    const signal = convertAbort.signal;

    const assetPath =
        `${BACKEND_URL}/assets/${encodeURIComponent(identity.userId)}/`;

    const customExportName =
        (document.getElementById("exportName")?.value || "").trim();
    const safeName = resolveExportFileStem(identity, customExportName);
    const baseName = safeName.toLowerCase();

    // Prefer the exact file list the download endpoint reported. The old HEAD
    // probe stopped at the first gap and silently dropped later textures.
    let files = [];

    if (assetFiles && assetFiles.length) {
        files = resolveAssetFiles(assetFiles);
    } else {
        files = resolveAssetFiles(assetFiles);

        let textureIndex = 1;

        while (true) {
            const filename = `texture${textureIndex}.png`;

            const check = await apiFetch(assetPath + filename, {
                method: "HEAD",
                timeoutMs: 15000,
                signal
            });

            if (!check.ok) break;

            files.push(filename);
            textureIndex++;
        }
    }

    const zip = new JSZip();

    for (const file of files) {

        const response = await apiFetch(
            assetPath + file,
            { timeoutMs: 60000, signal }
        );

        if (!response.ok) {

            throw new Error(
                t("errorZipFetch", { file })
            );

        }

        let content = await response.blob();

        if (file === "avatar.obj") {
            let objText = await content.text();
            objText = objText.replace(/^mtllib\s+.*$/m, `mtllib ${baseName}.mtl`);
            content = new Blob([objText], { type: "text/plain" });
        }

        if (file === "avatar.mtl") {
            content = new Blob(
                [await content.text()],
                { type: "text/plain" }
            );
        }

        const zipFileName =
            file === "avatar.obj" ? objMtlFileNames(safeName).obj :
            file === "avatar.mtl" ? objMtlFileNames(safeName).mtl :
            file;

        zip.file(
            zipEntryName(safeName, zipFileName),
            content
        );

    }

    const blob = await zip.generateAsync({
        type: "blob"
    });

    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");

    link.href = url;

    link.download = resolveExportDownloadName(identity, {
        customExportName,
        extension: "zip"
    });

    document.body.appendChild(link);

    link.click();
    showToast("success", t("toastExportDone", { format: "OBJ" }));

    link.remove();

    setTimeout(
        () => URL.revokeObjectURL(url),
        1000
    );

    setDownloadButtonLabel();
}

async function downloadConverted(format) {

    // Snapshot identity before any await so clearing or starting a new search
    // cannot change the target user or turn filenames into `..._null.glb`.
    const identity = snapshotExportIdentity({
        userId: currentUserId,
        username: currentUsername,
        displayName: currentDisplayName,
        rigType: currentRigType
    });
    const signal = convertAbort.signal;

    const rig = document.getElementById("autoRig").checked;

    // Separate assets: keep body parts as objects and bundle the model with
    // external texture/buffer files in one ZIP (single `Separate assets`
    // toggle controls `separate=1`).
    const separateEl = document.getElementById("separateAssets");
    const separate = Boolean(separateEl && separateEl.checked);

    const subdivision = Number(document.getElementById("meshQuality").value) || 0;
    const moreJoints =
        rig &&
        identity.rigType === "R6" &&
        document.getElementById("moreJoints").checked;

    // Bend accessories: when on, multi-part R15 clothing deforms with the body.
    const bendAccessories = document.getElementById("bendAccessories").checked;

    // Rig version: "classic" (default) or "standard"; only relevant with auto-rig.
    const rigVersionEl = document.getElementById("rigVersion");
    const rigVersion = rigVersionEl ? rigVersionEl.value : "classic";

    const convertUrl = `${BACKEND_URL}/api/roblox/convert/${encodeURIComponent(identity.userId)}/${format}`;

    const customExportName =
        (document.getElementById("exportName")?.value || "").trim();
    const safeName = resolveExportFileStem(identity, customExportName);

    const params = buildConversionParams({
        rig,
        separate,
        subdivision,
        moreJoints,
        bendAccessories,
        rigVersion,
        name: safeName
    });
    const qs = params.toString();
    const url = qs ? `${convertUrl}?${qs}` : convertUrl;

    if (rig) {
        setStatus("statusRigging");
    } else {
        setStatus("statusConverting", { format: format.toUpperCase() });
    }

    const response = await apiFetch(url, {
        headers: acceptLanguageHeaders(),
        timeoutMs: 300000,
        signal
    });

    if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        // The backend returns a complete, localized sentence (e.g.
        // "Auto-rig failed: ..."). Mark it so the caller shows it as-is
        // instead of wrapping it again in "Conversion failed: ...".
        const wrapped = new Error(
            err.message || t("errorConvertFailed", { message: "Unknown error" })
        );
        wrapped.fromApi = Boolean(err.message);
        throw wrapped;
    }

    const contentType = response.headers.get("content-type") || "";
    const blob = await response.blob();
    const objUrl = URL.createObjectURL(blob);

    // Download filename uses the resolved template stem directly:
    // {username}_{userId}.{ext} (or the custom export name when provided).
    // Separate mode returns a ZIP instead of a bare model file.
    let ext = format;
    if (contentType.includes("zip")) ext = "zip";

    const link = document.createElement("a");
    link.href = objUrl;
    link.download = resolveExportDownloadName(identity, {
        customExportName,
        extension: ext
    });

    document.body.appendChild(link);
    link.click();
    link.remove();

    setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
    setStatus("statusDownloaded");
    showToast("success", t("toastExportDone", { format: format.toUpperCase() }));
}



function resizeViewer() {

    const width = viewer.clientWidth;
    const height = viewer.clientHeight;

    // Mobile browsers can report 0 before the first layout pass.
    if (!width || !height) {
        return;
    }

    camera.aspect = width / height;

    camera.updateProjectionMatrix();

    renderer.setSize(width, height);

}

window.addEventListener("resize", resizeViewer);
window.addEventListener("orientationchange", resizeViewer);
window.addEventListener("load", resizeViewer);

if ("ResizeObserver" in window) {
    new ResizeObserver(resizeViewer).observe(viewer);
    const viewerSidebarEl = document.getElementById("viewerSidebar");
    if (viewerSidebarEl) {
        new ResizeObserver(() => {
            if (!viewerSidebarEl.hidden) resizeViewer();
        }).observe(viewerSidebarEl);
    }
}

requestAnimationFrame(resizeViewer);



// Skip rendering while the viewer is off-screen (e.g. scrolled away on mobile)
// to avoid burning CPU/GPU on a canvas nobody can see. The rAF loop continues
// so it resumes immediately when the viewer scrolls back into view.
let viewerVisible = true;
if (typeof IntersectionObserver !== "undefined") {
    const viewerObserver = new IntersectionObserver(
        (entries) => {
            viewerVisible = entries.length > 0 && entries[0].isIntersecting;
        },
        { threshold: 0.01 }
    );
    viewerObserver.observe(viewer);
}

let debugFpsEma = 60;
let lastFrameTimestamp = null;
let lastDebugStatsAt = 0;

function animate(timestamp) {

    requestAnimationFrame(animate);

    if (!viewerVisible) {
        lastFrameTimestamp = timestamp || null;
        return;
    }

    if (typeof timestamp === "number" && lastFrameTimestamp !== null) {
        const delta = timestamp - lastFrameTimestamp;
        if (delta > 0) {
            debugFpsEma = debugFpsEma * 0.9 + (1000 / delta) * 0.1;
        }
    }
    lastFrameTimestamp = typeof timestamp === "number" ? timestamp : null;

    controls.update();

    renderer.render(scene, camera);

    if (timestamp - lastDebugStatsAt > 250) {
        lastDebugStatsAt = timestamp;
        const fpsEl = document.getElementById("sidebarDbgFps");
        if (fpsEl) fpsEl.textContent = String(Math.round(debugFpsEma));
        updateDebugStats();
    }

}

animate();



const backfaceCullingInput = document.getElementById("sidebarBackfaceCulling");
if (backfaceCullingInput) {
    backfaceCullingInput.addEventListener("change", () => {
        applyBackfaceCulling(backfaceCullingInput.checked);
    });
}

const flipWarningButton = document.getElementById("flipWarning");
if (flipWarningButton) {
    flipWarningButton.addEventListener("click", () => {
        applyBackfaceCulling(!backfaceCullingEnabled);
    });
}

updateViewerDiagnostics();

// ===== Redesigned shell wiring: sidebar, views, changelog,
// settings defaults, camera presets, and the debug panel. =====
let activateViewExternal = null;
let setSidebarOpenExternal = null;
let applyRemoteAccountPrefs = null;
let applyExporterPresetExternal = null;
let getCurrentPrefsSnapshot = null;
let onLocalPrefsChanged = null;
{
    const backdropEl = document.getElementById("sidebarBackdrop");
    const reopenEl = document.getElementById("sidebarOpenBtn");
    const collapseEl = document.getElementById("sidebarCollapse");
    const isMobileSidebar = () => window.innerWidth < 960;
    const isSidebarOpen = () => document.body.classList.contains("sidebar-open");
    const syncBackdrop = () => {
        const open = isSidebarOpen();
        const mobile = isMobileSidebar();
        if (backdropEl) {
            backdropEl.hidden = !(open && mobile);
        }
        if (reopenEl) {
            reopenEl.hidden = open;
            reopenEl.setAttribute("aria-expanded", String(open));
        }
        if (collapseEl) {
            collapseEl.setAttribute("aria-expanded", String(open));
        }
    };
    // Desktop starts with the sidebar open; mobile starts closed.
    if (window.innerWidth >= 960) {
        document.body.classList.add("sidebar-open");
    }
    syncBackdrop();
    const setSidebarOpen = (open) => {
        document.body.classList.toggle("sidebar-open", Boolean(open));
        syncBackdrop();
        requestAnimationFrame(resizeViewer);
    };
    reopenEl?.addEventListener("click", () => {
        setSidebarOpen(!isSidebarOpen());
    });
    collapseEl?.addEventListener("click", () => {
        setSidebarOpen(false);
    });
    backdropEl?.addEventListener("click", (event) => {
        event.preventDefault();
        setSidebarOpen(false);
    });
    window.addEventListener("resize", syncBackdrop);

    // Follow the 960px breakpoint: desktop opens the sidebar by default,
    // mobile starts with it closed (slide-over drawer).
    const desktopQuery = window.matchMedia("(min-width: 960px)");
    const handleDesktopChange = (event) => {
        document.body.classList.toggle("sidebar-open", event.matches);
        syncBackdrop();
        requestAnimationFrame(resizeViewer);
    };
    if (typeof desktopQuery.addEventListener === "function") {
        desktopQuery.addEventListener("change", handleDesktopChange);
    } else if (typeof desktopQuery.addListener === "function") {
        desktopQuery.addListener(handleDesktopChange);
    }

    activateView = (viewName) => {
        document.querySelectorAll(".app-view").forEach((section) => {
            section.hidden = section.id !== `view-${viewName}`;
        });
        document.querySelectorAll(".nav-item[data-view]").forEach((item) => {
            item.classList.toggle("is-active", item.dataset.view === viewName);
        });
        if (window.innerWidth < 960) {
            setSidebarOpen(false);
        }
        window.scrollTo({ top: 0 });
        if (viewName !== "converter" && typeof disposeConverterPreview === "function") {
            disposeConverterPreview();
        }
        if (viewName === "converter" && typeof renderConverter === "function") {
            renderConverter();
        }
        if (viewName === "community" && typeof onCommunityViewActivated === "function") {
            onCommunityViewActivated();
        }
    };
    activateViewExternal = activateView;
    setSidebarOpenExternal = setSidebarOpen;
    document.querySelectorAll(".nav-item[data-view]").forEach((item) => {
        item.addEventListener("click", () => {
            if (item.dataset.view === "admin") {
                navigateToAdmin();
                return;
            }
            if (parseAccountPath(location.pathname) || isAdminPath()) {
                history.pushState({}, "", "/");
                adminState.routeActive = false;
                adminState.routeDenied = false;
            }
            activateView(item.dataset.view);
        });
    });
    document.querySelectorAll("[data-open-settings]").forEach((el) => {
        el.addEventListener("click", () => activateView("settings"));
    });

    // Settings tiles: theme, preferences, advanced API base URL.
    const themeSelect = document.getElementById("settingsTheme");
    const formatSelect = document.getElementById("settingsPreferredFormat");
    const subdivisionSelect = document.getElementById("settingsPreferredSubdivision");
    const rigVersionSelect = document.getElementById("settingsPreferredRigVersion");
    const bendAllCheckbox = document.getElementById("settingsBendAllByDefault");
    const autoRigCheckbox = document.getElementById("settingsAutoRigByDefault");
    const exportNameInput = document.getElementById("settingsExportName");
    const filenamePreviewEl = document.getElementById("settingsFilenamePreview");
    const extPill = document.getElementById("settingsExtPill");
    const apiBaseInput = document.getElementById("settingsApiBaseUrl");
    const applyApiBtn = document.getElementById("applyApiBaseUrl");
    const unsetApiBtn = document.getElementById("unsetApiBaseUrl");

    // --- Preferences (theme, accent, and exporter defaults) ---
    const PREF_KEY = "aae_prefs";
    const PREF_DEFAULTS = {
        theme: THEME_DEFAULT,
        format: "glb",
        subdivision: "0",
        rigVersion: "classic",
        bendAllByDefault: "false",
        autoRigByDefault: "false",
        exportName: DEFAULT_FILENAME_TEMPLATE,
        accent: ACCENT_DEFAULT
    };

    function loadPrefs() {
        let raw = null;
        try {
            raw = localStorage.getItem(PREF_KEY);
        } catch {
            // Storage blocked: use defaults for this session only.
        }

        let parsed = null;
        if (raw) {
            try {
                const value = JSON.parse(raw);
                if (value && typeof value === "object") {
                    parsed = value;
                }
            } catch {
                // Malformed prefs are replaced with defaults below.
            }
        }

        const merged = { ...PREF_DEFAULTS, ...(parsed || {}) };
        const storedTheme = parsed && typeof parsed.theme === "string"
            ? parsed.theme.trim().toLowerCase()
            : "";
        const hasValidTheme = THEME_PRESETS.includes(storedTheme);
        merged.theme = hasValidTheme ? storedTheme : loadStoredTheme(localStorage);
        merged.accent = normalizeAccent(merged.accent);

        const storedExportName = typeof merged.exportName === "string"
            ? merged.exportName
            : PREF_DEFAULTS.exportName;
        const normalizedExportName = normalizeFilenameTemplate(storedExportName);
        merged.exportName = normalizedExportName;
        const exportNameMigrated = normalizedExportName !== storedExportName;

        // Migrate legacy aae_theme, theme-less prefs, and {user-id} templates.
        if ((!hasValidTheme && (raw !== null || merged.theme !== THEME_DEFAULT)) || exportNameMigrated) {
            try {
                localStorage.setItem(PREF_KEY, JSON.stringify(merged));
            } catch {
                // Storage blocked: keep the resolved values for this session.
            }
        }

        return merged;
    }

    let prefs = loadPrefs();
    let hydratingPrefs = false;

    function savePrefs(nextPrefs) {
        prefs = nextPrefs;
        try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { /* session-only */ }
        if (!hydratingPrefs && typeof onLocalPrefsChanged === "function") {
            onLocalPrefsChanged({ ...prefs });
        }
    }

    // --- Theme ---
    function applyTheme(theme) {
        const valid = normalizeTheme(theme);
        document.documentElement.setAttribute("data-theme", valid);
        if (themeSelect) themeSelect.value = valid;
        const themeColorMeta = document.querySelector('meta[name="theme-color"]');
        if (themeColorMeta) {
            themeColorMeta.setAttribute("content", readThemeToken("--aae-bg", "#09090b"));
        }
        applySceneTheme();
        return valid;
    }

    applyTheme(prefs.theme);

    themeSelect?.addEventListener("change", () => {
        const theme = applyTheme(themeSelect.value);
        savePrefs({ ...prefs, theme });
        showToast("success", t("settingsSaved"));
    });

    // --- Accent color presets ---
    const accentButtons = document.querySelectorAll(".accent-swatch[data-accent-choice]");

    function applyAccent(accent) {
        const valid = normalizeAccent(accent);
        document.documentElement.setAttribute("data-accent", valid);
        accentButtons.forEach((button) => {
            const active = button.dataset.accentChoice === valid;
            button.setAttribute("aria-pressed", String(active));
            button.classList.toggle("is-active", active);
        });
        return valid;
    }

    prefs = { ...prefs, accent: normalizeAccent(prefs.accent) };
    applyAccent(prefs.accent);

    accentButtons.forEach((button) => {
        button.addEventListener("click", () => {
            const accent = applyAccent(button.dataset.accentChoice);
            savePrefs({ ...prefs, accent });
            showToast("success", t("settingsSaved"));
        });
    });

    if (formatSelect) formatSelect.value = prefs.format;
    if (subdivisionSelect) subdivisionSelect.value = prefs.subdivision;
    if (rigVersionSelect) rigVersionSelect.value = prefs.rigVersion;
    if (bendAllCheckbox) bendAllCheckbox.checked = prefs.bendAllByDefault === "true";
    if (autoRigCheckbox) autoRigCheckbox.checked = prefs.autoRigByDefault === "true";
    if (exportNameInput) exportNameInput.value = prefs.exportName;
    const exporterExportNameInput = document.getElementById("exportName");
    if (exporterExportNameInput) exporterExportNameInput.value = prefs.exportName;

    // Apply prefs to the exporter controls immediately (override defaults).
    const meshQualityEl = document.getElementById("meshQuality");
    const autoRigEl = document.getElementById("autoRig");
    const rigVersionEl = document.getElementById("rigVersion");
    const bendAccessoriesEl = document.getElementById("bendAccessories");
    if (meshQualityEl) meshQualityEl.value = prefs.subdivision;
    if (rigVersionEl) rigVersionEl.value = prefs.rigVersion;
    if (autoRigEl) autoRigEl.checked = prefs.autoRigByDefault === "true";
    // Bend-all preference auto-checks Bend accessories for every avatar.
    if (bendAccessoriesEl) bendAccessoriesEl.checked = prefs.bendAllByDefault === "true";
    // Preferred format overrides the download button default (GLB).
    if (typeof setSelectedFormat === "function") setSelectedFormat(prefs.format);
    updateOptionVisibility();

    formatSelect?.addEventListener("change", () => {
        savePrefs({ ...prefs, format: formatSelect.value });
        showToast("success", t("settingsSaved"));
    });
    subdivisionSelect?.addEventListener("change", () => {
        savePrefs({ ...prefs, subdivision: subdivisionSelect.value });
        if (meshQualityEl) {
            meshQualityEl.value = subdivisionSelect.value;
            applyForcedMeshQuality();
        }
        showToast("success", t("settingsSaved"));
    });
    rigVersionSelect?.addEventListener("change", () => {
        savePrefs({ ...prefs, rigVersion: rigVersionSelect.value });
        if (rigVersionEl) {
            rigVersionEl.value = rigVersionSelect.value;
            updateOptionVisibility();
        }
        showToast("success", t("settingsSaved"));
    });
    bendAllCheckbox?.addEventListener("change", () => {
        savePrefs({ ...prefs, bendAllByDefault: String(bendAllCheckbox.checked) });
        if (bendAccessoriesEl) {
            bendAccessoriesEl.checked = bendAllCheckbox.checked;
            updateOptionVisibility();
        }
        showToast("success", t("settingsSaved"));
    });
    autoRigCheckbox?.addEventListener("change", () => {
        savePrefs({ ...prefs, autoRigByDefault: String(autoRigCheckbox.checked) });
        if (autoRigEl) {
            autoRigEl.checked = autoRigCheckbox.checked;
            updateOptionVisibility();
        }
        showToast("success", t("settingsSaved"));
    });

    // --- Custom export filename: locked extension + live preview ---
    const FILENAME_PREVIEW_IDENTITY = snapshotExportIdentity({
        userId: "4437958744",
        username: "0xHarry",
        displayName: "0xHarry",
        rigType: "R15"
    });

    function updateExtPill() {
        const format = formatSelect ? formatSelect.value : "glb";
        const extMap = { glb: ".glb", obj: ".obj", gltf: ".gltf", fbx: ".fbx" };
        if (extPill) extPill.textContent = extMap[format] || ".glb";
    }

    function updateFilenamePreview() {
        if (!filenamePreviewEl) {
            return;
        }
        const format = formatSelect ? formatSelect.value : "glb";
        const extension = format === "obj" ? "zip" : format;
        const template = exportNameInput ? exportNameInput.value : "";
        filenamePreviewEl.textContent = resolveExportDownloadName(FILENAME_PREVIEW_IDENTITY, {
            customExportName: template,
            extension
        });
    }

    // Apply a whitelisted account prefs payload (GET /api/account/prefs) to
    // the local aae_prefs and the live Settings/exporter controls. Local-only
    // values (Custom API base URL) are stored separately and never touched.
    function applyRemotePrefsToLocal(remotePrefs) {
        if (!remotePrefs || typeof remotePrefs !== "object" || Array.isArray(remotePrefs)) {
            return false;
        }
        const merged = mergeRemotePrefs(prefs, remotePrefs);
        if (!merged.touched) {
            return false;
        }
        const next = merged.prefs;
        next.exportName = normalizeFilenameTemplate(next.exportName);

        hydratingPrefs = true;
        try {
            applyTheme(next.theme);
            applyAccent(next.accent);
            if (formatSelect) formatSelect.value = next.format;
            if (subdivisionSelect) subdivisionSelect.value = next.subdivision;
            if (rigVersionSelect) rigVersionSelect.value = next.rigVersion;
            if (bendAllCheckbox) bendAllCheckbox.checked = next.bendAllByDefault === "true";
            if (autoRigCheckbox) autoRigCheckbox.checked = next.autoRigByDefault === "true";
            if (exportNameInput) exportNameInput.value = next.exportName;
            if (exporterExportNameInput) exporterExportNameInput.value = next.exportName;
            if (meshQualityEl) meshQualityEl.value = next.subdivision;
            if (rigVersionEl) rigVersionEl.value = next.rigVersion;
            if (autoRigEl) autoRigEl.checked = next.autoRigByDefault === "true";
            if (bendAccessoriesEl) bendAccessoriesEl.checked = next.bendAllByDefault === "true";
            if (typeof setSelectedFormat === "function") setSelectedFormat(next.format);
            updateOptionVisibility();
            updateExtPill();
            updateFilenamePreview();
            prefs = next;
            try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { /* session-only */ }
        } finally {
            hydratingPrefs = false;
        }
        return true;
    }
    applyRemoteAccountPrefs = applyRemotePrefsToLocal;

    // Apply a saved community asset preset to the live exporter controls and
    // local preferences (kept local so opening a preset does not echo a sync).
    function applyExporterPreset(preset) {
        if (!preset || typeof preset !== "object" || Array.isArray(preset)) {
            return false;
        }
        const next = { ...prefs };
        if (["glb", "obj", "gltf", "fbx"].includes(preset.format)) {
            next.format = preset.format;
        }
        if (["0", "1", "2", "3", "4"].includes(String(preset.subdivision))) {
            next.subdivision = String(preset.subdivision);
        }
        if (preset.rigVersion === "classic" || preset.rigVersion === "standard") {
            next.rigVersion = preset.rigVersion;
        }
        if (preset.bendAll !== undefined) {
            next.bendAllByDefault = String(
                preset.bendAll === true || preset.bendAll === "true"
            );
        }
        if (preset.autoRig !== undefined) {
            next.autoRigByDefault = String(
                preset.autoRig === true || preset.autoRig === "true"
            );
        }
        prefs = next;
        try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { /* session-only */ }
        if (formatSelect) formatSelect.value = next.format;
        if (subdivisionSelect) subdivisionSelect.value = next.subdivision;
        if (rigVersionSelect) rigVersionSelect.value = next.rigVersion;
        if (bendAllCheckbox) bendAllCheckbox.checked = next.bendAllByDefault === "true";
        if (autoRigCheckbox) autoRigCheckbox.checked = next.autoRigByDefault === "true";
        if (meshQualityEl) meshQualityEl.value = next.subdivision;
        if (rigVersionEl) rigVersionEl.value = next.rigVersion;
        if (autoRigEl) autoRigEl.checked = next.autoRigByDefault === "true";
        if (bendAccessoriesEl) bendAccessoriesEl.checked = next.bendAllByDefault === "true";
        if (typeof setSelectedFormat === "function") setSelectedFormat(next.format);
        updateOptionVisibility();
        updateExtPill();
        updateFilenamePreview();
        return true;
    }
    applyExporterPresetExternal = applyExporterPreset;

    getCurrentPrefsSnapshot = () => ({ ...prefs });

    updateExtPill();
    updateFilenamePreview();
    formatSelect?.addEventListener("change", () => {
        updateExtPill();
        updateFilenamePreview();
    });

    exportNameInput?.addEventListener("input", () => {
        savePrefs({ ...prefs, exportName: exportNameInput.value });
        // Strip typed trailing extensions from the visual value (locked suffix).
        const val = exportNameInput.value;
        for (const ext of [".obj", ".glb", ".gltf", ".fbx", ".zip"]) {
            if (val.toLowerCase().endsWith(ext)) {
                exportNameInput.value = val.slice(0, -ext.length);
                break;
            }
        }
        updateFilenamePreview();
    });

    const applyExportNameBtn = document.getElementById("applyExportName");
    applyExportNameBtn?.addEventListener("click", () => {
        savePrefs({ ...prefs, exportName: exportNameInput.value });
        const exporterExportName = document.getElementById("exportName");
        if (exporterExportName) exporterExportName.value = exportNameInput.value;
        updateFilenamePreview();
        showToast("success", t("settingsSaved"));
    });

    // --- Advanced: Custom API base URL (Apply / Unset reload consistently) ---
    if (apiBaseInput) {
        apiBaseInput.value = storedApiBaseUrl || "";
    }
    applyApiBtn?.addEventListener("click", () => {
        try {
            const value = (apiBaseInput?.value || "").trim();
            if (value) {
                localStorage.setItem("aae_api_base_url", value);
            } else {
                localStorage.removeItem("aae_api_base_url");
            }
            localStorage.setItem("aae_api_pending_test", "1");
        } catch {
            // Storage unavailable; session-only override.
        }
        location.reload();
    });
    unsetApiBtn?.addEventListener("click", () => {
        try {
            localStorage.removeItem("aae_api_base_url");
            localStorage.setItem("aae_api_pending_test", "1");
        } catch { /* storage unavailable */ }
        apiBaseInput.value = "";
        location.reload();
    });

    // Changelog modal: opened manually via the footer button only.
    const changelogModal = document.getElementById("changelogModal");
    const openChangelog = () => {
        if (changelogModal) changelogModal.hidden = false;
    };
    const closeChangelog = () => {
        if (changelogModal) changelogModal.hidden = true;
    };
    document.getElementById("changelogDismiss")?.addEventListener("click", closeChangelog);
    document.getElementById("footerChangelogBtn")?.addEventListener("click", openChangelog);
    changelogModal?.addEventListener("click", (event) => {
        if (event.target === changelogModal) closeChangelog();
    });
    document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") {
            return;
        }
        const authModalEl = document.getElementById("authModal");
        if (authModalEl && !authModalEl.hidden) {
            closeAuthModal();
            return;
        }
        if (changelogModal && !changelogModal.hidden) {
            closeChangelog();
            return;
        }
        if (isMobileSidebar() && isSidebarOpen()) {
            setSidebarOpen(false);
        }
    });

    // Viewer inspector sidebar toggles.
    const viewerSidebarToggleEl = document.getElementById("viewerSidebarToggle");
    const viewerSidebarEl = document.getElementById("viewerSidebar");
    const viewerSidebarCloseEl = document.getElementById("viewerSidebarClose");
    viewerSidebarToggleEl?.addEventListener("click", () => {
        const opening = viewerSidebarEl.hidden;
        viewerSidebarEl.hidden = !opening;
        viewer.classList.toggle("debug-open", opening);
        viewerSidebarToggleEl.setAttribute("aria-expanded", String(opening));
        // Hide the canvas-corner ◇ button while the drawer is open so
        // nothing sits behind it; show it again when closed.
        viewerSidebarToggleEl.hidden = opening;
        if (!opening) resizeViewer();
    });
    viewerSidebarCloseEl?.addEventListener("click", () => {
        viewerSidebarEl.hidden = true;
        viewer.classList.remove("debug-open");
        viewerSidebarToggleEl.setAttribute("aria-expanded", "false");
        viewerSidebarToggleEl.hidden = false;
        resizeViewer();
    });

    // Grid toggle (viewer sidebar)
    document.getElementById("sidebarDebugGrid")?.addEventListener("change", (event) => {
        gridHelper.visible = event.target.checked;
    });
    // Wireframe toggle (viewer sidebar)
    document.getElementById("sidebarDebugWireframe")?.addEventListener("change", (event) => {
        if (!currentModel) return;
        currentModel.traverse((obj) => {
            if (obj.isMesh) {
                const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
                for (const material of materials) {
                    if (material) material.wireframe = event.target.checked;
                }
            }
        });
    });
    // Bounding box toggle (viewer sidebar)
    document.getElementById("sidebarDebugBBox")?.addEventListener("change", () => {
        updateBoundingBoxHelper();
    });
    // Auto-rotate toggle (viewer sidebar)
    document.getElementById("sidebarDebugAutoRotate")?.addEventListener("change", (event) => {
        controls.autoRotate = event.target.checked;
        controls.autoRotateSpeed = 2.0;
    });
    // Backface culling toggle (viewer sidebar)
    document.getElementById("sidebarBackfaceCulling")?.addEventListener("change", (event) => {
        applyBackfaceCulling(event.target.checked);
    });
}

// ===== Accounts: auth modal, sidebar status, and /u/:username panel =====
let currentAuthUser = null;
let authModalMode = "login";
let authSubmitting = false;
let authPasskeyBusy = false;
let authProviders = { passkeys: false, discord: false, authEnabled: false };
let accountRequestSeq = 0;
const accountState = {
    username: null,
    loading: false,
    profile: null,
    error: null,
    errorKey: null,
    activeTab: "overview",
    sessions: [],
    sessionsLoading: false,
    sessionsError: null,
    passkeys: [],
    passkeysLoading: false,
    passkeysError: null,
    passkeysLoaded: false,
    oauthAccounts: [],
    oauthLoading: false,
    oauthError: null,
    oauthLoaded: false,
    apiKeys: [],
    apiKeysLoading: false,
    apiKeysError: null,
    createdApiKey: null,
    assets: [],
    assetsLoading: false,
    assetsError: null,
    assetsLoaded: false
};
const communityState = {
    assets: [],
    total: 0,
    loading: false,
    loaded: false,
    error: null,
    q: "",
    tag: "",
    rig: "",
    sort: "newest",
    page: 1,
    limit: 12,
    availableTags: []
};
let assetModalState = { mode: "create", publicId: null, type: "roblox_preset", editSourceType: "roblox_preset" };
const adminState = {
    routeActive: false,
    routeDenied: false,
    tab: "users",
    users: {
        items: [],
        loading: false,
        loaded: false,
        error: null,
        q: "",
        role: "",
        status: ""
    },
    keys: {
        items: [],
        loading: false,
        loaded: false,
        error: null,
        q: "",
        status: ""
    },
    logs: {
        items: [],
        loading: false,
        loaded: false,
        error: null,
        action: ""
    },
    assets: {
        items: [],
        loading: false,
        loaded: false,
        error: null,
        q: "",
        status: ""
    },
    reviewQueue: {
        items: [],
        total: 0,
        pendingCount: 0,
        loading: false,
        loaded: false,
        error: null,
        q: "",
        status: "pending_review"
    },
    health: {
        data: null,
        loading: false,
        loaded: false,
        error: null
    }
};
let prefsSyncTimer = null;
let prefsHydratedUserKey = null;

function authApiFetch(pathName, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined && !headers["Content-Type"]) {
        headers["Content-Type"] = "application/json";
    }
    return fetch(`${BACKEND_URL}${pathName}`, {
        ...options,
        credentials: "include",
        headers
    });
}

function authApiFetchForm(pathName, formData) {
    return fetch(`${BACKEND_URL}${pathName}`, {
        method: "POST",
        credentials: "include",
        body: formData
    });
}

async function readJsonSafe(response) {
    try {
        return await response.json();
    } catch {
        return null;
    }
}

// --- Cross-device aae_prefs sync (whitelisted keys only) ---
function toRemotePrefs(prefs) {
    return toRemotePrefsPayload(prefs);
}

function cancelAccountPrefsSync() {
    if (prefsSyncTimer) {
        clearTimeout(prefsSyncTimer);
        prefsSyncTimer = null;
    }
}

async function saveAccountPrefsNow() {
    if (!currentAuthUser) {
        return false;
    }
    const snapshot = typeof getCurrentPrefsSnapshot === "function"
        ? getCurrentPrefsSnapshot()
        : null;
    if (!snapshot) {
        return false;
    }
    try {
        const response = await authApiFetch("/api/account/prefs", {
            method: "PUT",
            body: JSON.stringify({ prefs: toRemotePrefs(snapshot) })
        });
        const data = await readJsonSafe(response);
        return Boolean(response.ok && data && data.success);
    } catch {
        return false;
    }
}

function scheduleAccountPrefsSync() {
    if (!currentAuthUser) {
        return;
    }
    if (prefsSyncTimer) {
        clearTimeout(prefsSyncTimer);
    }
    prefsSyncTimer = setTimeout(() => {
        prefsSyncTimer = null;
        saveAccountPrefsNow();
    }, 500);
}

onLocalPrefsChanged = () => {
    if (currentAuthUser) {
        scheduleAccountPrefsSync();
    }
};

async function hydrateAccountPrefs(force = false) {
    if (!currentAuthUser) {
        prefsHydratedUserKey = null;
        cancelAccountPrefsSync();
        return false;
    }
    const key = currentAuthUser.publicId || currentAuthUser.username;
    if (!force && prefsHydratedUserKey === key) {
        return false;
    }
    prefsHydratedUserKey = key;
    try {
        const response = await authApiFetch("/api/account/prefs");
        const data = await readJsonSafe(response);
        if (
            response.ok &&
            data &&
            data.success &&
            data.prefs &&
            typeof applyRemoteAccountPrefs === "function"
        ) {
            const applied = applyRemoteAccountPrefs(data.prefs);
            if (accountState.username && !accountState.loading) {
                renderAccountPanel();
            }
            return applied;
        }
    } catch {
        // Preferences sync is best-effort; local prefs keep working offline.
    }
    return false;
}

function avatarInitial(user) {
    const label = (user && (user.displayName || user.username)) || "?";
    return String(label).trim().charAt(0).toUpperCase() || "?";
}

function avatarImageUrl(user) {
    if (!user || typeof user !== "object" || !user.avatarUrl) {
        return null;
    }
    return resolveMediaUrl(user.avatarUrl, BACKEND_URL);
}

function avatarMarkup(user, className = "avatar-shell", { decorative = true } = {}) {
    const initial = escapeHTML(avatarInitial(user));
    const url = avatarImageUrl(user);
    const aria = decorative ? ' aria-hidden="true"' : "";
    if (!url) {
        return `<span class="${className} avatar-fallback-only"${aria}>${initial}</span>`;
    }
    return (
        `<span class="${className} has-avatar"${aria}>` +
        `<span class="avatar-initial-fallback">${initial}</span>` +
        `<img class="avatar-img" data-avatar-img src="${escapeHTML(url)}" alt="" loading="lazy" decoding="async">` +
        `</span>`
    );
}

function renderAvatarElement(el, user) {
    if (!el) {
        return;
    }
    const initial = avatarInitial(user);
    const url = avatarImageUrl(user);
    el.replaceChildren();
    el.classList.toggle("has-avatar", Boolean(url));
    el.classList.toggle("avatar-fallback-only", !url);
    if (!url) {
        el.textContent = initial;
        return;
    }
    const fallback = document.createElement("span");
    fallback.className = "avatar-initial-fallback";
    fallback.textContent = initial;
    const img = document.createElement("img");
    img.className = "avatar-img";
    img.dataset.avatarImg = "";
    img.src = url;
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    el.append(fallback, img);
}

function initImageFallbackHandling() {
    document.addEventListener("error", (event) => {
        const target = event.target;
        if (!(target instanceof HTMLImageElement)) {
            return;
        }
        if (target.matches("img[data-avatar-img]")) {
            target.remove();
            return;
        }
        if (target.matches("img.asset-thumb-img")) {
            const parent = target.parentElement;
            target.remove();
            if (!parent) {
                return;
            }
            if (!parent.querySelector(".published-asset-thumb-fallback, .community-thumb-fallback")) {
                const fallback = document.createElement("div");
                fallback.className = parent.classList.contains("community-card-thumb")
                    ? "community-thumb-fallback"
                    : "published-asset-thumb-fallback";
                fallback.setAttribute("aria-label", t("communityNoThumbnail"));
                const glyph = document.createElement("span");
                glyph.setAttribute("aria-hidden", "true");
                glyph.textContent = "▣";
                fallback.append(glyph);
                parent.append(fallback);
            }
        }
    }, true);
}

function renderSidebarAccount() {
    const guestEl = document.getElementById("sidebarAccountGuest");
    const userEl = document.getElementById("sidebarAccountUser");
    if (!guestEl || !userEl) {
        return;
    }
    if (typeof syncPublishPresetButton === "function") {
        syncPublishPresetButton();
    }

    const adminNav = document.getElementById("navAdmin");
    const user = currentAuthUser;
    if (!user) {
        guestEl.hidden = false;
        userEl.hidden = true;
        if (adminNav) {
            adminNav.hidden = true;
        }
        return;
    }

    guestEl.hidden = true;
    userEl.hidden = false;
    if (adminNav) {
        adminNav.hidden = user.role !== "admin";
    }

    const label = user.displayName || user.username || "?";
    const avatarEl = document.getElementById("sidebarAccountAvatar");
    const nameEl = document.getElementById("sidebarAccountName");
    const handleEl = document.getElementById("sidebarAccountHandle");
    const linkEl = document.getElementById("sidebarAccountLink");

    if (avatarEl) {
        renderAvatarElement(avatarEl, user);
    }
    if (nameEl) {
        nameEl.textContent = label;
    }
    if (handleEl) {
        handleEl.textContent = `@${user.username}`;
    }
    if (linkEl) {
        linkEl.href = `/u/${encodeURIComponent(user.username)}`;
        linkEl.title = t("accountPanelTitle");
    }
}

async function refreshAuthMe() {
    try {
        const response = await authApiFetch("/api/auth/me");
        const data = await readJsonSafe(response);
        if (response.ok && data) {
            currentAuthUser = data.authenticated && data.user ? data.user : null;
        }
    } catch {
        // Keep the last known state on transient network failure; cold boot
        // stays signed out without console errors.
    }
    if (!currentAuthUser) {
        prefsHydratedUserKey = null;
        cancelAccountPrefsSync();
    }
    renderSidebarAccount();
    if (currentAuthUser) {
        await hydrateAccountPrefs();
    }
    return currentAuthUser;
}

function updateAuthModalTexts() {
    const isRegister = authModalMode === "register";
    const titleEl = document.getElementById("authModalTitle");
    const submitEl = document.getElementById("authSubmit");
    const closeEl = document.getElementById("authModalClose");
    const tabLogin = document.getElementById("authTabLogin");
    const tabRegister = document.getElementById("authTabRegister");

    if (titleEl) {
        titleEl.textContent = t(isRegister ? "authRegisterTitle" : "authSignInTitle");
    }
    if (submitEl) {
        submitEl.textContent = authSubmitting
            ? t("authSubmitting")
            : t(isRegister ? "authRegister" : "authSignIn");
    }
    if (closeEl) {
        closeEl.setAttribute("aria-label", t("authModalClose"));
        closeEl.title = t("authModalClose");
    }
    if (tabLogin) {
        tabLogin.classList.toggle("is-active", !isRegister);
        tabLogin.setAttribute("aria-selected", String(!isRegister));
    }
    if (tabRegister) {
        tabRegister.classList.toggle("is-active", isRegister);
        tabRegister.setAttribute("aria-selected", String(isRegister));
    }
    updateAuthProviderUI();
}

function hideAuthError() {
    const errorEl = document.getElementById("authError");
    if (errorEl) {
        errorEl.hidden = true;
        errorEl.textContent = "";
    }
}

function showAuthError(message) {
    const errorEl = document.getElementById("authError");
    if (errorEl) {
        errorEl.textContent = message;
        errorEl.hidden = false;
    }
}

function setAuthModalMode(mode) {
    authModalMode = mode === "register" ? "register" : "login";
    const isRegister = authModalMode === "register";

    const displayNameField = document.getElementById("authDisplayNameField");
    const usernameField = document.getElementById("authUsernameField");
    const identifierField = document.getElementById("authIdentifierField");
    const emailField = document.getElementById("authEmailField");
    const passwordInput = document.getElementById("authPassword");

    if (displayNameField) displayNameField.hidden = !isRegister;
    if (usernameField) usernameField.hidden = !isRegister;
    if (identifierField) identifierField.hidden = isRegister;
    if (emailField) emailField.hidden = !isRegister;
    if (passwordInput) {
        passwordInput.autocomplete = isRegister ? "new-password" : "current-password";
    }

    hideAuthError();
    updateAuthModalTexts();
}

function openAuthModal(mode = "login") {
    const modalEl = document.getElementById("authModal");
    if (!modalEl) {
        return;
    }
    setAuthModalMode(mode);
    modalEl.hidden = false;
    const focusTarget = document.getElementById(
        authModalMode === "register" ? "authUsername" : "authIdentifier"
    );
    if (focusTarget) {
        setTimeout(() => focusTarget.focus(), 0);
    }
}

function closeAuthModal() {
    const modalEl = document.getElementById("authModal");
    if (modalEl) {
        modalEl.hidden = true;
    }
    hideAuthError();
}

async function signOutCurrentUser() {
    try {
        const response = await authApiFetch("/api/auth/logout", {
            method: "POST",
            body: "{}"
        });
        const data = await readJsonSafe(response);
        if (!response.ok) {
            showToast("error", (data && data.message) || t("authGenericError"));
            return;
        }
    } catch {
        showToast("error", t("authOffline"));
        return;
    }

    currentAuthUser = null;
    prefsHydratedUserKey = null;
    cancelAccountPrefsSync();
    accountState.activeTab = "overview";
    accountState.sessions = [];
    accountState.sessionsError = null;
    accountState.apiKeys = [];
    accountState.createdApiKey = null;
    accountState.assets = [];
    accountState.assetsError = null;
    accountState.assetsLoading = false;
    accountState.assetsLoaded = false;
    accountState.passkeys = [];
    accountState.passkeysError = null;
    accountState.passkeysLoading = false;
    accountState.passkeysLoaded = false;
    accountState.oauthAccounts = [];
    accountState.oauthError = null;
    accountState.oauthLoading = false;
    accountState.oauthLoaded = false;
    adminState.routeActive = false;
    adminState.routeDenied = false;
    renderSidebarAccount();
    showToast("success", t("authSignedOutToast"));
    if (isAdminPath()) {
        await handleAdminRoute();
    } else if (accountState.username) {
        await loadAccountProfile(accountState.username);
    }
}

function formatAccountDate(value) {
    if (!value) {
        return "—";
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return "—";
    }
    try {
        return new Intl.DateTimeFormat(getCurrentLang() === "id" ? "id-ID" : "en-US", {
            year: "numeric",
            month: "short",
            day: "numeric"
        }).format(date);
    } catch {
        return date.toISOString().slice(0, 10);
    }
}

function accountFact(label, value, { mono = false } = {}) {
    const valueHtml = value === null || value === undefined || value === ""
        ? "—"
        : escapeHTML(String(value));
    return (
        `<div class="account-fact">` +
        `<dt>${escapeHTML(label)}</dt>` +
        `<dd${mono ? ' class="account-mono"' : ""}>${valueHtml}</dd>` +
        `</div>`
    );
}

function showAccountPanelView() {
    document.querySelectorAll(".app-view").forEach((section) => {
        section.hidden = section.id !== "view-account";
    });
    document.querySelectorAll(".nav-item[data-view]").forEach((item) => {
        item.classList.remove("is-active");
    });
    if (window.innerWidth < 960 && typeof setSidebarOpenExternal === "function") {
        setSidebarOpenExternal(false);
    }
    if (typeof disposeConverterPreview === "function") {
        disposeConverterPreview();
    }
    window.scrollTo({ top: 0 });
}

function navigateToAccount(username) {
    const target = `/u/${encodeURIComponent(username)}`;
    if (location.pathname !== target) {
        history.pushState({}, "", target);
    }
    adminState.routeActive = false;
    adminState.routeDenied = false;
    loadAccountProfile(username);
}

async function loadAccountProfile(username, options = {}) {
    const adminRoute = Boolean(options.adminRoute);
    adminState.routeActive = adminRoute;
    adminState.routeDenied = false;
    const seq = ++accountRequestSeq;
    if (accountState.username !== username) {
        accountState.activeTab = "overview";
        accountState.sessions = [];
        accountState.sessionsError = null;
        accountState.sessionsLoading = false;
        accountState.apiKeys = [];
        accountState.apiKeysError = null;
        accountState.apiKeysLoading = false;
        accountState.createdApiKey = null;
        accountState.assets = [];
        accountState.assetsError = null;
        accountState.assetsLoading = false;
        accountState.assetsLoaded = false;
        accountState.passkeys = [];
        accountState.passkeysError = null;
        accountState.passkeysLoading = false;
        accountState.passkeysLoaded = false;
        accountState.oauthAccounts = [];
        accountState.oauthError = null;
        accountState.oauthLoading = false;
        accountState.oauthLoaded = false;
    }
    accountState.username = username;
    accountState.loading = true;
    accountState.profile = null;
    accountState.error = null;
    accountState.errorKey = null;

    showAccountPanelView();
    renderAccountPanel();

    try {
        const [profileResponse, meResult] = await Promise.all([
            authApiFetch(`/api/users/${encodeURIComponent(username)}`),
            (async () => {
                try {
                    const response = await authApiFetch("/api/auth/me");
                    const data = await readJsonSafe(response);
                    return { ok: response.ok, data };
                } catch {
                    return { ok: false, data: null };
                }
            })()
        ]);

        if (seq !== accountRequestSeq) {
            return;
        }

        if (meResult.ok && meResult.data) {
            currentAuthUser = meResult.data.authenticated && meResult.data.user
                ? meResult.data.user
                : null;
            if (!currentAuthUser) {
                prefsHydratedUserKey = null;
                cancelAccountPrefsSync();
            }
            renderSidebarAccount();
            if (currentAuthUser) {
                await hydrateAccountPrefs();
            }
            if (seq !== accountRequestSeq) {
                return;
            }
        }

        const profileData = await readJsonSafe(profileResponse);
        if (!profileResponse.ok || !profileData || !profileData.success) {
            accountState.loading = false;
            accountState.error = (profileData && profileData.message) || null;
            accountState.errorKey = profileResponse.status === 404
                ? "accountNotFound"
                : "accountUnavailable";
            renderAccountPanel();
            return;
        }

        accountState.loading = false;
        accountState.profile = profileData.user;
        renderAccountPanel();
        if (accountState.activeTab === "published-assets" && !accountState.assetsLoaded) {
            loadAccountAssets();
        }
        if (
            !adminRoute &&
            currentAuthUser &&
            currentAuthUser.role === "admin" &&
            isOwnProfile(currentAuthUser, profileData.user)
        ) {
            if (adminState.tab === "users" && !adminState.users.loaded && !adminState.users.loading) {
                loadAdminUsers();
            } else if (adminState.tab === "api-keys" && !adminState.keys.loaded && !adminState.keys.loading) {
                loadAdminApiKeys();
            } else if (adminState.tab === "audit-logs" && !adminState.logs.loaded && !adminState.logs.loading) {
                loadAdminAuditLogs();
            } else if (adminState.tab === "assets" && !adminState.assets.loaded && !adminState.assets.loading) {
                loadAdminAssets();
            } else if (adminState.tab === "review-queue" && !adminState.reviewQueue.loaded && !adminState.reviewQueue.loading) {
                loadAdminReviewQueue();
            } else if (adminState.tab === "health" && !adminState.health.loaded && !adminState.health.loading) {
                loadAdminHealth();
            }
        }
    } catch {
        if (seq !== accountRequestSeq) {
            return;
        }
        accountState.loading = false;
        accountState.errorKey = "accountUnavailable";
        renderAccountPanel();
    }
}

function renderAccountSessionsList() {
    if (accountState.sessionsLoading) {
        return `<p class="account-hint">${escapeHTML(t("accountLoadingSessions"))}</p>`;
    }
    if (accountState.sessionsError) {
        return `<p class="auth-error" role="alert">${escapeHTML(accountState.sessionsError)}</p>`;
    }
    if (!accountState.sessions.length) {
        return `<p class="account-hint">${escapeHTML(t("accountNoSessions"))}</p>`;
    }

    const items = accountState.sessions.map((session) => {
        const title = session.userAgent || t("accountUnknownDevice");
        const meta = [
            `${t("accountSessionIp")}: ${session.ipPrefix || "—"}`,
            `${t("accountSessionCreated")}: ${formatAccountDate(session.createdAt)}`,
            `${t("accountSessionLastUsed")}: ${formatAccountDate(session.lastUsedAt)}`,
            `${t("accountSessionExpires")}: ${formatAccountDate(session.expiresAt)}`
        ].join(" · ");
        return (
            `<li class="account-session-item">` +
            `<div class="account-session-main">` +
            `<div class="account-session-title">${escapeHTML(title)}` +
            (session.isCurrent
                ? ` <span class="account-current-badge">${escapeHTML(t("accountCurrent"))}</span>`
                : "") +
            `</div>` +
            `<div class="account-session-meta">${escapeHTML(meta)}</div>` +
            `</div>` +
            (session.isCurrent
                ? ""
                : `<button type="button" class="account-danger-btn" data-session-revoke="${escapeHTML(session.ref)}">${escapeHTML(t("accountRevoke"))}</button>`) +
            `</li>`
        );
    }).join("");
    return `<ul class="account-session-list">${items}</ul>`;
}

function renderOwnerOverviewContent(profile, ownerFacts) {
    const robloxValue = profile.robloxUserId === null || profile.robloxUserId === undefined
        ? ""
        : String(profile.robloxUserId);
    return (
        `<div class="account-overview" role="tabpanel">` +
        `<div class="account-avatar-editor" id="accountAvatarEditor">` +
        `<div class="account-avatar-preview">${avatarMarkup(profile, "account-avatar-editor-img")}</div>` +
        `<div class="account-avatar-editor-main">` +
        `<h3>${escapeHTML(t("accountProfilePicture"))}</h3>` +
        `<p class="account-hint">${escapeHTML(t("accountAvatarHint"))}</p>` +
        `<input type="file" id="accountAvatarInput" class="visually-hidden" accept="image/png,image/jpeg,image/webp">` +
        `<div class="account-avatar-actions">` +
        `<button type="button" class="account-back-btn" data-account-action="upload-avatar">${escapeHTML(t(profile.avatarUrl ? "accountAvatarChange" : "accountAvatarUpload"))}</button>` +
        (profile.avatarUrl
            ? `<button type="button" class="account-danger-btn" data-account-action="remove-avatar">${escapeHTML(t("accountAvatarRemove"))}</button>`
            : "") +
        `</div>` +
        `<p id="accountAvatarError" class="auth-error" role="alert" hidden></p>` +
        `</div>` +
        `</div>` +
        `<dl class="account-facts">${ownerFacts}</dl>` +
        `<form id="accountProfileForm" class="account-form" novalidate>` +
        `<h3>${escapeHTML(t("accountEditProfile"))}</h3>` +
        `<label class="auth-field"><span>${escapeHTML(t("accountDisplayNameLabel"))}</span>` +
        `<input type="text" id="accountDisplayName" maxlength="48" value="${escapeHTML(profile.displayName || "")}"></label>` +
        `<label class="auth-field"><span>${escapeHTML(t("accountBioLabel"))}</span>` +
        `<textarea id="accountBio" rows="3" maxlength="280">${escapeHTML(profile.bio || "")}</textarea></label>` +
        `<label class="auth-field"><span>${escapeHTML(t("accountRobloxIdLabel"))}</span>` +
        `<input type="text" id="accountRobloxUserId" inputmode="numeric" maxlength="20" value="${escapeHTML(robloxValue)}"></label>` +
        `<p id="accountProfileError" class="auth-error" role="alert" hidden></p>` +
        `<div class="account-form-actions"><button type="submit" id="accountProfileSave" class="primary-button">${escapeHTML(t("accountSaveProfile"))}</button></div>` +
        `</form>` +
        `</div>`
    );
}

async function loadAuthProviders() {
    try {
        const response = await fetch(`${BACKEND_URL}/api/auth/providers`, {
            cache: "no-store",
            credentials: "include"
        });
        const data = await readJsonSafe(response);
        if (response.ok && data) {
            authProviders = {
                passkeys: Boolean(data.passkeys),
                discord: Boolean(data.discord),
                authEnabled: Boolean(data.authEnabled)
            };
        } else {
            authProviders = { passkeys: false, discord: false, authEnabled: false };
        }
    } catch {
        authProviders = { passkeys: false, discord: false, authEnabled: false };
    }
    updateAuthProviderUI();
    if (accountState.username) {
        renderAccountPanel();
    }
}

function updateAuthProviderUI() {
    const container = document.getElementById("authProviders");
    const passkeyBtn = document.getElementById("passkeySignInBtn");
    const discordBtn = document.getElementById("discordLoginBtn");
    const hint = document.getElementById("authPasskeyHint");
    const passkeySupported = supportsPasskeys();
    const showPasskey = Boolean(authProviders.passkeys && passkeySupported);
    const showHint = Boolean(authProviders.passkeys && !passkeySupported);
    const showDiscord = Boolean(authProviders.discord);

    if (passkeyBtn) {
        passkeyBtn.hidden = !showPasskey;
        passkeyBtn.disabled = authPasskeyBusy;
    }
    if (discordBtn) {
        discordBtn.hidden = !showDiscord;
        discordBtn.href = `${BACKEND_URL}/api/auth/discord/start?mode=login`;
    }
    if (hint) {
        hint.hidden = !showHint;
    }
    if (container) {
        container.hidden = !(showPasskey || showHint || showDiscord);
    }
}

function handleOAuthQueryFlags() {
    const params = new URLSearchParams(location.search || "");
    if (!params.has("oauth") && !params.has("oauth_error")) {
        return;
    }
    const errorCode = params.get("oauth_error");
    const success = params.get("oauth");
    if (errorCode) {
        const keyMap = {
            discord_email_in_use: "oauthErrorDiscordEmailInUse",
            discord_already_linked: "oauthErrorDiscordAlreadyLinked",
            invalid_state: "oauthErrorInvalidState",
            missing_code: "oauthErrorMissingCode",
            discord_exchange_failed: "oauthErrorExchangeFailed",
            discord_profile_failed: "oauthErrorProfileFailed",
            auth_required: "oauthErrorAuthRequired",
            discord_denied: "oauthErrorDenied",
            discord_error: "oauthErrorDiscord",
            discord_signup_failed: "oauthErrorSignupFailed"
        };
        showToast("error", t(keyMap[errorCode] || "oauthErrorGeneric"));
    } else if (success === "linked") {
        showToast("success", t("accountOauthLinkedToast"));
    } else if (success) {
        showToast("success", t("oauthSuccessToast"));
    }
    const cleanUrl = `${location.pathname}${location.hash || ""}`;
    history.replaceState({}, "", cleanUrl || "/");
}

async function finishAuthSignIn(data, message) {
    currentAuthUser = data.user || currentAuthUser;
    closeAuthModal();
    renderSidebarAccount();
    await hydrateAccountPrefs(true);
    const username = (currentAuthUser && currentAuthUser.username) || "";
    showToast("success", message || t("authWelcome", { username }));
    if (isAdminPath()) {
        await handleAdminRoute();
    } else if (accountState.username) {
        await loadAccountProfile(accountState.username);
    }
}

async function signInWithPasskey() {
    if (authPasskeyBusy) {
        return;
    }
    if (!supportsPasskeys()) {
        showAuthError(t("authPasskeyUnsupported"));
        return;
    }
    const identifier = authModalMode === "login"
        ? (document.getElementById("authIdentifier")?.value || "").trim()
        : "";
    const button = document.getElementById("passkeySignInBtn");
    const labelSpan = button ? button.querySelector("span") : null;
    authPasskeyBusy = true;
    if (button) button.disabled = true;
    if (labelSpan) labelSpan.textContent = t("authPasskeyWorking");
    hideAuthError();

    try {
        const optionsResponse = await authApiFetch("/api/auth/passkey/options", {
            method: "POST",
            body: JSON.stringify(identifier ? { identifier } : {})
        });
        const optionsData = await readJsonSafe(optionsResponse);
        if (!optionsResponse.ok || !optionsData || !optionsData.success || !optionsData.options) {
            showAuthError((optionsData && optionsData.message) || t("authPasskeyError"));
            return;
        }
        const publicKey = normalizeWebAuthnRequestOptions(optionsData.options);
        const credential = await navigator.credentials.get({ publicKey });
        const serialized = serializeAuthenticationCredential(credential);
        if (!serialized) {
            showAuthError(t("authPasskeyError"));
            return;
        }
        const verifyResponse = await authApiFetch("/api/auth/passkey/verify", {
            method: "POST",
            body: JSON.stringify({ response: serialized })
        });
        const verifyData = await readJsonSafe(verifyResponse);
        if (!verifyResponse.ok || !verifyData || !verifyData.success) {
            showAuthError((verifyData && verifyData.message) || t("authPasskeyError"));
            return;
        }
        await finishAuthSignIn(verifyData, verifyData.message || t("authPasskeySuccess"));
    } catch (error) {
        if (error && (error.name === "NotAllowedError" || error.name === "AbortError")) {
            showAuthError(t("authPasskeyCancelled"));
        } else {
            showAuthError(t("authPasskeyError"));
        }
    } finally {
        authPasskeyBusy = false;
        if (button) button.disabled = false;
        if (labelSpan) labelSpan.textContent = t("authPasskeySignIn");
    }
}

async function loadAccountPasskeys() {
    accountState.passkeysLoading = true;
    accountState.passkeysError = null;
    renderAccountPanel();
    try {
        const response = await authApiFetch("/api/account/passkeys");
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            accountState.passkeys = [];
            accountState.passkeysError =
                (data && data.message) || t("accountPasskeyListUnavailable");
        } else {
            accountState.passkeys = Array.isArray(data.passkeys) ? data.passkeys : [];
        }
    } catch {
        accountState.passkeys = [];
        accountState.passkeysError = t("authOffline");
    } finally {
        accountState.passkeysLoading = false;
        accountState.passkeysLoaded = true;
        renderAccountPanel();
    }
}

async function loadAccountOauth() {
    accountState.oauthLoading = true;
    accountState.oauthError = null;
    renderAccountPanel();
    try {
        const response = await authApiFetch("/api/account/oauth");
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            accountState.oauthAccounts = [];
            accountState.oauthError =
                (data && data.message) || t("accountOauthUnavailable");
        } else {
            const list = Array.isArray(data.accounts)
                ? data.accounts
                : Array.isArray(data.providers)
                    ? data.providers
                    : [];
            accountState.oauthAccounts = list;
        }
    } catch {
        accountState.oauthAccounts = [];
        accountState.oauthError = t("authOffline");
    } finally {
        accountState.oauthLoading = false;
        accountState.oauthLoaded = true;
        renderAccountPanel();
    }
}

async function loadSecurityData() {
    await Promise.all([
        loadAccountSessions(),
        loadAccountPasskeys(),
        loadAccountOauth()
    ]);
}

async function handleAddPasskey(form) {
    const labelInput = document.getElementById("accountPasskeyLabel");
    const label = (labelInput?.value || "").trim();
    if (label.length > 64) {
        setAccountFormMessage("accountPasskeyError", t("accountPasskeyInvalidLabel"));
        return;
    }
    if (!authProviders.passkeys) {
        setAccountFormMessage("accountPasskeyError", t("accountPasskeyUnavailable"));
        return;
    }
    if (!supportsPasskeyRegistration()) {
        setAccountFormMessage("accountPasskeyError", t("accountPasskeyUnsupported"));
        return;
    }

    setAccountFormMessage("accountPasskeyError", "");
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = t("accountPasskeyAdding");
    }
    try {
        const optionsResponse = await authApiFetch("/api/account/passkeys/options", {
            method: "POST",
            body: "{}"
        });
        const optionsData = await readJsonSafe(optionsResponse);
        if (!optionsResponse.ok || !optionsData || !optionsData.success || !optionsData.options) {
            setAccountFormMessage(
                "accountPasskeyError",
                (optionsData && optionsData.message) || t("authPasskeyError")
            );
            return;
        }
        const publicKey = normalizeWebAuthnCreationOptions(optionsData.options);
        const credential = await navigator.credentials.create({ publicKey });
        const serialized = serializeRegistrationCredential(credential);
        if (!serialized) {
            setAccountFormMessage("accountPasskeyError", t("authPasskeyError"));
            return;
        }
        const verifyResponse = await authApiFetch("/api/account/passkeys/verify", {
            method: "POST",
            body: JSON.stringify({
                response: serialized,
                ...(label ? { label } : {})
            })
        });
        const verifyData = await readJsonSafe(verifyResponse);
        if (!verifyResponse.ok || !verifyData || !verifyData.success) {
            setAccountFormMessage(
                "accountPasskeyError",
                (verifyData && verifyData.message) || t("authPasskeyError")
            );
            return;
        }
        form.reset();
        showToast("success", verifyData.message || t("accountPasskeyAdded"));
        await loadAccountPasskeys();
    } catch (error) {
        if (error && (error.name === "NotAllowedError" || error.name === "AbortError")) {
            setAccountFormMessage("accountPasskeyError", t("authPasskeyCancelled"));
        } else {
            setAccountFormMessage("accountPasskeyError", t("authPasskeyError"));
        }
    } finally {
        if (submitBtn && submitBtn.isConnected) {
            submitBtn.disabled = !(authProviders.passkeys && supportsPasskeyRegistration());
            submitBtn.textContent = t("accountPasskeyAdd");
        }
    }
}

async function handleRenamePasskey(publicId, form) {
    const input = form ? form.querySelector("[data-passkey-label-input]") : null;
    const label = (input?.value || "").trim();
    if (label.length < 1 || label.length > 64) {
        showToast("error", t("accountPasskeyInvalidLabel"));
        return;
    }
    try {
        const response = await authApiFetch(
            `/api/account/passkeys/${encodeURIComponent(publicId)}`,
            { method: "PATCH", body: JSON.stringify({ label }) }
        );
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("authGenericError"));
            return;
        }
        showToast("success", data.message || t("accountPasskeyRenamed"));
        await loadAccountPasskeys();
    } catch {
        showToast("error", t("authOffline"));
    }
}

async function removePasskey(publicId) {
    if (!publicId) {
        return;
    }
    try {
        const response = await authApiFetch(
            `/api/account/passkeys/${encodeURIComponent(publicId)}`,
            { method: "DELETE" }
        );
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("authGenericError"));
            await loadAccountPasskeys();
            return;
        }
        showToast("success", data.message || t("accountPasskeyRemoved"));
        await loadAccountPasskeys();
    } catch {
        showToast("error", t("authOffline"));
    }
}

async function unlinkOauthProvider(provider) {
    if (!provider) {
        return;
    }
    try {
        const response = await authApiFetch(
            `/api/account/oauth/${encodeURIComponent(provider)}`,
            { method: "DELETE" }
        );
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("authGenericError"));
            await loadAccountOauth();
            return;
        }
        showToast("success", data.message || t("accountOauthUnlinkedToast"));
        await Promise.all([loadAccountOauth(), loadAccountPasskeys()]);
    } catch {
        showToast("error", t("authOffline"));
    }
}

function supportsPasskeys() {
    return typeof window !== "undefined" &&
        typeof window.PublicKeyCredential !== "undefined" &&
        typeof navigator !== "undefined" &&
        Boolean(navigator.credentials) &&
        typeof navigator.credentials.get === "function";
}

function supportsPasskeyRegistration() {
    return supportsPasskeys() && typeof navigator.credentials.create === "function";
}

function passkeyLastLoginBlocked() {
    const hasPassword = !currentAuthUser || currentAuthUser.hasPassword !== false;
    return !hasPassword && accountState.passkeys.length <= 1 && accountState.oauthAccounts.length === 0;
}

function oauthLastLoginBlocked() {
    const hasPassword = !currentAuthUser || currentAuthUser.hasPassword !== false;
    return !hasPassword && accountState.passkeys.length === 0 && accountState.oauthAccounts.length <= 1;
}

function renderAccountPasskeysList() {
    if (accountState.passkeysLoading) {
        return `<p class="account-hint">${escapeHTML(t("accountPasskeyLoading"))}</p>`;
    }
    if (accountState.passkeysError) {
        return `<p class="auth-error" role="alert">${escapeHTML(accountState.passkeysError)}</p>`;
    }
    if (!accountState.passkeys.length) {
        return `<p class="account-hint">${escapeHTML(t("accountPasskeyEmpty"))}</p>`;
    }
    const blocked = passkeyLastLoginBlocked();
    const items = accountState.passkeys.map((passkey) => {
        const label = passkey.label || t("accountPasskeyDefaultName");
        const deviceText = passkey.deviceType === "multiDevice"
            ? t("accountPasskeyMultiDevice")
            : passkey.deviceType === "singleDevice"
                ? t("accountPasskeySingleDevice")
                : "";
        const lastUsed = passkey.lastUsedAt
            ? formatAccountDateTime(passkey.lastUsedAt)
            : t("accountPasskeyNeverUsed");
        const meta = [
            deviceText,
            passkey.backedUp ? t("accountPasskeyBackedUp") : "",
            `${t("accountPasskeyLastUsed")}: ${lastUsed}`,
            `${t("accountPasskeyCreated")}: ${formatAccountDate(passkey.createdAt)}`
        ].filter(Boolean).join(" · ");
        return (
            `<li class="passkey-item" data-passkey-public-id="${escapeHTML(passkey.publicId)}">` +
            `<div class="passkey-item-main">` +
            `<div class="passkey-item-title">${escapeHTML(label)}</div>` +
            `<div class="passkey-item-meta">${escapeHTML(meta)}</div>` +
            `</div>` +
            `<form class="passkey-rename-form" data-passkey-rename-form="${escapeHTML(passkey.publicId)}">` +
            `<input type="text" maxlength="64" value="${escapeHTML(passkey.label || "")}" data-passkey-label-input aria-label="${escapeHTML(t("accountPasskeyLabel"))}" autocomplete="off">` +
            `<button type="submit" class="account-back-btn">${escapeHTML(t("accountPasskeyRename"))}</button>` +
            `</form>` +
            `<button type="button" class="account-danger-btn" data-passkey-remove="${escapeHTML(passkey.publicId)}"${blocked ? ` disabled title="${escapeHTML(t("accountPasskeyLastMethod"))}"` : ""}>${escapeHTML(t("accountPasskeyRemove"))}</button>` +
            `</li>`
        );
    }).join("");
    return `<ul class="passkey-list">${items}</ul>`;
}

function renderOwnerPasskeysContent() {
    const configured = Boolean(authProviders.passkeys);
    const supported = supportsPasskeyRegistration();
    const canAdd = configured && supported;
    const unavailableKey = !configured
        ? "accountPasskeyUnavailable"
        : (!supported ? "accountPasskeyUnsupported" : null);
    return (
        `<div class="account-passkeys">` +
        `<div class="account-sessions-header"><h3>${escapeHTML(t("accountPasskeysTitle"))}</h3></div>` +
        `<p class="account-hint">${escapeHTML(t("accountPasskeysHint"))}</p>` +
        (unavailableKey
            ? `<p class="account-hint">${escapeHTML(t(unavailableKey))}</p>`
            : "") +
        `<form id="accountPasskeyForm" class="account-form passkey-add-form" novalidate>` +
        `<label class="auth-field"><span>${escapeHTML(t("accountPasskeyLabel"))}</span>` +
        `<input type="text" id="accountPasskeyLabel" maxlength="64" autocomplete="off" placeholder="${escapeHTML(t("accountPasskeyLabelPlaceholder"))}"></label>` +
        `<p id="accountPasskeyError" class="auth-error" role="alert" hidden></p>` +
        `<div class="account-form-actions"><button type="submit" id="accountPasskeyAdd" class="primary-button"${canAdd ? "" : " disabled"}>${escapeHTML(t("accountPasskeyAdd"))}</button></div>` +
        `</form>` +
        `<div id="accountPasskeysList">${renderAccountPasskeysList()}</div>` +
        `</div>`
    );
}

function renderOwnerOauthContent() {
    const discord = accountState.oauthAccounts.find((account) => account.provider === "discord");
    const configured = Boolean(authProviders.discord);
    const blocked = oauthLastLoginBlocked();
    let action;
    if (discord) {
        action = `<button type="button" class="account-danger-btn" data-oauth-unlink="discord"${blocked ? ` disabled title="${escapeHTML(t("accountOauthLastMethod"))}"` : ""}>${escapeHTML(t("accountOauthUnlink"))}</button>`;
    } else if (configured) {
        action = `<a class="account-back-btn oauth-link-btn" href="${escapeHTML(BACKEND_URL + "/api/auth/discord/start?mode=link")}">${escapeHTML(t("accountOauthLinkDiscord"))}</a>`;
    } else {
        action = `<span class="account-hint">${escapeHTML(t("accountOauthNotConfigured"))}</span>`;
    }

    let body;
    if (accountState.oauthLoading) {
        body = `<p class="account-hint">${escapeHTML(t("accountOauthLoading"))}</p>`;
    } else if (accountState.oauthError) {
        body = `<p class="auth-error" role="alert">${escapeHTML(accountState.oauthError)}</p>`;
    } else {
        body =
            `<div class="oauth-provider-row" data-oauth-provider="discord">` +
            `<div class="oauth-provider-main">` +
            `<strong>${escapeHTML(t("accountOauthDiscord"))}</strong>` +
            `<span class="oauth-provider-status">${escapeHTML(discord ? t("accountOauthLinkedAs", { username: discord.providerUsername || "" }) : t("accountOauthNotLinked"))}</span>` +
            `</div>` +
            `<div class="oauth-provider-action">${action}</div>` +
            `</div>`;
    }

    return (
        `<div class="account-oauth">` +
        `<div class="account-sessions-header"><h3>${escapeHTML(t("accountOauthTitle"))}</h3></div>` +
        `<p class="account-hint">${escapeHTML(t("accountOauthHint"))}</p>` +
        `<div id="accountOauthList">${body}</div>` +
        `</div>`
    );
}

function renderOwnerSecurityContent() {
    return (
        `<div class="account-overview" role="tabpanel">` +
        `<form id="accountPasswordForm" class="account-form" novalidate>` +
        `<h3>${escapeHTML(t("accountChangePassword"))}</h3>` +
        `<label class="auth-field"><span>${escapeHTML(t("accountCurrentPassword"))}</span>` +
        `<input type="password" id="accountCurrentPassword" autocomplete="current-password" maxlength="128"></label>` +
        `<label class="auth-field"><span>${escapeHTML(t("accountNewPassword"))}</span>` +
        `<input type="password" id="accountNewPassword" autocomplete="new-password" maxlength="128"></label>` +
        `<label class="auth-field"><span>${escapeHTML(t("accountConfirmPassword"))}</span>` +
        `<input type="password" id="accountConfirmPassword" autocomplete="new-password" maxlength="128"></label>` +
        `<p id="accountPasswordError" class="auth-error" role="alert" hidden></p>` +
        `<div class="account-form-actions"><button type="submit" id="accountPasswordSave" class="primary-button">${escapeHTML(t("accountUpdatePassword"))}</button></div>` +
        `</form>` +
        `<div class="account-sessions">` +
        `<div class="account-sessions-header">` +
        `<h3>${escapeHTML(t("accountActiveSessions"))}</h3>` +
        `<button type="button" class="account-danger-btn" data-account-action="revoke-others">${escapeHTML(t("accountRevokeOthers"))}</button>` +
        `</div>` +
        `<div id="accountSessionsList">${renderAccountSessionsList()}</div>` +
        `</div>` +
        renderOwnerPasskeysContent() +
        renderOwnerOauthContent() +
        `</div>`
    );
}

function renderOwnerPreferencesContent() {
    const prefs = typeof getCurrentPrefsSnapshot === "function"
        ? getCurrentPrefsSnapshot()
        : {};
    const themeKeyMap = { dark: "themeObsidian", light: "themeDaylight", blue: "themeMidnight" };
    const accentKeyMap = {
        blue: "accentBlue",
        violet: "accentViolet",
        cyan: "accentCyan",
        emerald: "accentEmerald",
        amber: "accentAmber",
        rose: "accentRose",
        mono: "accentMono"
    };
    const formatKeyMap = { glb: "formatGlb", obj: "formatObj", gltf: "formatGltf", fbx: "formatFbx" };
    const qualityKeys = [
        "meshQualityDefault",
        "meshQualityLow",
        "meshQualityMedium",
        "meshQualityHigh",
        "meshQualityExtreme"
    ];
    const subdivisionIndex = Math.min(4, Math.max(0, Number(prefs.subdivision) || 0));
    const boolLabel = (value) =>
        value === true || value === "true" ? t("accountEnabled") : t("accountDisabled");
    const facts = [
        accountFact(t("settingsTheme"), t(themeKeyMap[prefs.theme] || "themeObsidian")),
        accountFact(t("settingsAccent"), t(accentKeyMap[prefs.accent] || "accentBlue")),
        accountFact(t("settingsPreferredFormat"), t(formatKeyMap[prefs.format] || "formatGlb")),
        accountFact(t("settingsPreferredMeshQuality"), t(qualityKeys[subdivisionIndex])),
        accountFact(
            t("settingsPreferredRigVersion"),
            t(prefs.rigVersion === "standard" ? "rigVersionStandard" : "rigVersionClassic")
        ),
        accountFact(t("settingsBendAllByDefault"), boolLabel(prefs.bendAllByDefault)),
        accountFact(t("settingsAutoRigByDefault"), boolLabel(prefs.autoRigByDefault)),
        accountFact(t("settingsCustomFilename"), prefs.exportName || "")
    ].join("");

    return (
        `<div class="account-overview" role="tabpanel">` +
        `<p class="account-hint">${escapeHTML(t("accountPrefsSyncHint"))}</p>` +
        `<h3 class="account-subheading">${escapeHTML(t("accountSyncedPrefs"))}</h3>` +
        `<dl class="account-facts" id="accountPreferencesFacts">${facts}</dl>` +
        `<div class="account-form-actions">` +
        `<button type="button" class="account-back-btn" data-account-action="sync-prefs">${escapeHTML(t("accountSyncNow"))}</button>` +
        `</div>` +
        `</div>`
    );
}

function formatAccountDateTime(value) {
    if (!value) {
        return "—";
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return "—";
    }
    try {
        return new Intl.DateTimeFormat(getCurrentLang() === "id" ? "id-ID" : "en-US", {
            year: "numeric",
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit"
        }).format(date);
    } catch {
        return date.toISOString();
    }
}

function apiKeyStatusLabel(status) {
    if (status === "revoked") {
        return t("accountApiKeyStatusRevoked");
    }
    if (status === "expired") {
        return t("accountApiKeyStatusExpired");
    }
    return t("accountApiKeyStatusActive");
}

function renderApiKeyStatusPill(key) {
    const status = apiKeyDisplayStatus(key);
    return `<span class="api-key-pill is-${status}">${escapeHTML(apiKeyStatusLabel(status))}</span>`;
}

function renderAccountApiKeysList() {
    if (accountState.apiKeysLoading) {
        return `<p class="account-hint">${escapeHTML(t("accountApiKeyLoading"))}</p>`;
    }
    if (accountState.apiKeysError) {
        return `<p class="auth-error" role="alert">${escapeHTML(accountState.apiKeysError)}</p>`;
    }
    if (!accountState.apiKeys.length) {
        return `<p class="account-hint">${escapeHTML(t("accountApiKeyEmpty"))}</p>`;
    }

    const items = accountState.apiKeys.map((key) => {
        const status = apiKeyDisplayStatus(key);
        const prefix = key.keyPrefix ? `${key.keyPrefix}…` : "—";
        const lastUsed = key.lastUsedAt
            ? formatAccountDateTime(key.lastUsedAt)
            : t("accountApiKeyNeverUsed");
        const expires = key.expiresAt
            ? formatAccountDateTime(key.expiresAt)
            : t("accountApiKeyNeverExpires");
        const meta = [
            `${t("accountApiKeyUsage")}: ${Number(key.requestCount) || 0}`,
            `${t("accountApiKeyLastUsed")}: ${lastUsed}`,
            `${t("accountApiKeyExpires")}: ${expires}`
        ].join(" · ");
        const revokeBtn = status === "active"
            ? `<button type="button" class="account-danger-btn" data-api-key-revoke="${escapeHTML(key.publicId)}">${escapeHTML(t("accountRevoke"))}</button>`
            : "";
        return (
            `<li class="api-key-item" data-api-key-public-id="${escapeHTML(key.publicId)}">` +
            `<div class="api-key-item-main">` +
            `<div class="api-key-item-title">${escapeHTML(key.name || "—")} ${renderApiKeyStatusPill(key)}</div>` +
            `<div class="api-key-item-prefix account-mono">${escapeHTML(prefix)}</div>` +
            `<div class="api-key-item-meta">${escapeHTML(meta)}</div>` +
            `</div>` +
            revokeBtn +
            `</li>`
        );
    }).join("");
    return `<ul class="api-key-list">${items}</ul>`;
}

function renderOwnerApiKeysContent() {
    const reveal = accountState.createdApiKey
        ? (
            `<div class="api-key-reveal" id="accountApiKeyReveal" role="status">` +
            `<h3>${escapeHTML(t("accountApiKeyCreatedTitle"))}</h3>` +
            `<p class="api-key-reveal-warning">${escapeHTML(t("accountApiKeyCreatedWarning"))}</p>` +
            `<div class="api-key-reveal-value"><code id="accountApiKeyRaw">${escapeHTML(accountState.createdApiKey.raw)}</code></div>` +
            `<div class="account-form-actions">` +
            `<button type="button" class="primary-button" data-account-action="copy-api-key">${escapeHTML(t("accountApiKeyCopy"))}</button>` +
            `<button type="button" class="account-back-btn" data-account-action="dismiss-api-key">${escapeHTML(t("accountApiKeyDismiss"))}</button>` +
            `</div>` +
            `</div>`
        )
        : "";
    const expiryOptions = [
        ["", t("accountApiKeyExpiryNever")],
        ["7", t("accountApiKeyExpiryDays", { count: 7 })],
        ["30", t("accountApiKeyExpiryDays", { count: 30 })],
        ["90", t("accountApiKeyExpiryDays", { count: 90 })],
        ["365", t("accountApiKeyExpiryDays", { count: 365 })]
    ].map(([value, label]) =>
        `<option value="${escapeHTML(value)}">${escapeHTML(label)}</option>`
    ).join("");

    return (
        `<div class="account-overview" role="tabpanel">` +
        `<p class="account-hint">${escapeHTML(t("accountApiKeysHint"))}</p>` +
        reveal +
        `<form id="accountApiKeyForm" class="account-form" novalidate>` +
        `<h3>${escapeHTML(t("accountCreateApiKey"))}</h3>` +
        `<label class="auth-field"><span>${escapeHTML(t("accountApiKeyName"))}</span>` +
        `<input type="text" id="accountApiKeyName" maxlength="64" autocomplete="off" placeholder="${escapeHTML(t("accountApiKeyNamePlaceholder"))}"></label>` +
        `<label class="auth-field"><span>${escapeHTML(t("accountApiKeyExpiry"))}</span>` +
        `<select id="accountApiKeyExpiry">${expiryOptions}</select></label>` +
        `<p id="accountApiKeyError" class="auth-error" role="alert" hidden></p>` +
        `<div class="account-form-actions"><button type="submit" id="accountApiKeyCreate" class="primary-button">${escapeHTML(t("accountApiKeyCreate"))}</button></div>` +
        `</form>` +
        `<div class="account-api-keys" id="accountApiKeysList">${renderAccountApiKeysList()}</div>` +
        `</div>`
    );
}

function adminHealthCard(labelKey, value) {
    return (
        `<div class="admin-health-card">` +
        `<span class="admin-health-label">${escapeHTML(t(labelKey))}</span>` +
        `<strong class="admin-health-value">${escapeHTML(value === null || value === undefined || value === "" ? "—" : String(value))}</strong>` +
        `</div>`
    );
}

function renderAdminUsersContent() {
    const state = adminState.users;
    const roleOptions = [
        ["", t("adminFilterAllRoles")],
        ["user", t("accountRoleUser")],
        ["admin", t("accountRoleAdmin")]
    ].map(([value, label]) =>
        `<option value="${escapeHTML(value)}"${state.role === value ? " selected" : ""}>${escapeHTML(label)}</option>`
    ).join("");
    const statusOptions = [
        ["", t("adminFilterAllStatuses")],
        ["active", t("accountStatusActive")],
        ["suspended", t("accountStatusSuspended")]
    ].map(([value, label]) =>
        `<option value="${escapeHTML(value)}"${state.status === value ? " selected" : ""}>${escapeHTML(label)}</option>`
    ).join("");

    let body;
    if (state.loading) {
        body = `<p class="account-hint">${escapeHTML(t("adminLoading"))}</p>`;
    } else if (state.error) {
        body = `<p class="auth-error" role="alert">${escapeHTML(state.error)}</p>`;
    } else if (!state.items.length) {
        body = `<p class="account-hint">${escapeHTML(t("adminNoUsers"))}</p>`;
    } else {
        const selfPublicId = currentAuthUser ? currentAuthUser.publicId : null;
        body = `<div class="admin-card-list">` + state.items.map((user) => {
            const isSelf = Boolean(selfPublicId && user.publicId === selfPublicId);
            const isAdmin = user.role === "admin";
            const isSuspended = user.status === "suspended";
            const nextRole = isAdmin ? "user" : "admin";
            const nextStatus = isSuspended ? "active" : "suspended";
            const disableDemote = isSelf && nextRole !== "admin";
            const disableSuspend = isSelf && nextStatus !== "active";
            return (
                `<div class="admin-card admin-user-card" data-admin-user="${escapeHTML(user.publicId)}">` +
                `<div class="admin-card-head">` +
                `<div class="admin-card-title">${escapeHTML(user.displayName || user.username || "—")} <span class="admin-handle">@${escapeHTML(user.username || "")}</span></div>` +
                `<div class="admin-card-pills">` +
                `<span class="admin-pill ${isAdmin ? "is-admin" : ""}">${escapeHTML(isAdmin ? t("accountRoleAdmin") : t("accountRoleUser"))}</span>` +
                `<span class="admin-pill ${isSuspended ? "is-suspended" : "is-active"}">${escapeHTML(isSuspended ? t("accountStatusSuspended") : t("accountStatusActive"))}</span>` +
                `</div>` +
                `</div>` +
                `<div class="admin-card-meta">` +
                `${escapeHTML(user.email || "—")} · ${escapeHTML(user.publicId || "—")}` +
                `</div>` +
                `<div class="admin-card-meta">` +
                `${escapeHTML(t("adminActiveKeys"))}: ${Number(user.activeKeyCount) || 0} · ` +
                `${escapeHTML(t("adminActiveSessions"))}: ${Number(user.activeSessionCount) || 0} · ` +
                `${escapeHTML(t("accountJoinedLabel"))}: ${escapeHTML(formatAccountDate(user.createdAt))}` +
                `</div>` +
                (isSelf ? `<p class="admin-self-hint">${escapeHTML(t("adminSelfActionHint"))}</p>` : "") +
                `<div class="admin-card-actions">` +
                `<button type="button" class="account-back-btn" data-admin-action="toggle-role" data-user-public-id="${escapeHTML(user.publicId)}" data-next-role="${escapeHTML(nextRole)}"${disableDemote ? " disabled" : ""}>${escapeHTML(isAdmin ? t("adminDemote") : t("adminPromote"))}</button>` +
                `<button type="button" class="account-back-btn" data-admin-action="toggle-status" data-user-public-id="${escapeHTML(user.publicId)}" data-next-status="${escapeHTML(nextStatus)}"${disableSuspend ? " disabled" : ""}>${escapeHTML(isSuspended ? t("adminUnsuspend") : t("adminSuspend"))}</button>` +
                `<button type="button" class="account-danger-btn" data-admin-action="revoke-user-sessions" data-user-public-id="${escapeHTML(user.publicId)}">${escapeHTML(t("adminForceLogout"))}</button>` +
                `</div>` +
                `</div>`
            );
        }).join("") + `</div>`;
    }

    return (
        `<div class="account-overview admin-tab-content" role="tabpanel">` +
        `<form id="adminUserFilters" class="admin-toolbar">` +
        `<input type="text" id="adminUserSearch" placeholder="${escapeHTML(t("adminSearchUsersPlaceholder"))}" value="${escapeHTML(state.q)}" autocomplete="off">` +
        `<select id="adminUserRoleFilter" aria-label="${escapeHTML(t("accountRoleLabel"))}">${roleOptions}</select>` +
        `<select id="adminUserStatusFilter" aria-label="${escapeHTML(t("accountStatusLabel"))}">${statusOptions}</select>` +
        `<button type="submit" class="account-back-btn">${escapeHTML(t("adminApply"))}</button>` +
        `<button type="button" class="account-back-btn" data-admin-action="refresh-users">${escapeHTML(t("adminRefresh"))}</button>` +
        `</form>` +
        `<div id="adminUsersList">${body}</div>` +
        `</div>`
    );
}

function renderAdminApiKeysContent() {
    const state = adminState.keys;
    const statusOptions = [
        ["", t("adminFilterAllStatuses")],
        ["active", t("accountApiKeyStatusActive")],
        ["revoked", t("accountApiKeyStatusRevoked")],
        ["expired", t("accountApiKeyStatusExpired")]
    ].map(([value, label]) =>
        `<option value="${escapeHTML(value)}"${state.status === value ? " selected" : ""}>${escapeHTML(label)}</option>`
    ).join("");

    let body;
    if (state.loading) {
        body = `<p class="account-hint">${escapeHTML(t("adminLoading"))}</p>`;
    } else if (state.error) {
        body = `<p class="auth-error" role="alert">${escapeHTML(state.error)}</p>`;
    } else if (!state.items.length) {
        body = `<p class="account-hint">${escapeHTML(t("adminNoApiKeys"))}</p>`;
    } else {
        body = `<div class="admin-card-list">` + state.items.map((key) => {
            const status = apiKeyDisplayStatus(key);
            const prefix = key.keyPrefix ? `${key.keyPrefix}…` : "—";
            const lastUsed = key.lastUsedAt
                ? formatAccountDateTime(key.lastUsedAt)
                : t("accountApiKeyNeverUsed");
            const expires = key.expiresAt
                ? formatAccountDateTime(key.expiresAt)
                : t("accountApiKeyNeverExpires");
            const revokeBtn = status === "revoked"
                ? ""
                : `<button type="button" class="account-danger-btn" data-admin-action="revoke-admin-key" data-key-public-id="${escapeHTML(key.publicId)}">${escapeHTML(t("accountRevoke"))}</button>`;
            return (
                `<div class="admin-card admin-key-card" data-admin-key="${escapeHTML(key.publicId)}">` +
                `<div class="admin-card-head">` +
                `<div class="admin-card-title">${escapeHTML(key.name || "—")}</div>` +
                `<div class="admin-card-pills">${renderApiKeyStatusPill(key)}</div>` +
                `</div>` +
                `<div class="admin-card-meta">` +
                `<span class="account-mono">${escapeHTML(prefix)}</span> · ` +
                `${escapeHTML(key.ownerUsername || "—")} · ${escapeHTML(key.publicId || "—")}` +
                `</div>` +
                `<div class="admin-card-meta">` +
                `${escapeHTML(t("accountApiKeyUsage"))}: ${Number(key.requestCount) || 0} · ` +
                `${escapeHTML(t("accountApiKeyLastUsed"))}: ${escapeHTML(lastUsed)} · ` +
                `${escapeHTML(t("accountApiKeyExpires"))}: ${escapeHTML(expires)}` +
                `</div>` +
                `<div class="admin-card-actions">${revokeBtn}</div>` +
                `</div>`
            );
        }).join("") + `</div>`;
    }

    return (
        `<div class="account-overview admin-tab-content" role="tabpanel">` +
        `<form id="adminApiKeyFilters" class="admin-toolbar">` +
        `<input type="text" id="adminApiKeySearch" placeholder="${escapeHTML(t("adminSearchKeysPlaceholder"))}" value="${escapeHTML(state.q)}" autocomplete="off">` +
        `<select id="adminApiKeyStatusFilter" aria-label="${escapeHTML(t("accountStatusLabel"))}">${statusOptions}</select>` +
        `<button type="submit" class="account-back-btn">${escapeHTML(t("adminApply"))}</button>` +
        `<button type="button" class="account-back-btn" data-admin-action="refresh-keys">${escapeHTML(t("adminRefresh"))}</button>` +
        `</form>` +
        `<div id="adminApiKeysList">${body}</div>` +
        `</div>`
    );
}

const ADMIN_AUDIT_ACTIONS = [
    "auth.register",
    "auth.login",
    "auth.logout",
    "profile_updated",
    "password_changed",
    "prefs_updated",
    "session_revoked",
    "api_key_created",
    "api_key_revoked",
    "admin_user_updated",
    "admin_sessions_revoked",
    "admin_api_key_revoked",
    "admin_promoted",
    "avatar_updated",
    "avatar_removed",
    "asset_published",
    "asset_updated",
    "asset_deleted",
    "asset_submitted",
    "asset_upload_rejected_validation",
    "admin_asset_moderated",
    "admin_asset_approved",
    "admin_asset_rejected"
];

function renderAdminAuditLogsContent() {
    const state = adminState.logs;
    const actionList = [...ADMIN_AUDIT_ACTIONS];
    if (state.action && !actionList.includes(state.action)) {
        actionList.push(state.action);
    }
    const actionOptions = [
        ["", t("adminFilterAnyAction")],
        ...actionList.map((action) => [action, action])
    ].map(([value, label]) =>
        `<option value="${escapeHTML(value)}"${state.action === value ? " selected" : ""}>${escapeHTML(label)}</option>`
    ).join("");

    let body;
    if (state.loading) {
        body = `<p class="account-hint">${escapeHTML(t("adminLoading"))}</p>`;
    } else if (state.error) {
        body = `<p class="auth-error" role="alert">${escapeHTML(state.error)}</p>`;
    } else if (!state.items.length) {
        body = `<p class="account-hint">${escapeHTML(t("adminNoAuditLogs"))}</p>`;
    } else {
        const rows = state.items.map((entry) => {
            const target = entry.targetType || entry.targetId
                ? `${entry.targetType || ""}:${entry.targetId || ""}`
                : "—";
            return (
                `<tr>` +
                `<td data-label="${escapeHTML(t("adminAuditTime"))}">${escapeHTML(formatAccountDateTime(entry.createdAt))}</td>` +
                `<td data-label="${escapeHTML(t("adminAuditActor"))}">${escapeHTML(entry.actorUsername || "—")}</td>` +
                `<td data-label="${escapeHTML(t("adminAuditAction"))}"><code>${escapeHTML(entry.action || "—")}</code></td>` +
                `<td data-label="${escapeHTML(t("adminAuditTarget"))}">${escapeHTML(target)}</td>` +
                `<td data-label="${escapeHTML(t("adminAuditMetadata"))}">${escapeHTML(formatAuditMetadata(entry.metadata))}</td>` +
                `</tr>`
            );
        }).join("");
        body =
            `<div class="admin-table-wrap">` +
            `<table class="admin-table">` +
            `<thead><tr>` +
            `<th>${escapeHTML(t("adminAuditTime"))}</th>` +
            `<th>${escapeHTML(t("adminAuditActor"))}</th>` +
            `<th>${escapeHTML(t("adminAuditAction"))}</th>` +
            `<th>${escapeHTML(t("adminAuditTarget"))}</th>` +
            `<th>${escapeHTML(t("adminAuditMetadata"))}</th>` +
            `</tr></thead>` +
            `<tbody>${rows}</tbody>` +
            `</table>` +
            `</div>`;
    }

    return (
        `<div class="account-overview admin-tab-content" role="tabpanel">` +
        `<form id="adminAuditFilters" class="admin-toolbar">` +
        `<select id="adminAuditActionFilter" aria-label="${escapeHTML(t("adminAuditAction"))}">${actionOptions}</select>` +
        `<button type="submit" class="account-back-btn">${escapeHTML(t("adminApply"))}</button>` +
        `<button type="button" class="account-back-btn" data-admin-action="refresh-logs">${escapeHTML(t("adminRefresh"))}</button>` +
        `</form>` +
        `<div id="adminAuditLogsList">${body}</div>` +
        `</div>`
    );
}

function renderAdminHealthContent() {
    const state = adminState.health;
    let body;
    if (state.loading) {
        body = `<p class="account-hint">${escapeHTML(t("adminLoading"))}</p>`;
    } else if (state.error) {
        body = `<p class="auth-error" role="alert">${escapeHTML(state.error)}</p>`;
    } else if (!state.data) {
        body = `<p class="account-hint">${escapeHTML(t("adminHealthUnavailable"))}</p>`;
    } else {
        const health = state.data;
        const db = health.db || {};
        const memory = health.memory || {};
        const workers = health.workerPool;
        const queues = health.queues || {};
        const cache = health.profileCache;
        const dbStatusKey = db.status === "ok"
            ? "adminHealthDbOk"
            : db.status === "error"
                ? "adminHealthDbError"
                : "adminHealthDbUnavailable";
        const dbText = `${t(dbStatusKey)}${Number.isFinite(db.latencyMs) ? ` (${db.latencyMs} ms)` : ""}`;
        const workerText = workers
            ? `${workers.active ?? 0} ${t("adminQueueActive")} / ${workers.idle ?? 0} idle / ${workers.size ?? 0} ${t("adminQueueMax")} / ${workers.queued ?? 0} ${t("adminQueueQueued")}`
            : "—";
        const queueLabels = {
            conversion: "adminQueueConversion",
            parts: "adminQueueParts",
            downloads: "adminQueueDownloads"
        };
        const queueText = Object.entries(queueLabels)
            .map(([name, labelKey]) => {
                const q = queues[name] || {};
                return `${t(labelKey)}: ${q.active ?? 0} ${t("adminQueueActive")}, ${q.queued ?? 0} ${t("adminQueueQueued")}, ${q.maxConcurrent ?? "—"} ${t("adminQueueMax")}`;
            })
            .join(" · ");
        const cacheText = cache
            ? `${cache.entries ?? 0} ${t("adminHealthEntries")} / ${cache.maxEntries ?? "—"} · ${t("adminHealthTtl")}: ${Math.round((Number(cache.ttlMs) || 0) / 1000)}s`
            : "—";

        body =
            `<div class="admin-health-grid">` +
            adminHealthCard("adminHealthVersion", health.version || "—") +
            adminHealthCard("adminHealthUptime", formatUptimeCompact(health.uptimeSeconds)) +
            adminHealthCard("adminHealthAuth", health.authEnabled ? t("accountEnabled") : t("accountDisabled")) +
            adminHealthCard("adminHealthDb", dbText) +
            adminHealthCard("adminHealthRss", formatBytesCompact(memory.rssBytes)) +
            adminHealthCard("adminHealthHeap", `${formatBytesCompact(memory.heapUsedBytes)} / ${formatBytesCompact(memory.heapTotalBytes)}`) +
            adminHealthCard("adminHealthWorkers", workerText) +
            adminHealthCard("adminHealthProfileCache", cacheText) +
            `</div>` +
            `<div class="admin-health-queues"><span class="admin-health-label">${escapeHTML(t("adminHealthQueues"))}</span>` +
            `<span class="admin-health-queue-text">${escapeHTML(queueText)}</span></div>`;
    }

    return (
        `<div class="account-overview admin-tab-content" role="tabpanel">` +
        `<div class="admin-toolbar">` +
        `<button type="button" class="account-back-btn" data-admin-action="refresh-health">${escapeHTML(t("adminRefresh"))}</button>` +
        `</div>` +
        `<div id="adminHealthContent">${body}</div>` +
        `</div>`
    );
}

function renderAdminAssetsContent() {
    const state = adminState.assets;
    const statusOptions = [
        ["", t("adminFilterAllStatuses")],
        ["active", t("accountStatusActive")],
        ["hidden", t("adminAssetStatusHidden")]
    ].map(([value, label]) =>
        `<option value="${escapeHTML(value)}"${state.status === value ? " selected" : ""}>${escapeHTML(label)}</option>`
    ).join("");

    let body;
    if (state.loading) {
        body = `<p class="account-hint">${escapeHTML(t("adminLoading"))}</p>`;
    } else if (state.error) {
        body = `<p class="auth-error" role="alert">${escapeHTML(state.error)}</p>`;
    } else if (!state.items.length) {
        body = `<p class="account-hint">${escapeHTML(t("adminNoAssets"))}</p>`;
    } else {
        const rows = state.items.map((asset) => {
            const isHidden = asset.moderationStatus === "hidden";
            const nextStatus = isHidden ? "active" : "hidden";
            const author = asset.author || {};
            const statusLabel = isHidden ? t("adminAssetStatusHidden") : t("accountStatusActive");
            const reason = asset.moderationReason
                ? `<div class="admin-asset-reason">${escapeHTML(t("accountAssetHiddenReason", { reason: asset.moderationReason }))}</div>`
                : "";
            return (
                `<tr data-admin-asset="${escapeHTML(asset.publicId)}">` +
                `<td data-label="${escapeHTML(t("adminAssetTitle"))}"><strong>${escapeHTML(asset.title || "—")}</strong><div class="admin-card-meta account-mono">${escapeHTML(asset.publicId || "")}</div>${reason}</td>` +
                `<td data-label="${escapeHTML(t("adminAssetAuthor"))}">@${escapeHTML(author.username || "—")}</td>` +
                `<td data-label="${escapeHTML(t("adminAssetVisibility"))}">${escapeHTML(asset.visibility === "unlisted" ? t("accountAssetStatusUnlisted") : t("accountAssetStatusPublic"))}</td>` +
                `<td data-label="${escapeHTML(t("adminAssetStatus"))}"><span class="asset-status-pill ${isHidden ? "is-hidden" : "is-public"}">${escapeHTML(statusLabel)}</span></td>` +
                `<td data-label="${escapeHTML(t("adminAssetLikes"))}">${Number(asset.likeCount) || 0}</td>` +
                `<td data-label="${escapeHTML(t("adminAssetActions"))}">` +
                `<div class="admin-moderation-controls">` +
                `<input type="text" id="adminAssetReason_${escapeHTML(asset.publicId)}" class="admin-moderation-reason" maxlength="200" placeholder="${escapeHTML(t("adminAssetModerationReasonPlaceholder"))}" autocomplete="off" aria-label="${escapeHTML(t("adminAssetModerationReason"))}">` +
                `<button type="button" class="${isHidden ? "account-back-btn" : "account-danger-btn"}" data-admin-action="moderate-asset" data-asset-public-id="${escapeHTML(asset.publicId)}" data-next-status="${nextStatus}">${escapeHTML(isHidden ? t("adminAssetRestore") : t("adminAssetHide"))}</button>` +
                `</div>` +
                `</td>` +
                `</tr>`
            );
        }).join("");
        body =
            `<div class="admin-table-wrap">` +
            `<table class="admin-table admin-assets-table">` +
            `<thead><tr>` +
            `<th>${escapeHTML(t("adminAssetTitle"))}</th>` +
            `<th>${escapeHTML(t("adminAssetAuthor"))}</th>` +
            `<th>${escapeHTML(t("adminAssetVisibility"))}</th>` +
            `<th>${escapeHTML(t("adminAssetStatus"))}</th>` +
            `<th>${escapeHTML(t("adminAssetLikes"))}</th>` +
            `<th>${escapeHTML(t("adminAssetActions"))}</th>` +
            `</tr></thead>` +
            `<tbody>${rows}</tbody>` +
            `</table>` +
            `</div>`;
    }

    return (
        `<div class="account-overview admin-tab-content" role="tabpanel">` +
        `<form id="adminAssetFilters" class="admin-toolbar">` +
        `<input type="text" id="adminAssetSearch" placeholder="${escapeHTML(t("adminSearchAssetsPlaceholder"))}" value="${escapeHTML(state.q)}" autocomplete="off">` +
        `<select id="adminAssetStatusFilter" aria-label="${escapeHTML(t("adminAssetStatus"))}">${statusOptions}</select>` +
        `<button type="submit" class="account-back-btn">${escapeHTML(t("adminApply"))}</button>` +
        `<button type="button" class="account-back-btn" data-admin-action="refresh-assets">${escapeHTML(t("adminRefresh"))}</button>` +
        `</form>` +
        `<div id="adminAssetsList">${body}</div>` +
        `</div>`
    );
}

function adminReviewStatusLabel(status) {
    const map = {
        pending_review: "adminReviewStatusPending",
        approved: "adminReviewStatusApproved",
        rejected: "adminReviewStatusRejected",
        hidden: "adminReviewStatusHidden",
        all: "adminReviewStatusAll"
    };
    return t(map[status] || "adminReviewStatusAll");
}

function renderAdminReviewQueueContent() {
    const state = adminState.reviewQueue;
    const statusOptions = ["pending_review", "approved", "rejected", "hidden", "all"]
        .map((value) =>
            `<option value="${escapeHTML(value)}"${state.status === value ? " selected" : ""}>${escapeHTML(adminReviewStatusLabel(value))}</option>`
        ).join("");

    let body;
    if (state.loading) {
        body = `<p class="account-hint">${escapeHTML(t("adminLoading"))}</p>`;
    } else if (state.error) {
        body = `<p class="auth-error" role="alert">${escapeHTML(state.error)}</p>`;
    } else if (!state.items.length) {
        body = `<p class="account-hint">${escapeHTML(t("adminReviewEmpty"))}</p>`;
    } else {
        body = `<div class="admin-review-list">` + state.items.map((asset) => {
            const author = asset.author || {};
            const validation = asset.validation && typeof asset.validation === "object"
                ? asset.validation
                : null;
            const warnings = validation && Array.isArray(validation.warnings)
                ? validation.warnings
                : [];
            const duplicate = Boolean(
                (validation && validation.duplicateOf) ||
                warnings.some((entry) => /duplicate/i.test(String(entry)))
            );
            const isPending = asset.reviewStatus === "pending_review";
            const isApproved = asset.reviewStatus === "approved";
            const isHidden = asset.moderationStatus === "hidden";
            const thumbSrc = asset.thumbnailMediaUrl
                ? resolveMediaUrl(asset.thumbnailMediaUrl, BACKEND_URL)
                : (isAllowedAssetThumbnailUrl(asset.thumbnailUrl) ? asset.thumbnailUrl : null);
            const thumb = thumbSrc
                ? (
                    `<div class="published-asset-thumb admin-review-thumb">` +
                    `<img class="asset-thumb-img" data-private-thumb-src="${escapeHTML(thumbSrc)}" alt="${escapeHTML(t("communityThumbnailAlt", { title: asset.title || "" }))}">` +
                    `<span class="published-asset-thumb-fallback" hidden><span aria-hidden="true">▣</span></span>` +
                    `</div>`
                )
                : assetThumbnailMarkup(asset, "published-asset-thumb admin-review-thumb");
            const stats = validation
                ? (
                    `<div class="admin-review-stats">` +
                    `<span>${escapeHTML(t("adminValidationTriangles"))}: ${Number(validation.triangles) || 0}</span>` +
                    `<span>${escapeHTML(t("adminValidationVertices"))}: ${Number(validation.vertices) || 0}</span>` +
                    `<span>${escapeHTML(t("adminValidationMeshes"))}: ${Number(validation.meshes) || 0}</span>` +
                    `<span>${escapeHTML(t("adminValidationTextures"))}: ${Number(validation.textures) || 0}</span>` +
                    `</div>`
                )
                : "";
            const warningsHtml = warnings.length
                ? `<ul class="admin-review-warnings">${warnings.map((w) => `<li>${escapeHTML(String(w))}</li>`).join("")}</ul>`
                : "";
            const reason = isHidden && asset.moderationReason
                ? `<p class="asset-moderation-reason">${escapeHTML(t("accountAssetHiddenReason", { reason: asset.moderationReason }))}</p>`
                : (asset.reviewStatus === "rejected" && asset.reviewNote
                    ? `<p class="asset-moderation-reason">${escapeHTML(t("accountAssetRejectedReason", { reason: asset.reviewNote }))}</p>`
                    : "");
            let actions = `<button type="button" class="account-back-btn" data-admin-action="preview-review" data-asset-public-id="${escapeHTML(asset.publicId)}">${escapeHTML(t("communityPreview3d"))}</button>`;
            if (isPending) {
                actions +=
                    `<div class="admin-review-decision">` +
                    `<input type="text" id="adminReviewNote_${escapeHTML(asset.publicId)}" class="admin-moderation-reason" maxlength="280" placeholder="${escapeHTML(t("adminReviewNotePlaceholder"))}" autocomplete="off" aria-label="${escapeHTML(t("adminReviewNotePlaceholder"))}">` +
                    `<button type="button" class="primary-button" data-admin-action="approve-review" data-asset-public-id="${escapeHTML(asset.publicId)}">${escapeHTML(t("adminReviewApprove"))}</button>` +
                    `</div>` +
                    `<div class="admin-review-decision">` +
                    `<input type="text" id="adminReviewRejectReason_${escapeHTML(asset.publicId)}" class="admin-moderation-reason" maxlength="280" placeholder="${escapeHTML(t("adminReviewRejectReasonPlaceholder"))}" autocomplete="off" aria-label="${escapeHTML(t("adminReviewRejectReasonPlaceholder"))}">` +
                    `<button type="button" class="account-danger-btn" data-admin-action="reject-review" data-asset-public-id="${escapeHTML(asset.publicId)}">${escapeHTML(t("adminReviewReject"))}</button>` +
                    `</div>`;
            } else if (isApproved) {
                actions +=
                    `<div class="admin-moderation-controls">` +
                    `<input type="text" id="adminAssetReason_${escapeHTML(asset.publicId)}" class="admin-moderation-reason" maxlength="200" placeholder="${escapeHTML(t("adminAssetModerationReasonPlaceholder"))}" autocomplete="off" aria-label="${escapeHTML(t("adminAssetModerationReason"))}">` +
                    `<button type="button" class="${isHidden ? "account-back-btn" : "account-danger-btn"}" data-admin-action="moderate-asset" data-asset-public-id="${escapeHTML(asset.publicId)}" data-next-status="${isHidden ? "active" : "hidden"}">${escapeHTML(isHidden ? t("adminAssetRestore") : t("adminAssetHide"))}</button>` +
                    `</div>`;
            }
            return (
                `<article class="admin-review-card" data-admin-review-asset="${escapeHTML(asset.publicId)}">` +
                thumb +
                `<div class="admin-review-body">` +
                `<div class="admin-review-head">` +
                `<h4 class="published-asset-title">${escapeHTML(asset.title || "—")}</h4>` +
                `<div class="asset-status-row">` +
                assetStatusPillMarkup(asset) +
                assetFormatBadgeMarkup(asset) +
                (duplicate ? `<span class="asset-status-pill is-duplicate">${escapeHTML(t("adminDuplicateWarning"))}</span>` : "") +
                `</div>` +
                `</div>` +
                `<div class="admin-review-author">` +
                avatarMarkup(author, "review-author-avatar", { decorative: true }) +
                `<span>@${escapeHTML(author.username || "—")}</span>` +
                (author.email ? `<span class="admin-review-email">${escapeHTML(author.email)}</span>` : "") +
                `</div>` +
                `<div class="published-asset-meta">` +
                `${escapeHTML(assetCategoryLabel(asset.category))} · ${escapeHTML(assetLicenseLabel(asset.license))} · ` +
                `${escapeHTML(t("adminFileSize"))}: ${escapeHTML(formatBytesCompact(Number(asset.fileSizeBytes) || 0))} · ` +
                `${escapeHTML(formatAccountDateTime(asset.createdAt))} · <span class="account-mono">${escapeHTML(asset.publicId)}</span>` +
                `</div>` +
                (asset.fileSha256
                    ? `<div class="published-asset-meta account-mono">${escapeHTML(t("adminSha256"))}: ${escapeHTML(String(asset.fileSha256).slice(0, 16))}…</div>`
                    : "") +
                (asset.description ? `<p class="published-asset-desc">${escapeHTML(asset.description)}</p>` : "") +
                assetTagsMarkup(asset.tags) +
                stats +
                warningsHtml +
                reason +
                `<div class="admin-review-actions">${actions}</div>` +
                `</div>` +
                `</article>`
            );
        }).join("") + `</div>`;
    }

    return (
        `<div class="account-overview admin-tab-content" role="tabpanel">` +
        `<p class="account-hint">${escapeHTML(t("adminReviewHint"))}</p>` +
        `<form id="adminReviewFilters" class="admin-toolbar">` +
        `<input type="text" id="adminReviewSearch" placeholder="${escapeHTML(t("adminReviewSearchPlaceholder"))}" value="${escapeHTML(state.q)}" autocomplete="off">` +
        `<select id="adminReviewStatusFilter" aria-label="${escapeHTML(t("adminReviewStatusFilter"))}">${statusOptions}</select>` +
        `<button type="submit" class="account-back-btn">${escapeHTML(t("adminApply"))}</button>` +
        `<button type="button" class="account-back-btn" data-admin-action="refresh-review">${escapeHTML(t("adminRefresh"))}</button>` +
        `</form>` +
        `<div id="adminReviewQueueList">${body}</div>` +
        `</div>`
    );
}

function renderAdminSection() {
    const tabs = [
        ["users", "accountUsers"],
        ["api-keys", "adminApiKeysTab"],
        ["review-queue", "adminReviewQueueTab"],
        ["assets", "adminAssetsTab"],
        ["audit-logs", "adminAuditLogTab"],
        ["health", "adminSystemHealthTab"]
    ];
    const subnav = tabs.map(([tab, labelKey]) => {
        const label = tab === "review-queue"
            ? `${t(labelKey)} (${Number(adminState.reviewQueue.pendingCount) || 0})`
            : t(labelKey);
        return `<button type="button" class="account-subnav-item${adminState.tab === tab ? " is-active" : ""}" role="tab" aria-selected="${adminState.tab === tab}" data-admin-tab="${tab}">${escapeHTML(label)}</button>`;
    }).join("");
    let content;
    if (adminState.tab === "api-keys") {
        content = renderAdminApiKeysContent();
    } else if (adminState.tab === "review-queue") {
        content = renderAdminReviewQueueContent();
    } else if (adminState.tab === "assets") {
        content = renderAdminAssetsContent();
    } else if (adminState.tab === "audit-logs") {
        content = renderAdminAuditLogsContent();
    } else if (adminState.tab === "health") {
        content = renderAdminHealthContent();
    } else {
        content = renderAdminUsersContent();
    }
    return (
        `<details class="account-section account-admin" open>` +
        `<summary>${escapeHTML(t("accountAdmin"))}</summary>` +
        `<div class="account-subnav" role="tablist" aria-label="${escapeHTML(t("accountAdmin"))}">${subnav}</div>` +
        content +
        `</details>`
    );
}

function assetRigLabel(asset) {
    const rig = asset && asset.preset && asset.preset.rigVersion;
    if (rig === "standard") {
        return t("rigVersionStandard");
    }
    if (rig === "classic") {
        return t("rigVersionClassic");
    }
    return "—";
}

function assetThumbnailMarkup(asset, className = "published-asset-thumb") {
    const title = (asset && asset.title) || "";
    const src = resolveAssetImageUrl(asset, BACKEND_URL);
    if (src) {
        return (
            `<div class="${className}">` +
            `<img class="asset-thumb-img" src="${escapeHTML(src)}" alt="${escapeHTML(t("communityThumbnailAlt", { title }))}" loading="lazy" decoding="async" referrerpolicy="no-referrer">` +
            `</div>`
        );
    }
    return (
        `<div class="${className} published-asset-thumb-fallback" aria-label="${escapeHTML(t("communityNoThumbnail"))}">` +
        `<span aria-hidden="true">▣</span>` +
        `</div>`
    );
}

function assetTagsMarkup(tags) {
    if (!Array.isArray(tags) || !tags.length) {
        return "";
    }
    return (
        `<div class="asset-tags">` +
        tags.map((tag) => `<span class="asset-tag">${escapeHTML(tag)}</span>`).join("") +
        `</div>`
    );
}

function assetCategoryLabel(category) {
    const map = {
        avatar: "assetCategoryAvatar",
        accessory: "assetCategoryAccessory",
        rig: "assetCategoryRig",
        clothing: "assetCategoryClothing",
        other: "assetCategoryOther"
    };
    return t(map[category] || "assetCategoryOther");
}

function assetLicenseLabel(license) {
    const map = {
        personal_use: "assetLicensePersonal",
        cc_by: "assetLicenseCcBy",
        cc_by_sa: "assetLicenseCcBySa",
        cc0: "assetLicenseCc0",
        mit: "assetLicenseMit"
    };
    return map[license] ? t(map[license]) : String(license || "personal_use");
}

function assetFormatBadgeMarkup(asset) {
    const label = assetFormatLabel(asset);
    const cls = asset && asset.sourceType === "uploaded_model" ? "is-upload" : "is-preset";
    return `<span class="asset-format-pill ${cls}">${escapeHTML(label)}</span>`;
}

function assetChipsMarkup(asset) {
    if (!asset) {
        return "";
    }
    return (
        `<div class="asset-chip-row">` +
        assetFormatBadgeMarkup(asset) +
        `<span class="asset-chip">${escapeHTML(assetCategoryLabel(asset.category))}</span>` +
        `<span class="asset-chip">${escapeHTML(assetLicenseLabel(asset.license))}</span>` +
        `</div>`
    );
}

function assetStatusPillMarkup(asset, { showVisibility = false } = {}) {
    const statusKey = assetStatusKey(asset);
    const statusClass = statusKey === "accountAssetStatusHidden"
        ? "is-hidden"
        : statusKey === "accountAssetStatusRejected"
            ? "is-rejected"
            : statusKey === "accountAssetStatusPending"
                ? "is-pending"
                : statusKey === "accountAssetStatusUnlisted"
                    ? "is-unlisted"
                    : "is-public";
    let html = `<span class="asset-status-pill ${statusClass}">${escapeHTML(t(statusKey))}</span>`;
    if (showVisibility && asset.reviewStatus === "approved" && asset.moderationStatus !== "hidden") {
        const visibilityKey = asset.visibility === "unlisted"
            ? "accountAssetStatusUnlisted"
            : "accountAssetStatusPublic";
        const visibilityClass = asset.visibility === "unlisted" ? "is-unlisted" : "is-public";
        html += `<span class="asset-status-pill ${visibilityClass}">${escapeHTML(t(visibilityKey))}</span>`;
    }
    return html;
}

function renderOwnerPublishedAssetsContent() {
    let body;
    if (accountState.assetsLoading) {
        body = `<p class="account-hint">${escapeHTML(t("accountAssetsLoading"))}</p>`;
    } else if (accountState.assetsError) {
        body = `<p class="auth-error" role="alert">${escapeHTML(accountState.assetsError)}</p>`;
    } else if (!accountState.assets.length) {
        body = `<p class="account-hint">${escapeHTML(t("accountAssetsEmpty"))}</p>`;
    } else {
        body = `<div class="published-asset-list">` + accountState.assets.map((asset) => {
            const isHidden = asset.moderationStatus === "hidden";
            const isRejected = asset.reviewStatus === "rejected";
            let reason = "";
            if (isHidden && asset.moderationReason) {
                reason = `<p class="asset-moderation-reason">${escapeHTML(t("accountAssetHiddenReason", { reason: asset.moderationReason }))}</p>`;
            } else if (isRejected && asset.reviewNote) {
                reason = `<p class="asset-moderation-reason">${escapeHTML(t("accountAssetRejectedReason", { reason: asset.reviewNote }))}</p>`;
            }
            const metaParts = [];
            if (asset.sourceType === "uploaded_model") {
                metaParts.push(assetCategoryLabel(asset.category));
                metaParts.push(`${t("accountAssetLikes")}: ${Number(asset.likeCount) || 0}`);
                if (asset.fileSizeBytes) {
                    metaParts.push(formatBytesCompact(asset.fileSizeBytes));
                }
            } else {
                metaParts.push(assetRigLabel(asset));
                metaParts.push(`${t("accountAssetLikes")}: ${Number(asset.likeCount) || 0}`);
            }
            metaParts.push(formatAccountDate(asset.createdAt));
            return (
                `<article class="published-asset-card" data-owner-asset="${escapeHTML(asset.publicId)}">` +
                assetThumbnailMarkup(asset) +
                `<div class="published-asset-body">` +
                `<div class="published-asset-head">` +
                `<h4 class="published-asset-title">${escapeHTML(asset.title || "—")}</h4>` +
                `<div class="asset-status-row">${assetStatusPillMarkup(asset, { showVisibility: true })}</div>` +
                `</div>` +
                assetChipsMarkup(asset) +
                `<div class="published-asset-meta">${escapeHTML(metaParts.join(" · "))}</div>` +
                (asset.description ? `<p class="published-asset-desc">${escapeHTML(asset.description)}</p>` : "") +
                assetTagsMarkup(asset.tags) +
                reason +
                `<div class="published-asset-actions">` +
                `<button type="button" class="account-back-btn" data-asset-edit="${escapeHTML(asset.publicId)}">${escapeHTML(t("accountAssetEdit"))}</button>` +
                `<button type="button" class="account-danger-btn" data-asset-delete="${escapeHTML(asset.publicId)}">${escapeHTML(t("accountAssetDelete"))}</button>` +
                `</div>` +
                `</div>` +
                `</article>`
            );
        }).join("") + `</div>`;
    }
    return (
        `<div class="account-overview account-assets" role="tabpanel">` +
        `<div class="account-sessions-header">` +
        `<h3>${escapeHTML(t("accountPublishedAssets"))}</h3>` +
        `<button type="button" class="primary-button" data-account-action="new-asset">${escapeHTML(t("accountAssetNew"))}</button>` +
        `</div>` +
        `<p class="account-hint">${escapeHTML(t("accountPublishedAssetsHint"))}</p>` +
        `<div id="accountAssetsList">${body}</div>` +
        `</div>`
    );
}

function renderVisitorPublishedAssetsContent() {
    let body;
    if (accountState.assetsLoading) {
        body = `<p class="account-hint">${escapeHTML(t("accountAssetsLoading"))}</p>`;
    } else if (accountState.assetsError) {
        body = `<p class="auth-error" role="alert">${escapeHTML(accountState.assetsError)}</p>`;
    } else if (!accountState.assets.length) {
        body = `<p class="account-hint">${escapeHTML(t("accountAssetsEmpty"))}</p>`;
    } else {
        body = `<div class="published-asset-list">` + accountState.assets.map((asset) => {
            return (
                `<article class="published-asset-card is-readonly" data-public-asset="${escapeHTML(asset.publicId)}">` +
                assetThumbnailMarkup(asset) +
                `<div class="published-asset-body">` +
                `<div class="published-asset-head">` +
                `<h4 class="published-asset-title">${escapeHTML(asset.title || "—")}</h4>` +
                `<span class="asset-status-pill is-public">${escapeHTML(t("accountAssetStatusApproved"))}</span>` +
                `</div>` +
                assetChipsMarkup(asset) +
                `<div class="published-asset-meta">${escapeHTML(t("accountAssetLikes"))}: ${Number(asset.likeCount) || 0}</div>` +
                (asset.description ? `<p class="published-asset-desc">${escapeHTML(asset.description)}</p>` : "") +
                assetTagsMarkup(asset.tags) +
                `</div>` +
                `</article>`
            );
        }).join("") + `</div>`;
    }
    return (
        `<div class="account-overview account-assets" role="tabpanel">` +
        `<p class="account-hint">${escapeHTML(t("accountPublishedAssetsHint"))}</p>` +
        `<div id="accountAssetsList">${body}</div>` +
        `</div>`
    );
}

async function loadAccountAssets() {
    const owner = isOwnProfile(currentAuthUser, accountState.profile);
    const pathName = owner
        ? "/api/account/assets"
        : `/api/users/${encodeURIComponent(accountState.username || "")}/assets`;
    accountState.assetsLoading = true;
    accountState.assetsError = null;
    renderAccountPanel();
    try {
        const response = await authApiFetch(pathName);
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            accountState.assets = [];
            accountState.assetsError = (data && data.message) || t("accountAssetsError");
        } else {
            accountState.assets = Array.isArray(data.assets) ? data.assets : [];
        }
    } catch {
        accountState.assets = [];
        accountState.assetsError = t("authOffline");
    } finally {
        accountState.assetsLoading = false;
        accountState.assetsLoaded = true;
        renderAccountPanel();
    }
}

function renderAccountPanel() {
    const container = document.getElementById("accountPanel");
    if (!container) {
        return;
    }

    if (adminState.routeDenied) {
        container.innerHTML =
            `<div class="account-shell"><div class="placeholder-card account-message admin-denied">` +
            `<h2>${escapeHTML(t("adminUnauthorizedTitle"))}</h2>` +
            `<p>${escapeHTML(t("adminUnauthorizedBody"))}</p>` +
            `<button type="button" class="primary-button" data-account-action="back">` +
            `${escapeHTML(t("accountBackToExporter"))}</button></div></div>`;
        return;
    }

    if (!accountState.username) {
        container.innerHTML = "";
        return;
    }

    if (accountState.loading) {
        container.innerHTML =
            `<div class="account-shell"><div class="placeholder-card account-message">` +
            `<p>${escapeHTML(t("accountLoading"))}</p></div></div>`;
        return;
    }

    if (accountState.errorKey) {
        const isNotFound = accountState.errorKey === "accountNotFound";
        const title = t(isNotFound ? "accountNotFoundTitle" : "accountUnavailable");
        const body = accountState.error ||
            t(isNotFound ? "accountNotFoundBody" : "accountUnavailable");
        container.innerHTML =
            `<div class="account-shell"><div class="placeholder-card account-message">` +
            `<h2>${escapeHTML(title)}</h2><p>${escapeHTML(body)}</p>` +
            `<button type="button" class="primary-button" data-account-action="back">` +
            `${escapeHTML(t("accountBackToExporter"))}</button></div></div>`;
        return;
    }

    const profile = accountState.profile;
    if (!profile) {
        return;
    }

    const owner = isOwnProfile(currentAuthUser, profile);
    const isAdmin = Boolean(currentAuthUser && currentAuthUser.role === "admin");
    const roleLabel = profile.role === "admin"
        ? t("accountRoleAdmin")
        : t("accountRoleUser");
    const initial = (profile.displayName || profile.username || "?")
        .trim()
        .charAt(0)
        .toUpperCase() || "?";
    const bioHtml = profile.bio
        ? escapeHTML(profile.bio)
        : `<span class="account-muted">${escapeHTML(t("accountBioEmpty"))}</span>`;

    const publicFacts = [
        accountFact(t("accountUsernameLabel"), profile.username, { mono: true }),
        accountFact(t("accountDisplayNameLabel"), profile.displayName || profile.username),
        accountFact(t("accountPublicIdLabel"), profile.publicId, { mono: true }),
        accountFact(t("accountRobloxIdLabel"), profile.robloxUserId, { mono: true }),
        accountFact(t("accountRoleLabel"), roleLabel),
        accountFact(t("accountJoinedLabel"), formatAccountDate(profile.createdAt))
    ].join("");

    let sectionsHtml = "";
    if (owner) {
        if (!adminState.routeActive) {
            const selfEmail = (currentAuthUser && currentAuthUser.email) || "—";
            const statusKey = profile.status === "suspended" || (currentAuthUser && currentAuthUser.status === "suspended")
                ? "accountStatusSuspended"
                : "accountStatusActive";
            const ownerFacts = [
                accountFact(t("accountEmailLabel"), selfEmail, { mono: true }),
                accountFact(t("accountRoleLabel"), roleLabel),
                accountFact(t("accountStatusLabel"), t(statusKey)),
                accountFact(t("accountJoinedLabel"), formatAccountDate(profile.createdAt)),
                accountFact(
                    t("accountLastLoginLabel"),
                    formatAccountDate(currentAuthUser && currentAuthUser.lastLoginAt)
                ),
                accountFact(t("accountPublicIdLabel"), profile.publicId, { mono: true }),
                accountFact(t("accountRobloxIdLabel"), profile.robloxUserId, { mono: true })
            ].join("");

            const activeTab = accountState.activeTab;
            const tabButton = (tab, labelKey) =>
                `<button type="button" class="account-subnav-item${activeTab === tab ? " is-active" : ""}" role="tab" aria-selected="${activeTab === tab}" data-account-tab="${tab}">${escapeHTML(t(labelKey))}</button>`;

            let tabContent;
            if (activeTab === "security") {
                tabContent = renderOwnerSecurityContent();
            } else if (activeTab === "preferences") {
                tabContent = renderOwnerPreferencesContent();
            } else if (activeTab === "api-keys") {
                tabContent = renderOwnerApiKeysContent();
            } else if (activeTab === "published-assets") {
                tabContent = renderOwnerPublishedAssetsContent();
            } else {
                tabContent = renderOwnerOverviewContent(profile, ownerFacts);
            }

            sectionsHtml +=
                `<details class="account-section" open>` +
                `<summary>${escapeHTML(t("accountGeneral"))}</summary>` +
                `<div class="account-subnav" role="tablist" aria-label="${escapeHTML(t("accountGeneral"))}">` +
                tabButton("overview", "accountOverview") +
                tabButton("security", "accountSecurity") +
                tabButton("preferences", "accountPreferences") +
                tabButton("api-keys", "accountApiKeys") +
                tabButton("published-assets", "accountPublishedAssets") +
                `</div>` +
                tabContent +
                `</details>`;
        }
    } else {
        const activeTab = accountState.activeTab;
        const tabButton = (tab, labelKey) =>
            `<button type="button" class="account-subnav-item${activeTab === tab ? " is-active" : ""}" role="tab" aria-selected="${activeTab === tab}" data-account-tab="${tab}">${escapeHTML(t(labelKey))}</button>`;
        const tabContent = activeTab === "published-assets"
            ? renderVisitorPublishedAssetsContent()
            : (
                `<div class="account-overview">` +
                `<p class="account-hint">${escapeHTML(t("accountVisitorNote"))}</p>` +
                `<dl class="account-facts">${publicFacts}</dl>` +
                `</div>`
            );
        sectionsHtml +=
            `<details class="account-section" open>` +
            `<summary>${escapeHTML(t("accountPublicProfile"))}</summary>` +
            `<div class="account-subnav" role="tablist" aria-label="${escapeHTML(t("accountPublicProfile"))}">` +
            tabButton("overview", "accountOverview") +
            tabButton("published-assets", "accountPublishedAssets") +
            `</div>` +
            tabContent +
            `</details>`;
    }

    if (isAdmin) {
        sectionsHtml += renderAdminSection();
    }

    container.innerHTML =
        `<div class="account-shell">` +
        `<div class="account-header-card">` +
        avatarMarkup(profile, "account-avatar-large") +
        `<div class="account-identity">` +
        `<div class="account-title-row">` +
        `<h2>${escapeHTML(profile.displayName || profile.username)}</h2>` +
        (profile.role === "admin"
            ? `<span class="nav-badge">${escapeHTML(roleLabel)}</span>`
            : "") +
        (owner
            ? `<span class="account-owner-badge">${escapeHTML(t("accountOwner"))}</span>`
            : "") +
        `</div>` +
        `<p class="account-handle">@${escapeHTML(profile.username)}</p>` +
        `<p class="account-bio">${bioHtml}</p>` +
        `</div>` +
        `<div class="account-header-actions">` +
        `<button type="button" class="account-back-btn" data-account-action="back">${escapeHTML(t("accountBackToExporter"))}</button>` +
        (owner
            ? `<button type="button" id="accountSignOutBtn" class="account-signout-btn" data-account-action="signout">${escapeHTML(t("authSignOut"))}</button>`
            : "") +
        `</div>` +
        `</div>` +
        sectionsHtml +
        `</div>`;
    if (adminState.routeActive && adminState.tab === "review-queue") {
        hydratePrivateThumbnails();
    }
}

let privateThumbObjectUrls = [];
function hydratePrivateThumbnails() {
    for (const url of privateThumbObjectUrls) {
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    privateThumbObjectUrls = [];
    const images = document.querySelectorAll("img[data-private-thumb-src]");
    for (const img of images) {
        const src = img.dataset.privateThumbSrc;
        if (!src || !isAllowedMediaPath(new URL(src, BACKEND_URL).pathname)) {
            img.remove();
            continue;
        }
        fetch(src, { credentials: "include" })
            .then((response) => (response.ok ? response.blob() : null))
            .then((blob) => {
                if (!blob || !img.isConnected) {
                    const fallback = img.parentElement?.querySelector(".published-asset-thumb-fallback");
                    if (fallback) fallback.hidden = false;
                    img.remove();
                    return;
                }
                const url = URL.createObjectURL(blob);
                privateThumbObjectUrls.push(url);
                img.src = url;
            })
            .catch(() => {
                const fallback = img.parentElement?.querySelector(".published-asset-thumb-fallback");
                if (fallback) fallback.hidden = false;
                img.remove();
            });
    }
}

function setAccountFormMessage(elementId, message) {
    const el = document.getElementById(elementId);
    if (!el) {
        return;
    }
    el.textContent = message || "";
    el.hidden = !message;
}

async function loadAccountSessions() {
    accountState.sessionsLoading = true;
    accountState.sessionsError = null;
    renderAccountPanel();
    try {
        const response = await authApiFetch("/api/account/sessions");
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            accountState.sessions = [];
            accountState.sessionsError = (data && data.message) || t("accountSessionsUnavailable");
        } else {
            accountState.sessions = Array.isArray(data.sessions) ? data.sessions : [];
        }
    } catch {
        accountState.sessions = [];
        accountState.sessionsError = t("authOffline");
    } finally {
        accountState.sessionsLoading = false;
        renderAccountPanel();
    }
}

async function setAccountTab(tab) {
    if (!["overview", "security", "preferences", "api-keys", "published-assets"].includes(tab)) {
        return;
    }
    if (accountState.activeTab === "api-keys" && tab !== "api-keys") {
        accountState.createdApiKey = null;
    }
    accountState.activeTab = tab;
    if (tab === "security") {
        await loadSecurityData();
    } else if (tab === "api-keys") {
        await loadAccountApiKeys();
    } else if (tab === "published-assets") {
        await loadAccountAssets();
    } else {
        renderAccountPanel();
    }
}

async function handleAvatarUpload(file) {
    const errorEl = document.getElementById("accountAvatarError");
    const setError = (message) => {
        if (!errorEl) return;
        errorEl.textContent = message || "";
        errorEl.hidden = !message;
    };
    setError("");
    const validationKey = validateAvatarUploadFile(file);
    if (validationKey) {
        setError(t(validationKey));
        return;
    }
    const formData = new FormData();
    formData.append("avatar", file, file.name);
    const editor = document.getElementById("accountAvatarEditor");
    editor?.classList.add("is-uploading");
    try {
        const response = await authApiFetchForm("/api/account/avatar", formData);
        const data = await readJsonSafe(response);
        if (response.status === 401) {
            showToast("info", t("assetSignInRequired"));
            openAuthModal("login");
            return;
        }
        if (!response.ok || !data || !data.success) {
            setError((data && data.message) || t("avatarUploadFailed"));
            return;
        }
        if (currentAuthUser) {
            currentAuthUser.avatarUrl = data.avatarUrl || null;
        }
        if (accountState.profile) {
            accountState.profile.avatarUrl = data.avatarUrl || null;
        }
        showToast("success", data.message || t("avatarUpdatedToast"));
        renderSidebarAccount();
        renderAccountPanel();
    } catch {
        setError(t("authOffline"));
    } finally {
        editor?.classList.remove("is-uploading");
    }
}

async function removeAccountAvatar() {
    const errorEl = document.getElementById("accountAvatarError");
    if (errorEl) {
        errorEl.hidden = true;
        errorEl.textContent = "";
    }
    try {
        const response = await authApiFetch("/api/account/avatar", { method: "DELETE" });
        const data = await readJsonSafe(response);
        if (response.status === 401) {
            showToast("info", t("assetSignInRequired"));
            openAuthModal("login");
            return;
        }
        if (!response.ok || !data || !data.success) {
            if (errorEl) {
                errorEl.textContent = (data && data.message) || t("avatarRemoveFailed");
                errorEl.hidden = false;
            }
            return;
        }
        if (currentAuthUser) {
            currentAuthUser.avatarUrl = null;
        }
        if (accountState.profile) {
            accountState.profile.avatarUrl = null;
        }
        showToast("success", data.message || t("avatarRemovedToast"));
        renderSidebarAccount();
        renderAccountPanel();
    } catch {
        if (errorEl) {
            errorEl.textContent = t("authOffline");
            errorEl.hidden = false;
        }
    }
}

async function handleProfileSave(form) {
    const displayName = (document.getElementById("accountDisplayName")?.value || "").trim();
    const bio = (document.getElementById("accountBio")?.value || "").trim();
    const robloxRaw = (document.getElementById("accountRobloxUserId")?.value || "").trim();

    if (displayName.length < 1 || displayName.length > 48) {
        setAccountFormMessage("accountProfileError", t("accountInvalidDisplayName"));
        return;
    }
    if (bio.length > 280) {
        setAccountFormMessage("accountProfileError", t("accountInvalidBio"));
        return;
    }
    if (robloxRaw) {
        let validRoblox = /^\d{1,20}$/.test(robloxRaw);
        if (validRoblox) {
            try {
                validRoblox = BigInt(robloxRaw) <= 18446744073709551615n;
            } catch {
                validRoblox = false;
            }
        }
        if (!validRoblox) {
            setAccountFormMessage("accountProfileError", t("accountInvalidRobloxId"));
            return;
        }
    }

    setAccountFormMessage("accountProfileError", "");
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
        const response = await authApiFetch("/api/account/profile", {
            method: "PATCH",
            body: JSON.stringify({
                displayName,
                bio,
                robloxUserId: robloxRaw || null
            })
        });
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            setAccountFormMessage("accountProfileError", (data && data.message) || t("authGenericError"));
            return;
        }
        if (data.user) {
            currentAuthUser = { ...(currentAuthUser || {}), ...data.user };
            accountState.profile = { ...(accountState.profile || {}), ...data.user };
        }
        renderSidebarAccount();
        renderAccountPanel();
        showToast("success", data.message || t("accountProfileSaved"));
    } catch {
        setAccountFormMessage("accountProfileError", t("authOffline"));
    } finally {
        if (submitBtn && submitBtn.isConnected) submitBtn.disabled = false;
    }
}

async function handlePasswordChange(form) {
    const currentPassword = document.getElementById("accountCurrentPassword")?.value || "";
    const newPassword = document.getElementById("accountNewPassword")?.value || "";
    const confirmPassword = document.getElementById("accountConfirmPassword")?.value || "";

    if (!currentPassword) {
        setAccountFormMessage("accountPasswordError", t("accountCurrentPasswordRequired"));
        return;
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
        setAccountFormMessage("accountPasswordError", t("accountInvalidPassword"));
        return;
    }
    if (newPassword !== confirmPassword) {
        setAccountFormMessage("accountPasswordError", t("accountPasswordMismatch"));
        return;
    }

    setAccountFormMessage("accountPasswordError", "");
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
        const response = await authApiFetch("/api/account/password", {
            method: "POST",
            body: JSON.stringify({ currentPassword, newPassword })
        });
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            setAccountFormMessage("accountPasswordError", (data && data.message) || t("authGenericError"));
            return;
        }
        form.reset();
        showToast("success", data.message || t("accountPasswordChanged"));
        await loadAccountSessions();
    } catch {
        setAccountFormMessage("accountPasswordError", t("authOffline"));
    } finally {
        if (submitBtn && submitBtn.isConnected) submitBtn.disabled = false;
    }
}

async function revokeAccountSession(ref) {
    if (!ref) {
        return;
    }
    try {
        const response = await authApiFetch(`/api/account/sessions/${encodeURIComponent(ref)}`, {
            method: "DELETE"
        });
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("authGenericError"));
            await loadAccountSessions();
            return;
        }
        showToast("success", data.message || t("accountSessionRevoked"));
        await loadAccountSessions();
    } catch {
        showToast("error", t("authOffline"));
    }
}

async function revokeOtherAccountSessions() {
    try {
        const response = await authApiFetch("/api/account/sessions/revoke-others", {
            method: "POST",
            body: "{}"
        });
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("authGenericError"));
            return;
        }
        showToast("success", data.message || t("accountSessionsRevokedOthers"));
        await loadAccountSessions();
    } catch {
        showToast("error", t("authOffline"));
    }
}

async function syncAccountPrefsNow() {
    const ok = await saveAccountPrefsNow();
    showToast(
        ok ? "success" : "error",
        ok ? t("accountPrefsSynced") : t("accountPrefsSyncFailed")
    );
    renderAccountPanel();
}

function copyPlainText(text, onDone, onFail) {
    const fallback = () => {
        try {
            const textarea = document.createElement("textarea");
            textarea.value = text;
            textarea.setAttribute("readonly", "");
            textarea.style.position = "fixed";
            textarea.style.opacity = "0";
            document.body.appendChild(textarea);
            textarea.select();
            const ok = document.execCommand("copy");
            textarea.remove();
            if (ok) {
                onDone();
            } else if (onFail) {
                onFail();
            }
        } catch {
            if (onFail) {
                onFail();
            }
        }
    };
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(text).then(onDone, fallback);
    } else {
        fallback();
    }
}

async function loadAccountApiKeys() {
    accountState.apiKeysLoading = true;
    accountState.apiKeysError = null;
    renderAccountPanel();
    try {
        const response = await authApiFetch("/api/account/api-keys");
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            accountState.apiKeys = [];
            accountState.apiKeysError =
                (data && data.message) || t("accountApiKeyListUnavailable");
        } else {
            const list = Array.isArray(data.keys)
                ? data.keys
                : Array.isArray(data.apiKeys)
                    ? data.apiKeys
                    : [];
            accountState.apiKeys = list;
        }
    } catch {
        accountState.apiKeys = [];
        accountState.apiKeysError = t("authOffline");
    } finally {
        accountState.apiKeysLoading = false;
        renderAccountPanel();
    }
}

async function handleCreateApiKey(form) {
    const nameInput = document.getElementById("accountApiKeyName");
    const expiryInput = document.getElementById("accountApiKeyExpiry");
    const name = (nameInput?.value || "").trim();
    const expiryRaw = expiryInput?.value || "";

    if (name.length < 1 || name.length > 64) {
        setAccountFormMessage("accountApiKeyError", t("accountApiKeyErrorName"));
        return;
    }
    let expiresInDays = null;
    if (expiryRaw !== "") {
        const numeric = Number(expiryRaw);
        if (!Number.isInteger(numeric) || numeric < 1 || numeric > 365) {
            setAccountFormMessage("accountApiKeyError", t("accountApiKeyErrorExpiry"));
            return;
        }
        expiresInDays = numeric;
    }

    setAccountFormMessage("accountApiKeyError", "");
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = t("accountApiKeyCreating");
    }
    try {
        const response = await authApiFetch("/api/account/api-keys", {
            method: "POST",
            body: JSON.stringify({ name, expiresInDays })
        });
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success || !data.apiKey) {
            setAccountFormMessage(
                "accountApiKeyError",
                (data && data.message) || t("authGenericError")
            );
            return;
        }
        accountState.createdApiKey = { raw: data.apiKey, key: data.key || null };
        form.reset();
        showToast("success", data.message || t("accountApiKeyCreatedToast"));
        await loadAccountApiKeys();
    } catch {
        setAccountFormMessage("accountApiKeyError", t("authOffline"));
    } finally {
        if (submitBtn && submitBtn.isConnected) {
            submitBtn.disabled = false;
            submitBtn.textContent = t("accountApiKeyCreate");
        }
    }
}

async function revokeAccountApiKey(publicId) {
    if (!publicId) {
        return;
    }
    try {
        const response = await authApiFetch(
            `/api/account/api-keys/${encodeURIComponent(publicId)}`,
            { method: "DELETE" }
        );
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("authGenericError"));
            await loadAccountApiKeys();
            return;
        }
        showToast("success", data.message || t("accountApiKeyRevokedToast"));
        await loadAccountApiKeys();
    } catch {
        showToast("error", t("authOffline"));
    }
}

// ===== Published Assets: Community view, publish modal, and owner tools =====

function syncPublishPresetButton() {
    const btn = document.getElementById("publishPresetBtn");
    if (!btn) {
        return;
    }
    btn.title = currentAuthUser ? t("exporterPublishPreset") : t("exporterPublishSignInHint");
    btn.setAttribute("aria-label", btn.title);
}

function findPublishedAsset(publicId) {
    if (!publicId) {
        return null;
    }
    const pools = [
        communityState.assets,
        accountState.assets,
        adminState.assets.items,
        adminState.reviewQueue.items
    ];
    for (const pool of pools) {
        const found = (pool || []).find((asset) => asset && asset.publicId === publicId);
        if (found) {
            return found;
        }
    }
    return null;
}

function renderCommunityTagChips() {
    const container = document.getElementById("communityTagChips");
    if (!container) {
        return;
    }
    container.replaceChildren();
    const makeChip = (label, value, active) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = `community-tag-chip${active ? " is-active" : ""}`;
        button.dataset.communityTag = value;
        button.setAttribute("aria-pressed", String(active));
        button.textContent = label;
        return button;
    };
    container.append(makeChip(t("communityFilterAllTags"), "", !communityState.tag));
    for (const tag of communityState.availableTags) {
        container.append(makeChip(tag, tag, communityState.tag === tag));
    }
}

function createCommunityAssetCard(asset) {
    const card = document.createElement("article");
    card.className = "community-card";
    card.dataset.communityCard = asset.publicId;

    const thumb = document.createElement("div");
    thumb.className = "community-card-thumb";
    const fallback = document.createElement("div");
    fallback.className = "community-thumb-fallback";
    fallback.setAttribute("aria-label", t("communityNoThumbnail"));
    fallback.title = t("communityNoThumbnail");
    const glyph = document.createElement("span");
    glyph.setAttribute("aria-hidden", "true");
    glyph.textContent = "▣";
    fallback.append(glyph);
    const thumbSrc = resolveAssetImageUrl(asset, BACKEND_URL);
    if (thumbSrc) {
        const img = document.createElement("img");
        img.className = "asset-thumb-img";
        img.loading = "lazy";
        img.decoding = "async";
        img.referrerPolicy = "no-referrer";
        img.alt = t("communityThumbnailAlt", { title: asset.title || "" });
        img.src = thumbSrc;
        img.addEventListener("error", () => {
            img.remove();
            if (!thumb.querySelector(".community-thumb-fallback")) {
                thumb.append(fallback);
            }
        });
        thumb.append(img);
    } else {
        thumb.append(fallback);
    }
    card.append(thumb);

    const body = document.createElement("div");
    body.className = "community-card-body";

    const head = document.createElement("div");
    head.className = "community-card-head";
    const title = document.createElement("h3");
    title.className = "community-card-title";
    title.textContent = asset.title || "—";
    head.append(title);
    const author = asset.author;
    if (author && author.username) {
        const authorLink = document.createElement("a");
        authorLink.className = "community-card-author";
        authorLink.href = `/u/${encodeURIComponent(author.username)}`;
        authorLink.dataset.communityAuthor = author.username;
        authorLink.innerHTML =
            avatarMarkup(author, "community-author-avatar", { decorative: true }) +
            `<span>@${escapeHTML(author.username)}</span>`;
        head.append(authorLink);
    }
    body.append(head);

    const meta = document.createElement("div");
    meta.className = "community-card-meta";
    const formatPill = document.createElement("span");
    formatPill.className = `asset-format-pill ${asset.sourceType === "uploaded_model" ? "is-upload" : "is-preset"}`;
    formatPill.textContent = assetFormatLabel(asset);
    meta.append(formatPill);
    if (asset.sourceType !== "uploaded_model") {
        const rig = document.createElement("span");
        rig.className = "asset-rig-pill";
        rig.textContent = assetRigLabel(asset);
        meta.append(rig);
    } else {
        const categoryChip = document.createElement("span");
        categoryChip.className = "asset-chip";
        categoryChip.textContent = assetCategoryLabel(asset.category);
        meta.append(categoryChip);
        const licenseChip = document.createElement("span");
        licenseChip.className = "asset-chip";
        licenseChip.textContent = assetLicenseLabel(asset.license);
        meta.append(licenseChip);
    }
    if (Array.isArray(asset.tags) && asset.tags.length) {
        const tags = document.createElement("div");
        tags.className = "asset-tags";
        for (const tag of asset.tags) {
            const chip = document.createElement("span");
            chip.className = "asset-tag";
            chip.textContent = String(tag);
            tags.append(chip);
        }
        meta.append(tags);
    }
    body.append(meta);

    if (asset.description) {
        const description = document.createElement("p");
        description.className = "community-card-desc";
        description.textContent = asset.description;
        body.append(description);
    }

    const actions = document.createElement("div");
    actions.className = "community-card-actions";
    const likeBtn = document.createElement("button");
    likeBtn.type = "button";
    likeBtn.className = `community-like-btn${asset.likedByMe ? " is-liked" : ""}`;
    likeBtn.dataset.communityLike = asset.publicId;
    likeBtn.setAttribute("aria-pressed", String(Boolean(asset.likedByMe)));
    likeBtn.setAttribute("aria-label", t("communityLike"));
    likeBtn.textContent = `♥ ${Number(asset.likeCount) || 0}`;
    actions.append(likeBtn);

    if (asset.sourceType === "uploaded_model") {
        const previewBtn = document.createElement("button");
        previewBtn.type = "button";
        previewBtn.className = "account-back-btn community-preview-btn";
        previewBtn.dataset.communityPreview = asset.publicId;
        previewBtn.textContent = t("communityPreview3d");
        actions.append(previewBtn);

        const formatSelect = document.createElement("select");
        formatSelect.className = "community-download-format";
        formatSelect.dataset.communityDownloadFormat = asset.publicId;
        formatSelect.setAttribute("aria-label", t("communityDownloadFormat"));
        const formats = asset.sourceFormat === "glb"
            ? [["glb", "formatGlb"]]
            : [["glb", "formatGlb"], ["gltf", "formatGltf"], ["fbx", "formatFbx"], ["zip", "formatZip"]];
        for (const [value, key] of formats) {
            const option = document.createElement("option");
            option.value = value;
            option.textContent = t(key);
            formatSelect.append(option);
        }
        actions.append(formatSelect);

        const downloadBtn = document.createElement("button");
        downloadBtn.type = "button";
        downloadBtn.className = "primary-button community-download-btn";
        downloadBtn.dataset.communityDownload = asset.publicId;
        downloadBtn.textContent = t("communityDownload");
        actions.append(downloadBtn);
    } else {
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "primary-button community-open-btn";
        openBtn.dataset.communityOpen = asset.publicId;
        openBtn.textContent = t("communityOpenExporter");
        actions.append(openBtn);

        const lookupBtn = document.createElement("button");
        lookupBtn.type = "button";
        lookupBtn.className = "account-back-btn";
        lookupBtn.dataset.communityLookup = asset.publicId;
        lookupBtn.textContent = t("communityUserLookup");
        actions.append(lookupBtn);
    }
    body.append(actions);

    card.append(body);
    return card;
}

function renderCommunity() {
    const stateEl = document.getElementById("communityState");
    const grid = document.getElementById("communityGrid");
    if (grid) {
        grid.replaceChildren();
    }
    renderCommunityTagChips();
    let message = "";
    if (communityState.loading) {
        message = t("communityLoading");
    } else if (communityState.error) {
        message = communityState.error;
    } else if (communityState.loaded && !communityState.assets.length) {
        message = t("communityEmpty");
    }
    if (stateEl) {
        stateEl.textContent = message;
        stateEl.hidden = !message;
        stateEl.classList.toggle("is-error", Boolean(communityState.error));
    }
    if (grid) {
        for (const asset of communityState.assets) {
            grid.append(createCommunityAssetCard(asset));
        }
    }
}

function refreshCommunityLanguage() {
    if (document.getElementById("view-community")) {
        renderCommunity();
    }
}

async function loadCommunityAssets() {
    communityState.loading = true;
    communityState.error = null;
    renderCommunity();
    try {
        const query = buildCommunityQuery({
            q: communityState.q,
            tag: communityState.tag,
            rig: communityState.rig,
            sort: communityState.sort,
            page: communityState.page,
            limit: communityState.limit
        });
        const response = await authApiFetch(`/api/community/assets?${query}`);
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            communityState.assets = [];
            communityState.total = 0;
            communityState.error = (data && data.message) || t("communityError");
        } else {
            communityState.assets = Array.isArray(data.assets) ? data.assets : [];
            communityState.total = Number(data.total) || communityState.assets.length;
            const known = new Set(communityState.availableTags);
            for (const asset of communityState.assets) {
                for (const tag of asset.tags || []) {
                    if (typeof tag === "string" && tag) {
                        known.add(tag);
                    }
                }
            }
            communityState.availableTags = [...known].sort();
        }
    } catch {
        communityState.assets = [];
        communityState.total = 0;
        communityState.error = t("authOffline");
    } finally {
        communityState.loading = false;
        communityState.loaded = true;
        renderCommunity();
    }
}

function onCommunityViewActivated() {
    if (!communityState.loaded && !communityState.loading) {
        loadCommunityAssets();
    } else {
        renderCommunity();
    }
}

async function toggleCommunityLike(publicId) {
    if (!publicId) {
        return;
    }
    if (!currentAuthUser) {
        showToast("info", t("assetSignInRequired"));
        openAuthModal("login");
        return;
    }
    try {
        const response = await authApiFetch(
            `/api/community/assets/${encodeURIComponent(publicId)}/like`,
            { method: "POST", body: "{}" }
        );
        const data = await readJsonSafe(response);
        if (response.status === 401) {
            currentAuthUser = null;
            renderSidebarAccount();
            showToast("info", t("assetSignInRequired"));
            openAuthModal("login");
            return;
        }
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("assetLikeFailed"));
            return;
        }
        const updatePool = (pool) => {
            for (const asset of pool || []) {
                if (asset && asset.publicId === publicId) {
                    asset.likedByMe = Boolean(data.liked);
                    asset.likeCount = Number(data.likeCount) || 0;
                }
            }
        };
        updatePool(communityState.assets);
        updatePool(accountState.assets);
        updatePool(adminState.assets.items);
        updatePool(adminState.reviewQueue.items);
        renderCommunity();
        if (accountState.username && accountState.activeTab === "published-assets") {
            renderAccountPanel();
        }
    } catch {
        showToast("error", t("authOffline"));
    }
}

function openCommunityAssetInExporter(publicId) {
    const asset = findPublishedAsset(publicId);
    if (!asset) {
        return;
    }
    if (typeof applyExporterPresetExternal === "function") {
        applyExporterPresetExternal(asset.preset);
    }
    if (typeof activateViewExternal === "function") {
        activateViewExternal("exporter");
    } else {
        activateView("exporter");
    }
    searchInput.value = String(asset.robloxUserId || "");
    searchButton.disabled = false;
    searchButton.click();
}

function openCommunityAssetInLookup(publicId) {
    const asset = findPublishedAsset(publicId);
    if (!asset) {
        return;
    }
    const query = asset.robloxUsername || String(asset.robloxUserId || "");
    if (!query) {
        return;
    }
    if (typeof activateViewExternal === "function") {
        activateViewExternal("lookup");
    } else {
        activateView("lookup");
    }
    if (lookupInput) {
        lookupInput.value = query;
    }
    if (typeof runUserLookup === "function") {
        runUserLookup(query);
    }
}

function downloadCommunityAsset(publicId, format) {
    if (!publicId) {
        return;
    }
    const safeFormat = ["glb", "gltf", "fbx", "zip"].includes(format) ? format : "glb";
    const link = document.createElement("a");
    link.href = `${BACKEND_URL}/api/community/assets/${encodeURIComponent(publicId)}/download/${safeFormat}`;
    link.rel = "noopener";
    link.download = "";
    link.style.display = "none";
    document.body.append(link);
    link.click();
    link.remove();
}

let assetPreviewState = {
    open: false,
    renderer: null,
    scene: null,
    camera: null,
    controls: null,
    raf: null,
    resizeHandler: null,
    objectUrls: [],
    object: null
};

function disposePreviewObject(root) {
    if (!root) return;
    const disposedMaterials = new Set();
    const disposedGeometries = new Set();
    const disposedTextures = new Set();
    const disposeMaterial = (material) => {
        if (!material || disposedMaterials.has(material)) return;
        disposedMaterials.add(material);
        for (const value of Object.values(material)) {
            if (value && typeof value === "object" && value.isTexture && !disposedTextures.has(value)) {
                disposedTextures.add(value);
                value.dispose();
            }
        }
        if (typeof material.dispose === "function") {
            material.dispose();
        }
    };
    root.traverse((child) => {
        if (child.geometry && !disposedGeometries.has(child.geometry)) {
            disposedGeometries.add(child.geometry);
            child.geometry.dispose();
        }
        if (Array.isArray(child.material)) {
            child.material.forEach(disposeMaterial);
        } else if (child.material) {
            disposeMaterial(child.material);
        }
    });
}

function closeAssetPreview() {
    const state = assetPreviewState;
    if (state.raf) {
        cancelAnimationFrame(state.raf);
    }
    if (state.resizeHandler) {
        window.removeEventListener("resize", state.resizeHandler);
    }
    if (state.controls && typeof state.controls.dispose === "function") {
        state.controls.dispose();
    }
    disposePreviewObject(state.object);
    if (state.scene) {
        state.scene.clear();
    }
    if (state.renderer) {
        state.renderer.dispose();
    }
    for (const url of state.objectUrls) {
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    assetPreviewState = {
        open: false,
        renderer: null,
        scene: null,
        camera: null,
        controls: null,
        raf: null,
        resizeHandler: null,
        objectUrls: [],
        object: null
    };
    const modal = document.getElementById("assetPreviewModal");
    if (modal) {
        modal.hidden = true;
    }
    const stateEl = document.getElementById("assetPreviewState");
    if (stateEl) stateEl.textContent = "";
}

function previewBaseUrlForAsset(asset) {
    if (asset && asset.previewBaseUrl) {
        return resolveMediaUrl(asset.previewBaseUrl, BACKEND_URL);
    }
    const status = asset && asset.reviewStatus === "approved" && asset.moderationStatus === "active"
        ? "approved"
        : "pending";
    return resolveMediaUrl(`/api/media/models/${status}/${asset.publicId}`, BACKEND_URL);
}

async function fetchPreviewFile(url) {
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) {
        throw new Error(`Preview fetch failed (${response.status})`);
    }
    return response;
}

async function loadPreviewObject(asset, baseUrl) {
    const sourceFormat = asset.sourceFormat === "glb" ? "glb" : "obj";
    if (sourceFormat === "glb") {
        const response = await fetchPreviewFile(`${baseUrl}/source.glb`);
        const buffer = await response.arrayBuffer();
        return new Promise((resolve, reject) => {
            new GLTFLoader().parse(buffer, `${baseUrl}/`, resolve, reject);
        });
    }
    const objResponse = await fetchPreviewFile(`${baseUrl}/model.obj`);
    const objText = await objResponse.text();
    let mtlText = "";
    try {
        const mtlResponse = await fetchPreviewFile(`${baseUrl}/model.mtl`);
        mtlText = await mtlResponse.text();
    } catch {
        mtlText = "";
    }
    let materials = null;
    if (mtlText) {
        const textureMap = new Map();
        const lines = mtlText.split(/\r?\n/);
        for (const rawLine of lines) {
            const line = rawLine.trim();
            const match = /^(map_\w+|bump|disp|decal|refl|norm)\s+(.*)$/i.exec(line);
            if (!match) continue;
            const tokens = match[2].split(/\s+/).filter(Boolean);
            const token = tokens[tokens.length - 1];
            if (!token || /^(https?:|data:|blob:)/i.test(token) || token.includes("..") || token.startsWith("/")) {
                continue;
            }
            const clean = token.replace(/^\.\//, "");
            if (textureMap.has(token)) continue;
            try {
                const response = await fetchPreviewFile(`${baseUrl}/${clean}`);
                const blob = await response.blob();
                const url = URL.createObjectURL(blob);
                assetPreviewState.objectUrls.push(url);
                textureMap.set(token, url);
            } catch {
                // Missing texture is non-fatal for preview.
            }
        }
        const rewritten = lines.map((rawLine) => {
            const trimmed = rawLine.trim();
            const match = /^(map_\w+|bump|disp|decal|refl|norm)(\s+)(.*)$/i.exec(trimmed);
            if (!match) return rawLine;
            const tokens = match[3].split(/\s+/).filter(Boolean);
            const token = tokens[tokens.length - 1];
            if (token && textureMap.has(token)) {
                tokens[tokens.length - 1] = textureMap.get(token);
                return `${match[1]} ${tokens.join(" ")}`;
            }
            return rawLine;
        }).join("\n");
        const creator = new MTLLoader().parse(rewritten, "");
        creator.preload();
        materials = creator;
    }
    const loader = new OBJLoader();
    if (materials) {
        loader.setMaterials(materials);
    }
    return loader.parse(objText);
}

async function openAssetPreview(asset) {
    if (!asset || !asset.publicId) {
        return;
    }
    const modal = document.getElementById("assetPreviewModal");
    const wrap = document.getElementById("assetPreviewCanvasWrap");
    const stateEl = document.getElementById("assetPreviewState");
    const titleEl = document.getElementById("assetPreviewTitle");
    if (!modal || !wrap) {
        return;
    }
    closeAssetPreview();
    const oldCanvas = document.getElementById("assetPreviewCanvas");
    const canvas = oldCanvas ? oldCanvas.cloneNode(false) : document.createElement("canvas");
    canvas.id = "assetPreviewCanvas";
    if (oldCanvas && oldCanvas.parentElement) {
        oldCanvas.replaceWith(canvas);
    } else {
        wrap.prepend(canvas);
    }
    if (titleEl) {
        titleEl.textContent = `${asset.title || "—"} · ${t("communityPreview3d")}`;
    }
    if (stateEl) {
        stateEl.textContent = t("previewLoading");
        stateEl.hidden = false;
    }
    modal.hidden = false;
    assetPreviewState.open = true;

    const width = Math.max(280, wrap.clientWidth || 640);
    const height = Math.max(240, wrap.clientHeight || 420);
    let renderer;
    try {
        renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    } catch {
        if (stateEl) stateEl.textContent = t("previewUnavailable");
        return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 10000);
    camera.position.set(2, 2, 3);
    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.autoRotate = true;
    controls.autoRotateSpeed = 1.6;
    scene.add(new THREE.AmbientLight(0xffffff, 1.6));
    const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
    keyLight.position.set(3, 6, 4);
    scene.add(keyLight);
    const fillLight = new THREE.DirectionalLight(0xffffff, 1.0);
    fillLight.position.set(-4, 2, -3);
    scene.add(fillLight);

    assetPreviewState.renderer = renderer;
    assetPreviewState.scene = scene;
    assetPreviewState.camera = camera;
    assetPreviewState.controls = controls;
    assetPreviewState.resizeHandler = () => {
        if (!assetPreviewState.open) return;
        const w = Math.max(240, wrap.clientWidth || width);
        const h = Math.max(200, wrap.clientHeight || height);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h, false);
    };
    window.addEventListener("resize", assetPreviewState.resizeHandler);
    const animate = () => {
        if (!assetPreviewState.open) return;
        assetPreviewState.raf = requestAnimationFrame(animate);
        controls.update();
        renderer.render(scene, camera);
    };
    animate();

    const baseUrl = previewBaseUrlForAsset(asset);
    if (!baseUrl) {
        if (stateEl) stateEl.textContent = t("previewUnavailable");
        return;
    }
    try {
        const object = await loadPreviewObject(asset, baseUrl);
        if (!assetPreviewState.open) {
            disposePreviewObject(object);
            return;
        }
        scene.add(object);
        assetPreviewState.object = object;
        const box = new THREE.Box3().setFromObject(object);
        const center = new THREE.Vector3();
        const size = new THREE.Vector3();
        box.getCenter(center);
        box.getSize(size);
        const radius = Math.max(size.x, size.y, size.z, 0.25) * 0.5;
        const distance = Math.max(radius * 3.2, 0.8);
        camera.position.set(center.x + distance * 0.8, center.y + distance * 0.65, center.z + distance);
        camera.near = Math.max(0.001, distance / 100);
        camera.far = Math.max(100, distance * 100);
        camera.updateProjectionMatrix();
        controls.target.copy(center);
        controls.update();
        if (stateEl) stateEl.hidden = true;
    } catch {
        if (stateEl) {
            stateEl.textContent = t("previewLoadFailed");
            stateEl.hidden = false;
        }
    }
}

function openCommunityAssetPreview(publicId) {
    const asset = findPublishedAsset(publicId);
    if (!asset) {
        return;
    }
    openAssetPreview(asset);
}

function updateAssetModalTexts() {
    const isEdit = assetModalState.mode === "edit";
    const isUpload = assetModalState.type === "uploaded_model";
    const titleEl = document.getElementById("assetModalTitle");
    const submitEl = document.getElementById("assetSubmit");
    if (titleEl) {
        titleEl.textContent = t(
            isEdit
                ? "assetModalTitleEdit"
                : (isUpload ? "assetModalTitleUpload" : "assetModalTitleCreate")
        );
    }
    if (submitEl && !submitEl.dataset.busy) {
        submitEl.textContent = t(
            isEdit
                ? "assetSaveEdit"
                : (isUpload ? "assetUploadSubmit" : "assetSave")
        );
    }
    const toggle = document.getElementById("assetModeToggle");
    if (toggle) {
        toggle.hidden = isEdit;
    }
    const notice = document.getElementById("assetUploadNotice");
    if (notice) {
        notice.hidden = !(isUpload && !isEdit);
    }
}

function setAssetFormError(message) {
    const el = document.getElementById("assetFormError");
    const list = document.getElementById("assetFormErrors");
    if (el) {
        el.textContent = message || "";
        el.hidden = !message;
    }
    if (list) {
        list.replaceChildren();
        list.hidden = true;
    }
}

function setAssetFormErrors(errors) {
    const list = document.getElementById("assetFormErrors");
    if (!list) {
        return;
    }
    list.replaceChildren();
    const entries = Array.isArray(errors) ? errors.filter(Boolean) : [];
    if (!entries.length) {
        list.hidden = true;
        return;
    }
    for (const entry of entries) {
        const item = document.createElement("li");
        item.textContent = typeof entry === "string"
            ? entry
            : (entry && entry.message) || String(entry);
        list.append(item);
    }
    list.hidden = false;
}

function setAssetModalMode(mode) {
    const next = mode === "uploaded_model" ? "uploaded_model" : "roblox_preset";
    assetModalState.type = next;
    const isEdit = assetModalState.mode === "edit";
    const editingUploaded = isEdit && assetModalState.editSourceType === "uploaded_model";
    const presetOnly = document.getElementById("assetPresetOnly");
    const uploadOnly = document.getElementById("assetUploadOnly");
    if (presetOnly) presetOnly.hidden = next !== "roblox_preset" || editingUploaded;
    if (uploadOnly) uploadOnly.hidden = next !== "uploaded_model" || isEdit;
    document.querySelectorAll("[data-asset-mode]").forEach((btn) => {
        const active = btn.dataset.assetMode === next;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-selected", String(active));
    });
    updateAssetModalTexts();
}

function openAssetModal({ mode = "create", asset = {} } = {}) {
    const modal = document.getElementById("assetModal");
    if (!modal) {
        return;
    }
    const isEdit = mode === "edit";
    const sourceType = asset.sourceType === "uploaded_model" ? "uploaded_model" : "roblox_preset";
    assetModalState = {
        mode: isEdit ? "edit" : "create",
        publicId: isEdit ? (asset.publicId || null) : null,
        type: isEdit ? sourceType : "roblox_preset",
        editSourceType: sourceType
    };
    const preset = asset.preset && typeof asset.preset === "object"
        ? asset.preset
        : presetFromPrefs(typeof getCurrentPrefsSnapshot === "function" ? getCurrentPrefsSnapshot() : {});
    const setValue = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.value = value;
    };
    const setChecked = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.checked = Boolean(value);
    };
    setValue("assetTitle", asset.title || "");
    setValue("assetDescription", asset.description || "");
    setValue("assetTags", Array.isArray(asset.tags) ? asset.tags.join(", ") : "");
    setValue("assetRobloxUserId", asset.robloxUserId !== undefined && asset.robloxUserId !== null ? String(asset.robloxUserId) : "");
    setValue("assetRobloxUsername", asset.robloxUsername || "");
    setValue("assetThumbnailUrl", asset.thumbnailUrl || "");
    setValue("assetVisibility", asset.visibility === "unlisted" ? "unlisted" : "public");
    setValue("assetCategory", ["avatar", "accessory", "rig", "clothing", "other"].includes(asset.category) ? asset.category : "avatar");
    setValue("assetLicense", asset.license || "personal_use");
    setValue("assetPresetFormat", ["glb", "obj", "gltf", "fbx"].includes(preset.format) ? preset.format : "glb");
    setValue("assetPresetSubdivision", ["0", "1", "2", "3", "4"].includes(String(preset.subdivision)) ? String(preset.subdivision) : "0");
    setValue("assetPresetRigVersion", preset.rigVersion === "standard" ? "standard" : "classic");
    setChecked("assetPresetBendAll", preset.bendAll);
    setChecked("assetPresetAutoRig", preset.autoRig);
    const modelFile = document.getElementById("assetModelFile");
    if (modelFile) modelFile.value = "";
    const thumbFile = document.getElementById("assetThumbnailFile");
    if (thumbFile) thumbFile.value = "";
    setAssetFormError("");
    setAssetModalMode(assetModalState.type);
    modal.hidden = false;
    const focusTarget = document.getElementById("assetTitle");
    if (focusTarget) {
        setTimeout(() => focusTarget.focus(), 0);
    }
}

function closeAssetModal() {
    const modal = document.getElementById("assetModal");
    if (modal) {
        modal.hidden = true;
    }
    setAssetFormError("");
}

function readAssetModalPreset() {
    return {
        format: document.getElementById("assetPresetFormat")?.value || "glb",
        subdivision: document.getElementById("assetPresetSubdivision")?.value || "0",
        rigVersion: document.getElementById("assetPresetRigVersion")?.value || "classic",
        bendAll: Boolean(document.getElementById("assetPresetBendAll")?.checked),
        autoRig: Boolean(document.getElementById("assetPresetAutoRig")?.checked)
    };
}

function openCommunityPublish() {
    if (!currentAuthUser) {
        showToast("info", t("assetSignInRequired"));
        openAuthModal("login");
        return;
    }
    openAssetModal({
        mode: "create",
        asset: {
            title: "",
            description: "",
            tags: [],
            robloxUserId: "",
            robloxUsername: "",
            thumbnailUrl: null,
            visibility: "public",
            category: "avatar",
            license: "personal_use",
            preset: presetFromPrefs(typeof getCurrentPrefsSnapshot === "function" ? getCurrentPrefsSnapshot() : {})
        }
    });
}

function openPublishPresetModal() {
    if (!currentUserId) {
        return;
    }
    if (!currentAuthUser) {
        showToast("info", t("assetSignInRequired"));
        openAuthModal("login");
        return;
    }
    const prefs = typeof getCurrentPrefsSnapshot === "function"
        ? getCurrentPrefsSnapshot()
        : {};
    const preset = presetFromPrefs(prefs);
    const title = `${currentDisplayName || currentUsername || "Roblox"} Avatar`.slice(0, 64);
    openAssetModal({
        mode: "create",
        asset: {
            title,
            description: "",
            tags: [],
            robloxUserId: String(currentUserId),
            robloxUsername: currentUsername || "",
            thumbnailUrl: currentHeadshotUrl || null,
            visibility: "public",
            preset
        }
    });
    if (!currentHeadshotUrl) {
        const userId = String(currentUserId);
        fetch(`${BACKEND_URL}/api/roblox/profile/${encodeURIComponent(userId)}`, {
            headers: { Accept: "application/json" }
        }).then((response) => (response.ok ? response.json() : null)).then((data) => {
            const headshot = data && data.success && data.profile ? data.profile.headshotUrl : null;
            if (!isAllowedAssetThumbnailUrl(headshot)) {
                return;
            }
            currentHeadshotUrl = headshot;
            const modal = document.getElementById("assetModal");
            const input = document.getElementById("assetThumbnailUrl");
            if (modal && !modal.hidden && assetModalState.mode === "create" && input && !input.value.trim()) {
                input.value = headshot;
            }
        }).catch(() => {});
    }
}

function openAssetEditModal(publicId) {
    const asset = findPublishedAsset(publicId);
    if (!asset) {
        return;
    }
    openAssetModal({ mode: "edit", asset });
}

async function deleteAccountAsset(publicId) {
    if (!publicId) {
        return;
    }
    try {
        const response = await authApiFetch(
            `/api/account/assets/${encodeURIComponent(publicId)}`,
            { method: "DELETE" }
        );
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("authGenericError"));
            return;
        }
        showToast("success", data.message || t("assetDeletedToast"));
        communityState.loaded = false;
        accountState.assetsLoaded = false;
        adminState.reviewQueue.loaded = false;
        if (accountState.username && accountState.activeTab === "published-assets") {
            await loadAccountAssets();
        }
        if (communityState.loaded === false && document.getElementById("view-community") && !document.getElementById("view-community").hidden) {
            loadCommunityAssets();
        }
        if (adminState.routeActive && adminState.tab === "review-queue") {
            loadAdminReviewQueue();
        }
    } catch {
        showToast("error", t("authOffline"));
    }
}

async function handleModelUploadSubmit(form) {
    const title = (document.getElementById("assetTitle")?.value || "").trim();
    const description = (document.getElementById("assetDescription")?.value || "").trim();
    const tagsRaw = document.getElementById("assetTags")?.value || "";
    const visibility = document.getElementById("assetVisibility")?.value || "public";
    const category = document.getElementById("assetCategory")?.value || "avatar";
    const license = document.getElementById("assetLicense")?.value || "personal_use";
    const modelFile = document.getElementById("assetModelFile")?.files?.[0] || null;
    const thumbFile = document.getElementById("assetThumbnailFile")?.files?.[0] || null;
    const tags = parseTagInput(tagsRaw);

    if (title.length < 1 || title.length > 64) {
        setAssetFormError(t("assetInvalidTitle"));
        return;
    }
    if (description.length > 280) {
        setAssetFormError(t("assetInvalidDescription"));
        return;
    }
    if (tags.length > 5 || tags.some((tag) => !/^[a-z0-9-]{1,20}$/.test(tag))) {
        setAssetFormError(t("assetInvalidTags"));
        return;
    }
    const fileError = validateModelUploadFile(modelFile);
    if (fileError) {
        setAssetFormError(t(fileError));
        return;
    }
    if (thumbFile) {
        const thumbError = validateAvatarUploadFile(thumbFile);
        if (thumbError) {
            setAssetFormError(t(thumbError === "avatarFileTooLarge" ? "assetThumbnailTooLarge" : "avatarFileType"));
            return;
        }
    }
    const formData = new FormData();
    formData.append("title", title);
    formData.append("description", description);
    formData.append("tags", JSON.stringify(tags));
    formData.append("visibility", visibility);
    formData.append("category", category);
    formData.append("license", license);
    formData.append("file", modelFile, modelFile.name);
    if (thumbFile) {
        formData.append("thumbnail", thumbFile, thumbFile.name);
    }
    setAssetFormError("");
    const submitBtn = document.getElementById("assetSubmit");
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.dataset.busy = "1";
        submitBtn.textContent = t("assetUploading");
    }
    try {
        const response = await authApiFetchForm("/api/account/assets/upload", formData);
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            if (response.status === 401) {
                closeAssetModal();
                showToast("info", t("assetSignInRequired"));
                openAuthModal("login");
                return;
            }
            setAssetFormError((data && data.message) || t("assetErrorGeneric"));
            if (data && Array.isArray(data.errors)) {
                setAssetFormErrors(data.errors.map((entry) => entry.message || entry.code || String(entry)));
            }
            return;
        }
        closeAssetModal();
        showToast("success", data.message || t("assetUploadSubmittedToast"));
        communityState.loaded = false;
        accountState.assetsLoaded = false;
        adminState.reviewQueue.loaded = false;
        if (accountState.username) {
            if (accountState.activeTab === "published-assets") {
                await loadAccountAssets();
            } else {
                renderAccountPanel();
            }
        }
        if (document.getElementById("view-community") && !document.getElementById("view-community").hidden) {
            loadCommunityAssets();
        }
        if (adminState.routeActive && adminState.tab === "review-queue") {
            loadAdminReviewQueue();
        }
    } catch {
        setAssetFormError(t("authOffline"));
    } finally {
        if (submitBtn && submitBtn.isConnected) {
            submitBtn.disabled = false;
            delete submitBtn.dataset.busy;
            updateAssetModalTexts();
        }
    }
}

async function handleAssetFormSubmit(form) {
    if (assetModalState.mode === "create" && assetModalState.type === "uploaded_model") {
        return handleModelUploadSubmit(form);
    }
    const title = (document.getElementById("assetTitle")?.value || "").trim();
    const description = (document.getElementById("assetDescription")?.value || "").trim();
    const tagsRaw = document.getElementById("assetTags")?.value || "";
    const robloxUserId = (document.getElementById("assetRobloxUserId")?.value || "").trim();
    const robloxUsername = (document.getElementById("assetRobloxUsername")?.value || "").trim();
    const thumbnailRaw = (document.getElementById("assetThumbnailUrl")?.value || "").trim();
    const visibility = document.getElementById("assetVisibility")?.value || "public";
    const category = document.getElementById("assetCategory")?.value || "avatar";
    const license = document.getElementById("assetLicense")?.value || "personal_use";
    const tags = parseTagInput(tagsRaw);
    const isEdit = assetModalState.mode === "edit" && assetModalState.publicId;
    const editingUploaded = isEdit && assetModalState.editSourceType === "uploaded_model";

    if (title.length < 1 || title.length > 64) {
        setAssetFormError(t("assetInvalidTitle"));
        return;
    }
    if (description.length > 280) {
        setAssetFormError(t("assetInvalidDescription"));
        return;
    }
    if (!editingUploaded && !/^[1-9]\d{0,19}$/.test(robloxUserId)) {
        setAssetFormError(t("assetInvalidRobloxId"));
        return;
    }
    if (tags.length > 5 || tags.some((tag) => !/^[a-z0-9-]{1,20}$/.test(tag))) {
        setAssetFormError(t("assetInvalidTags"));
        return;
    }
    const payload = {
        title,
        description,
        tags,
        visibility,
        category,
        license
    };
    if (!editingUploaded) {
        payload.robloxUserId = robloxUserId;
        payload.robloxUsername = robloxUsername;
        payload.thumbnailUrl = thumbnailRaw || null;
        payload.preset = readAssetModalPreset();
    }
    setAssetFormError("");
    const submitBtn = document.getElementById("assetSubmit");
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.dataset.busy = "1";
        submitBtn.textContent = t("assetSaving");
    }
    try {
        const pathName = isEdit
            ? `/api/account/assets/${encodeURIComponent(assetModalState.publicId)}`
            : "/api/account/assets";
        const response = await authApiFetch(pathName, {
            method: isEdit ? "PATCH" : "POST",
            body: JSON.stringify(payload)
        });
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            if (response.status === 401) {
                closeAssetModal();
                showToast("info", t("assetSignInRequired"));
                openAuthModal("login");
                return;
            }
            setAssetFormError((data && data.message) || t("assetErrorGeneric"));
            return;
        }
        closeAssetModal();
        showToast("success", data.message || t(isEdit ? "assetUpdatedToast" : "assetPublishedToast"));
        communityState.loaded = false;
        accountState.assetsLoaded = false;
        adminState.reviewQueue.loaded = false;
        if (accountState.username) {
            if (accountState.activeTab === "published-assets") {
                await loadAccountAssets();
            } else {
                renderAccountPanel();
            }
        }
        if (document.getElementById("view-community") && !document.getElementById("view-community").hidden) {
            loadCommunityAssets();
        }
        if (adminState.routeActive && adminState.tab === "assets") {
            adminState.assets.loaded = false;
            loadAdminAssets();
        }
        if (adminState.routeActive && adminState.tab === "review-queue") {
            loadAdminReviewQueue();
        }
    } catch {
        setAssetFormError(t("authOffline"));
    } finally {
        if (submitBtn && submitBtn.isConnected) {
            submitBtn.disabled = false;
            delete submitBtn.dataset.busy;
            updateAssetModalTexts();
        }
    }
}

function initAssetsUI() {
    const communityForm = document.getElementById("communityFilters");
    const rigFilter = document.getElementById("communityRigFilter");
    const sortFilter = document.getElementById("communitySort");
    const searchInputEl = document.getElementById("communitySearch");
    const tagChips = document.getElementById("communityTagChips");
    const communityView = document.getElementById("view-community");
    const publishPresetBtn = document.getElementById("publishPresetBtn");
    const assetForm = document.getElementById("assetForm");
    const assetModal = document.getElementById("assetModal");

    communityForm?.addEventListener("submit", (event) => {
        event.preventDefault();
        communityState.q = (searchInputEl?.value || "").trim();
        communityState.rig = rigFilter?.value || "";
        communityState.sort = sortFilter?.value || "newest";
        communityState.page = 1;
        loadCommunityAssets();
    });
    rigFilter?.addEventListener("change", () => {
        communityState.rig = rigFilter.value || "";
        communityState.page = 1;
        loadCommunityAssets();
    });
    sortFilter?.addEventListener("change", () => {
        communityState.sort = sortFilter.value || "newest";
        communityState.page = 1;
        loadCommunityAssets();
    });
    tagChips?.addEventListener("click", (event) => {
        const chip = event.target.closest("[data-community-tag]");
        if (!chip) {
            return;
        }
        const tag = chip.dataset.communityTag || "";
        communityState.tag = communityState.tag === tag && tag !== "" ? "" : tag;
        communityState.page = 1;
        loadCommunityAssets();
    });
    document.getElementById("communityPublishBtn")?.addEventListener("click", openCommunityPublish);
    communityView?.addEventListener("click", (event) => {
        const likeEl = event.target.closest("[data-community-like]");
        if (likeEl) {
            event.preventDefault();
            toggleCommunityLike(likeEl.dataset.communityLike);
            return;
        }
        const openEl = event.target.closest("[data-community-open]");
        if (openEl) {
            event.preventDefault();
            openCommunityAssetInExporter(openEl.dataset.communityOpen);
            return;
        }
        const lookupEl = event.target.closest("[data-community-lookup]");
        if (lookupEl) {
            event.preventDefault();
            openCommunityAssetInLookup(lookupEl.dataset.communityLookup);
            return;
        }
        const previewEl = event.target.closest("[data-community-preview]");
        if (previewEl) {
            event.preventDefault();
            openCommunityAssetPreview(previewEl.dataset.communityPreview);
            return;
        }
        const downloadEl = event.target.closest("[data-community-download]");
        if (downloadEl) {
            event.preventDefault();
            const card = downloadEl.closest("[data-community-card]");
            const select = card?.querySelector("[data-community-download-format]");
            downloadCommunityAsset(
                downloadEl.dataset.communityDownload,
                select?.value || "glb"
            );
            return;
        }
        const authorEl = event.target.closest("[data-community-author]");
        if (authorEl) {
            event.preventDefault();
            navigateToAccount(authorEl.dataset.communityAuthor);
        }
    });
    publishPresetBtn?.addEventListener("click", openPublishPresetModal);
    document.getElementById("assetModeToggle")?.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-asset-mode]");
        if (!btn) {
            return;
        }
        setAssetModalMode(btn.dataset.assetMode);
    });
    assetForm?.addEventListener("submit", (event) => {
        event.preventDefault();
        handleAssetFormSubmit(assetForm);
    });
    document.getElementById("assetModalClose")?.addEventListener("click", closeAssetModal);
    document.getElementById("assetModalCancel")?.addEventListener("click", closeAssetModal);
    assetModal?.addEventListener("click", (event) => {
        if (event.target === assetModal) {
            closeAssetModal();
        }
    });
    const previewModal = document.getElementById("assetPreviewModal");
    document.getElementById("assetPreviewClose")?.addEventListener("click", closeAssetPreview);
    previewModal?.addEventListener("click", (event) => {
        if (event.target === previewModal) {
            closeAssetPreview();
        }
    });
    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && assetModal && !assetModal.hidden) {
            closeAssetModal();
        }
        if (event.key === "Escape" && previewModal && !previewModal.hidden) {
            closeAssetPreview();
        }
    });
}

function isAdminPath(pathname = location.pathname) {
    return pathname === "/admin" || pathname === "/admin/";
}

async function loadAdminUsers() {
    const state = adminState.users;
    state.loading = true;
    state.error = null;
    renderAccountPanel();
    try {
        const params = new URLSearchParams({ page: "1", limit: "50" });
        if (state.q) params.set("q", state.q);
        if (state.role) params.set("role", state.role);
        if (state.status) params.set("status", state.status);
        const response = await authApiFetch(`/api/admin/users?${params.toString()}`);
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            state.items = [];
            state.error = (data && data.message) || t("adminUsersUnavailable");
        } else {
            state.items = Array.isArray(data.users) ? data.users : [];
        }
    } catch {
        state.items = [];
        state.error = t("authOffline");
    } finally {
        state.loading = false;
        state.loaded = true;
        renderAccountPanel();
    }
}

async function loadAdminApiKeys() {
    const state = adminState.keys;
    state.loading = true;
    state.error = null;
    renderAccountPanel();
    try {
        const params = new URLSearchParams({ page: "1", limit: "50" });
        if (state.q) params.set("q", state.q);
        if (state.status) params.set("status", state.status);
        const response = await authApiFetch(`/api/admin/api-keys?${params.toString()}`);
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            state.items = [];
            state.error = (data && data.message) || t("adminApiKeysUnavailable");
        } else {
            state.items = Array.isArray(data.keys) ? data.keys : [];
        }
    } catch {
        state.items = [];
        state.error = t("authOffline");
    } finally {
        state.loading = false;
        state.loaded = true;
        renderAccountPanel();
    }
}

async function loadAdminAuditLogs() {
    const state = adminState.logs;
    state.loading = true;
    state.error = null;
    renderAccountPanel();
    try {
        const params = new URLSearchParams({ page: "1", limit: "50" });
        if (state.action) params.set("action", state.action);
        const response = await authApiFetch(`/api/admin/audit-logs?${params.toString()}`);
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            state.items = [];
            state.error = (data && data.message) || t("adminAuditLogsUnavailable");
        } else {
            state.items = Array.isArray(data.logs) ? data.logs : [];
        }
    } catch {
        state.items = [];
        state.error = t("authOffline");
    } finally {
        state.loading = false;
        state.loaded = true;
        renderAccountPanel();
    }
}

async function loadAdminAssets() {
    const state = adminState.assets;
    state.loading = true;
    state.error = null;
    renderAccountPanel();
    try {
        const params = new URLSearchParams({ page: "1", limit: "50" });
        if (state.q) params.set("q", state.q);
        if (state.status) params.set("status", state.status);
        const response = await authApiFetch(`/api/admin/assets?${params.toString()}`);
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            state.items = [];
            state.error = (data && data.message) || t("adminAssetsUnavailable");
        } else {
            state.items = Array.isArray(data.assets) ? data.assets : [];
        }
    } catch {
        state.items = [];
        state.error = t("authOffline");
    } finally {
        state.loading = false;
        state.loaded = true;
        renderAccountPanel();
    }
}

async function loadAdminReviewQueue(options = {}) {
    const state = adminState.reviewQueue;
    const silent = Boolean(options.silent);
    if (!silent) {
        state.loading = true;
        state.error = null;
        renderAccountPanel();
    }
    try {
        const params = new URLSearchParams({ page: "1", limit: "50", status: state.status || "pending_review" });
        if (state.q) params.set("q", state.q);
        const response = await authApiFetch(`/api/admin/review-queue?${params.toString()}`);
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            if (!silent) {
                state.items = [];
                state.error = (data && data.message) || t("adminReviewUnavailable");
            }
        } else {
            state.items = Array.isArray(data.assets) ? data.assets : [];
            state.total = Number(data.total) || state.items.length;
            state.pendingCount = Number(data.pendingCount) || 0;
            state.error = null;
        }
    } catch {
        if (!silent) {
            state.items = [];
            state.error = t("authOffline");
        }
    } finally {
        state.loading = false;
        state.loaded = true;
        renderAccountPanel();
    }
}

async function adminApproveReview(publicId) {
    if (!publicId) return;
    const note = (document.getElementById(`adminReviewNote_${publicId}`)?.value || "").trim();
    const payload = {};
    if (note) payload.reviewNote = note;
    try {
        const response = await authApiFetch(
            `/api/admin/review-queue/${encodeURIComponent(publicId)}/approve`,
            { method: "POST", body: JSON.stringify(payload) }
        );
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("adminActionFailed"));
            return;
        }
        showToast("success", data.message || t("adminReviewApprovedToast"));
        communityState.loaded = false;
        accountState.assetsLoaded = false;
        adminState.assets.loaded = false;
        await loadAdminReviewQueue();
    } catch {
        showToast("error", t("authOffline"));
    }
}

async function adminRejectReview(publicId) {
    if (!publicId) return;
    const reason = (document.getElementById(`adminReviewRejectReason_${publicId}`)?.value || "").trim();
    if (!reason) {
        showToast("error", t("adminReviewReasonRequired"));
        return;
    }
    try {
        const response = await authApiFetch(
            `/api/admin/review-queue/${encodeURIComponent(publicId)}/reject`,
            { method: "POST", body: JSON.stringify({ reason }) }
        );
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("adminActionFailed"));
            return;
        }
        showToast("success", data.message || t("adminReviewRejectedToast"));
        communityState.loaded = false;
        accountState.assetsLoaded = false;
        adminState.assets.loaded = false;
        await loadAdminReviewQueue();
    } catch {
        showToast("error", t("authOffline"));
    }
}

async function adminModerateAsset(publicId, nextStatus) {
    if (!publicId) {
        return;
    }
    const reasonInput = document.getElementById(`adminAssetReason_${publicId}`);
    const reason = (reasonInput?.value || "").trim();
    const payload = { moderationStatus: nextStatus };
    if (reason) {
        payload.moderationReason = reason;
    }
    try {
        const response = await authApiFetch(
            `/api/admin/assets/${encodeURIComponent(publicId)}`,
            { method: "PATCH", body: JSON.stringify(payload) }
        );
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("adminActionFailed"));
            return;
        }
        showToast("success", data.message || t("adminAssetModeratedToast"));
        communityState.loaded = false;
        accountState.assetsLoaded = false;
        adminState.reviewQueue.loaded = false;
        if (adminState.tab === "review-queue") {
            await loadAdminReviewQueue();
        } else {
            await loadAdminAssets();
        }
    } catch {
        showToast("error", t("authOffline"));
    }
}

async function loadAdminHealth() {
    const state = adminState.health;
    state.loading = true;
    state.error = null;
    renderAccountPanel();
    try {
        const response = await authApiFetch("/api/admin/health");
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            state.data = null;
            state.error = (data && data.message) || t("adminHealthUnavailable");
        } else {
            state.data = data.health || null;
        }
    } catch {
        state.data = null;
        state.error = t("authOffline");
    } finally {
        state.loading = false;
        state.loaded = true;
        renderAccountPanel();
    }
}

async function setAdminTab(tab) {
    if (!["users", "api-keys", "review-queue", "assets", "audit-logs", "health"].includes(tab)) {
        return;
    }
    adminState.tab = tab;
    renderAccountPanel();
    if (tab === "users") {
        await loadAdminUsers();
    } else if (tab === "api-keys") {
        await loadAdminApiKeys();
    } else if (tab === "review-queue") {
        await loadAdminReviewQueue();
    } else if (tab === "assets") {
        await loadAdminAssets();
    } else if (tab === "audit-logs") {
        await loadAdminAuditLogs();
    } else {
        await loadAdminHealth();
    }
}

async function adminUpdateUser(publicId, payload) {
    try {
        const response = await authApiFetch(
            `/api/admin/users/${encodeURIComponent(publicId)}`,
            { method: "PATCH", body: JSON.stringify(payload) }
        );
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("adminUserUpdateFailed"));
            return;
        }
        showToast("success", data.message || t("adminUserUpdatedToast"));
        await loadAdminUsers();
    } catch {
        showToast("error", t("authOffline"));
    }
}

async function adminRevokeUserSessions(publicId) {
    try {
        const response = await authApiFetch(
            `/api/admin/users/${encodeURIComponent(publicId)}/revoke-sessions`,
            { method: "POST", body: "{}" }
        );
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("adminActionFailed"));
            return;
        }
        showToast("success", data.message || t("adminSessionsRevokedToast"));
        await loadAdminUsers();
    } catch {
        showToast("error", t("authOffline"));
    }
}

async function adminRevokeApiKey(publicId) {
    try {
        const response = await authApiFetch(
            `/api/admin/api-keys/${encodeURIComponent(publicId)}`,
            { method: "DELETE" }
        );
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            showToast("error", (data && data.message) || t("adminActionFailed"));
            return;
        }
        showToast("success", data.message || t("adminKeyRevokedToast"));
        await loadAdminApiKeys();
    } catch {
        showToast("error", t("authOffline"));
    }
}

async function handleAdminRoute() {
    if (!isAdminPath()) {
        return false;
    }
    showAccountPanelView();
    if (!currentAuthUser) {
        await refreshAuthMe();
    }
    if (!currentAuthUser || currentAuthUser.role !== "admin") {
        adminState.routeDenied = true;
        adminState.routeActive = false;
        accountState.username = null;
        accountState.profile = null;
        accountState.loading = false;
        accountState.errorKey = null;
        renderAccountPanel();
        return true;
    }
    adminState.routeDenied = false;
    adminState.routeActive = true;
    await loadAccountProfile(currentAuthUser.username, { adminRoute: true });
    if (adminState.tab === "users") {
        await loadAdminUsers();
    } else if (adminState.tab === "api-keys") {
        await loadAdminApiKeys();
    } else if (adminState.tab === "review-queue") {
        await loadAdminReviewQueue();
    } else if (adminState.tab === "assets") {
        await loadAdminAssets();
    } else if (adminState.tab === "audit-logs") {
        await loadAdminAuditLogs();
    } else {
        await loadAdminHealth();
    }
    if (adminState.tab !== "review-queue" && !adminState.reviewQueue.loading) {
        await loadAdminReviewQueue({ silent: true });
    }
    return true;
}

function navigateToAdmin() {
    if (!isAdminPath()) {
        history.pushState({}, "", "/admin");
    }
    handleAdminRoute();
}

function initAuthAndAccount() {
    const modalEl = document.getElementById("authModal");
    const formEl = document.getElementById("authForm");
    const accountPanelEl = document.getElementById("accountPanel");

    document.getElementById("openAuthModalBtn")?.addEventListener("click", () => {
        openAuthModal("login");
    });
    document.getElementById("openRegisterModalBtn")?.addEventListener("click", () => {
        openAuthModal("register");
    });
    document.getElementById("authTabLogin")?.addEventListener("click", () => {
        setAuthModalMode("login");
    });
    document.getElementById("authTabRegister")?.addEventListener("click", () => {
        setAuthModalMode("register");
    });
    document.getElementById("authModalClose")?.addEventListener("click", closeAuthModal);
    modalEl?.addEventListener("click", (event) => {
        if (event.target === modalEl) {
            closeAuthModal();
        }
    });

    formEl?.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (authSubmitting) {
            return;
        }

        const mode = authModalMode;
        let payload;
        if (mode === "register") {
            const username = (document.getElementById("authUsername")?.value || "")
                .trim()
                .toLowerCase();
            const email = (document.getElementById("authEmail")?.value || "").trim();
            const password = document.getElementById("authPassword")?.value || "";
            const displayName = (document.getElementById("authDisplayName")?.value || "").trim();
            if (!username || !email || !password) {
                showAuthError(t("authGenericError"));
                return;
            }
            payload = { username, email, password };
            if (displayName) {
                payload.displayName = displayName;
            }
        } else {
            const identifier = (document.getElementById("authIdentifier")?.value || "").trim();
            const password = document.getElementById("authPassword")?.value || "";
            if (!identifier || !password) {
                showAuthError(t("authGenericError"));
                return;
            }
            payload = { identifier, password };
        }

        authSubmitting = true;
        hideAuthError();
        updateAuthModalTexts();
        const submitEl = document.getElementById("authSubmit");
        if (submitEl) submitEl.disabled = true;

        try {
            const response = await authApiFetch(
                mode === "register" ? "/api/auth/register" : "/api/auth/login",
                {
                    method: "POST",
                    body: JSON.stringify(payload)
                }
            );
            const data = await readJsonSafe(response);

            if (!response.ok || !data || !data.success) {
                showAuthError((data && data.message) || t("authGenericError"));
                return;
            }

            currentAuthUser = data.user || currentAuthUser;
            formEl.reset();
            closeAuthModal();
            renderSidebarAccount();
            await hydrateAccountPrefs(true);
            const username = (currentAuthUser && currentAuthUser.username) || "";
            showToast(
                "success",
                mode === "register"
                    ? t("authRegisteredToast", { username })
                    : t("authWelcome", { username })
            );
            if (isAdminPath()) {
                await handleAdminRoute();
            } else if (accountState.username) {
                await loadAccountProfile(accountState.username);
            }
        } catch {
            showAuthError(t("authOffline"));
        } finally {
            authSubmitting = false;
            if (submitEl) submitEl.disabled = false;
            updateAuthModalTexts();
        }
    });

    document.getElementById("sidebarAccountLink")?.addEventListener("click", (event) => {
        if (!currentAuthUser) {
            return;
        }
        event.preventDefault();
        navigateToAccount(currentAuthUser.username);
    });
    document.getElementById("sidebarSignOutBtn")?.addEventListener("click", () => {
        signOutCurrentUser();
    });
    document.getElementById("passkeySignInBtn")?.addEventListener("click", () => {
        signInWithPasskey();
    });

    accountPanelEl?.addEventListener("click", (event) => {
        const tabEl = event.target.closest("[data-account-tab]");
        if (tabEl) {
            event.preventDefault();
            setAccountTab(tabEl.dataset.accountTab);
            return;
        }

        const adminTabEl = event.target.closest("[data-admin-tab]");
        if (adminTabEl) {
            event.preventDefault();
            setAdminTab(adminTabEl.dataset.adminTab);
            return;
        }

        const revokeEl = event.target.closest("[data-session-revoke]");
        if (revokeEl) {
            event.preventDefault();
            revokeAccountSession(revokeEl.dataset.sessionRevoke);
            return;
        }

        const apiKeyRevokeEl = event.target.closest("[data-api-key-revoke]");
        if (apiKeyRevokeEl) {
            event.preventDefault();
            revokeAccountApiKey(apiKeyRevokeEl.dataset.apiKeyRevoke);
            return;
        }

        const passkeyRemoveEl = event.target.closest("[data-passkey-remove]");
        if (passkeyRemoveEl) {
            event.preventDefault();
            removePasskey(passkeyRemoveEl.dataset.passkeyRemove);
            return;
        }

        const oauthUnlinkEl = event.target.closest("[data-oauth-unlink]");
        if (oauthUnlinkEl) {
            event.preventDefault();
            unlinkOauthProvider(oauthUnlinkEl.dataset.oauthUnlink);
            return;
        }

        const avatarActionEl = event.target.closest("[data-account-action]");
        if (avatarActionEl) {
            const action = avatarActionEl.dataset.accountAction;
            if (action === "upload-avatar") {
                event.preventDefault();
                document.getElementById("accountAvatarInput")?.click();
                return;
            }
            if (action === "remove-avatar") {
                event.preventDefault();
                removeAccountAvatar();
                return;
            }
        }

        const assetEditEl = event.target.closest("[data-asset-edit]");
        if (assetEditEl) {
            event.preventDefault();
            openAssetEditModal(assetEditEl.dataset.assetEdit);
            return;
        }

        const assetDeleteEl = event.target.closest("[data-asset-delete]");
        if (assetDeleteEl) {
            event.preventDefault();
            deleteAccountAsset(assetDeleteEl.dataset.assetDelete);
            return;
        }

        const adminActionEl = event.target.closest("[data-admin-action]");
        if (adminActionEl) {
            event.preventDefault();
            const action = adminActionEl.dataset.adminAction;
            if (action === "toggle-role") {
                adminUpdateUser(adminActionEl.dataset.userPublicId, {
                    role: adminActionEl.dataset.nextRole
                });
            } else if (action === "toggle-status") {
                adminUpdateUser(adminActionEl.dataset.userPublicId, {
                    status: adminActionEl.dataset.nextStatus
                });
            } else if (action === "revoke-user-sessions") {
                adminRevokeUserSessions(adminActionEl.dataset.userPublicId);
            } else if (action === "revoke-admin-key") {
                adminRevokeApiKey(adminActionEl.dataset.keyPublicId);
            } else if (action === "refresh-users") {
                loadAdminUsers();
            } else if (action === "refresh-keys") {
                loadAdminApiKeys();
            } else if (action === "refresh-logs") {
                loadAdminAuditLogs();
            } else if (action === "refresh-health") {
                loadAdminHealth();
            } else if (action === "refresh-assets") {
                loadAdminAssets();
            } else if (action === "refresh-review") {
                loadAdminReviewQueue();
            } else if (action === "approve-review") {
                adminApproveReview(adminActionEl.dataset.assetPublicId);
            } else if (action === "reject-review") {
                adminRejectReview(adminActionEl.dataset.assetPublicId);
            } else if (action === "preview-review") {
                const asset = findPublishedAsset(adminActionEl.dataset.assetPublicId);
                if (asset) {
                    openAssetPreview(asset);
                }
            } else if (action === "moderate-asset") {
                adminModerateAsset(
                    adminActionEl.dataset.assetPublicId,
                    adminActionEl.dataset.nextStatus
                );
            }
            return;
        }

        const actionEl = event.target.closest("[data-account-action]");
        if (!actionEl) {
            return;
        }
        const action = actionEl.dataset.accountAction;
        if (action === "signout") {
            signOutCurrentUser();
        } else if (action === "new-asset") {
            openCommunityPublish();
        } else if (action === "back") {
            if (parseAccountPath(location.pathname) || isAdminPath()) {
                history.pushState({}, "", "/");
            }
            adminState.routeActive = false;
            adminState.routeDenied = false;
            if (typeof activateViewExternal === "function") {
                activateViewExternal("exporter");
            }
        } else if (action === "revoke-others") {
            revokeOtherAccountSessions();
        } else if (action === "sync-prefs") {
            syncAccountPrefsNow();
        } else if (action === "copy-api-key") {
            const raw = accountState.createdApiKey && accountState.createdApiKey.raw;
            if (raw) {
                copyPlainText(
                    raw,
                    () => showToast("success", t("accountApiKeyCopied")),
                    () => showToast("error", t("authGenericError"))
                );
            }
        } else if (action === "dismiss-api-key") {
            accountState.createdApiKey = null;
            renderAccountPanel();
        }
    });

    accountPanelEl?.addEventListener("submit", (event) => {
        const form = event.target;
        if (!form) {
            return;
        }
        if (form.matches("[data-passkey-rename-form]")) {
            event.preventDefault();
            handleRenamePasskey(form.dataset.passkeyRenameForm, form);
            return;
        }
        if (!form.id) {
            return;
        }
        if (form.id === "accountProfileForm") {
            event.preventDefault();
            handleProfileSave(form);
        } else if (form.id === "accountPasswordForm") {
            event.preventDefault();
            handlePasswordChange(form);
        } else if (form.id === "accountApiKeyForm") {
            event.preventDefault();
            handleCreateApiKey(form);
        } else if (form.id === "accountPasskeyForm") {
            event.preventDefault();
            handleAddPasskey(form);
        } else if (form.id === "adminUserFilters") {
            event.preventDefault();
            adminState.users.q = (document.getElementById("adminUserSearch")?.value || "").trim();
            adminState.users.role = document.getElementById("adminUserRoleFilter")?.value || "";
            adminState.users.status = document.getElementById("adminUserStatusFilter")?.value || "";
            loadAdminUsers();
        } else if (form.id === "adminApiKeyFilters") {
            event.preventDefault();
            adminState.keys.q = (document.getElementById("adminApiKeySearch")?.value || "").trim();
            adminState.keys.status = document.getElementById("adminApiKeyStatusFilter")?.value || "";
            loadAdminApiKeys();
        } else if (form.id === "adminAuditFilters") {
            event.preventDefault();
            adminState.logs.action = document.getElementById("adminAuditActionFilter")?.value || "";
            loadAdminAuditLogs();
        } else if (form.id === "adminAssetFilters") {
            event.preventDefault();
            adminState.assets.q = (document.getElementById("adminAssetSearch")?.value || "").trim();
            adminState.assets.status = document.getElementById("adminAssetStatusFilter")?.value || "";
            loadAdminAssets();
        } else if (form.id === "adminReviewFilters") {
            event.preventDefault();
            adminState.reviewQueue.q = (document.getElementById("adminReviewSearch")?.value || "").trim();
            adminState.reviewQueue.status = document.getElementById("adminReviewStatusFilter")?.value || "pending_review";
            loadAdminReviewQueue();
        }
    });

    accountPanelEl?.addEventListener("change", (event) => {
        const target = event.target;
        if (!target || !target.id) {
            return;
        }
        if (target.id === "accountAvatarInput") {
            const file = target.files && target.files[0];
            target.value = "";
            if (file) {
                handleAvatarUpload(file);
            }
            return;
        }
        if (
            target.id === "adminUserRoleFilter" ||
            target.id === "adminUserStatusFilter"
        ) {
            adminState.users.q = (document.getElementById("adminUserSearch")?.value || "").trim();
            adminState.users.role = document.getElementById("adminUserRoleFilter")?.value || "";
            adminState.users.status = document.getElementById("adminUserStatusFilter")?.value || "";
            loadAdminUsers();
        } else if (target.id === "adminApiKeyStatusFilter") {
            adminState.keys.q = (document.getElementById("adminApiKeySearch")?.value || "").trim();
            adminState.keys.status = target.value || "";
            loadAdminApiKeys();
        } else if (target.id === "adminAuditActionFilter") {
            adminState.logs.action = target.value || "";
            loadAdminAuditLogs();
        } else if (target.id === "adminAssetStatusFilter") {
            adminState.assets.q = (document.getElementById("adminAssetSearch")?.value || "").trim();
            adminState.assets.status = target.value || "";
            loadAdminAssets();
        } else if (target.id === "adminReviewStatusFilter") {
            adminState.reviewQueue.q = (document.getElementById("adminReviewSearch")?.value || "").trim();
            adminState.reviewQueue.status = target.value || "pending_review";
            loadAdminReviewQueue();
        }
    });

    window.addEventListener("popstate", () => {
        if (isAdminPath()) {
            handleAdminRoute();
            return;
        }
        const routeUsername = parseAccountPath(location.pathname);
        if (routeUsername) {
            loadAccountProfile(routeUsername);
        } else if (typeof activateViewExternal === "function") {
            activateViewExternal("exporter");
        }
    });

    loadAuthProviders();
    handleOAuthQueryFlags();

    if (isAdminPath()) {
        handleAdminRoute();
        return;
    }

    const initialRouteUsername = parseAccountPath(location.pathname);
    if (initialRouteUsername) {
        loadAccountProfile(initialRouteUsername);
    } else {
        refreshAuthMe();
    }
}


// ============================================================================
// Roblox Converter (Stage 1)
// ============================================================================

const CONVERTER_DEFAULT_CLASSES = Object.freeze(["Part", "WedgePart", "CornerWedgePart", "TrussPart"]);
const CONVERTER_GEOMETRY_CLASSES = Object.freeze(["Part", "WedgePart", "CornerWedgePart", "TrussPart", "MeshPart"]);
const CONVERTER_DEFAULT_EXCLUDE = "Baseplate, SpawnLocation, Hitbox, Barrier";
const CONVERTER_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;

function createConverterState() {
    return {
        jobId: null,
        fileName: "",
        fileFormat: "",
        expiresAt: null,
        inspect: null,
        selectedIds: new Set(),
        classes: new Set(CONVERTER_DEFAULT_CLASSES),
        skipTransparent: true,
        skipBaseplate: false,
        centerOrigin: false,
        meshPartPlaceholders: false,
        includeKeywords: "",
        excludeKeywords: "",
        boundsEnabled: false,
        bounds: { centerX: 0, centerY: 0, centerZ: 0, radius: 50 },
        scale: "1",
        grouping: "by-model",
        includeMtl: true,
        outputFormat: "zip",
        loadingInspect: false,
        loadingExport: false,
        loadingPreview: false,
        summaryLoading: false,
        summary: null,
        summaryError: "",
        summarySeq: 0,
        summaryTimer: null,
        uploadError: null,
        exportError: null,
        previewOpen: false,
        previewRenderer: null,
        previewScene: null,
        previewCamera: null,
        previewControls: null,
        previewRaf: null,
        previewResizeHandler: null,
        previewObject: null
    };
}

let converterState = createConverterState();

function converterErrorMessage(code, fallback) {
    const key = converterErrorKey(code);
    if (key) {
        const translated = t(key);
        if (translated && translated !== key) return translated;
    }
    return fallback || t("converterErrorGeneric");
}

function converterDisplayError(error) {
    if (!error) return "";
    if (error.key) {
        const translated = t(error.key);
        if (translated && translated !== error.key) return translated;
    }
    if (error.code) {
        const translated = converterErrorMessage(error.code, error.message);
        if (translated) return translated;
    }
    return error.message || t("converterErrorGeneric");
}

function converterReasonLabel(reason) {
    const key = `converterReason_${reason}`;
    const translated = t(key);
    return translated && translated !== key ? translated : reason;
}

function converterFormatExpiry(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return "";
    try {
        return date.toLocaleTimeString(getCurrentLang() === "id" ? "id-ID" : "en-US", {
            hour: "2-digit",
            minute: "2-digit"
        });
    } catch {
        return date.toISOString().slice(11, 16);
    }
}

function buildConverterFilters() {
    const state = converterState;
    const filters = {
        selectedIds: [...state.selectedIds],
        classes: [...state.classes],
        skipTransparent: Boolean(state.skipTransparent),
        excludeNamePattern: state.excludeKeywords.trim(),
        meshPartPlaceholders: Boolean(state.meshPartPlaceholders)
    };
    if (state.includeKeywords.trim()) {
        filters.includeNamePattern = state.includeKeywords.trim();
    }
    if (state.boundsEnabled) {
        filters.bounds = {
            centerX: Number(state.bounds.centerX) || 0,
            centerY: Number(state.bounds.centerY) || 0,
            centerZ: Number(state.bounds.centerZ) || 0,
            radius: Number(state.bounds.radius) || 0
        };
    }
    return filters;
}

function buildConverterOptions(extra = {}) {
    const state = converterState;
    return {
        scale: Number(state.scale) || 1,
        centerOrigin: Boolean(state.centerOrigin),
        grouping: state.grouping,
        includeMtl: Boolean(state.includeMtl),
        outputFormat: state.outputFormat,
        meshPartPlaceholders: Boolean(state.meshPartPlaceholders),
        ...extra
    };
}

function disposeConverterPreview() {
    const state = converterState;
    if (!state) return;
    if (state.previewRaf) {
        cancelAnimationFrame(state.previewRaf);
        state.previewRaf = null;
    }
    if (state.previewResizeHandler) {
        window.removeEventListener("resize", state.previewResizeHandler);
        state.previewResizeHandler = null;
    }
    if (state.previewControls && typeof state.previewControls.dispose === "function") {
        state.previewControls.dispose();
        state.previewControls = null;
    }
    if (state.previewObject) {
        disposePreviewObject(state.previewObject);
        state.previewObject = null;
    }
    if (state.previewScene) {
        state.previewScene.clear();
        state.previewScene = null;
    }
    if (state.previewRenderer) {
        state.previewRenderer.dispose();
        state.previewRenderer = null;
    }
    state.previewCamera = null;
    state.previewOpen = false;
    const wrap = document.getElementById("converterPreviewWrap");
    if (wrap) wrap.hidden = true;
    const stateEl = document.getElementById("converterPreviewState");
    if (stateEl) {
        stateEl.textContent = "";
        stateEl.hidden = true;
    }
}

function closeConverterPreview() {
    disposeConverterPreview();
}

async function discardConverterJob(jobId) {
    if (!jobId) return;
    try {
        await fetch(`${BACKEND_URL}/api/converter/${encodeURIComponent(jobId)}`, {
            method: "DELETE",
            credentials: "include",
            headers: acceptLanguageHeaders()
        });
    } catch {
        // Best-effort cleanup; server TTL also removes staged jobs.
    }
}

function resetConverter(options = {}) {
    const oldJobId = converterState.jobId;
    if (converterState.summaryTimer) {
        clearTimeout(converterState.summaryTimer);
    }
    converterState.summarySeq += 1;
    disposeConverterPreview();
    if (!options.skipDiscard && oldJobId) {
        discardConverterJob(oldJobId);
    }
    converterState = createConverterState();
    const fileInput = document.getElementById("converterFileInput");
    if (fileInput) fileInput.value = "";
    syncConverterInputs();
    renderConverter();
}

function syncConverterInputs() {
    const state = converterState;
    const setChecked = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.checked = Boolean(value);
    };
    const setValue = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.value = String(value);
    };
    setChecked("converterSkipTransparent", state.skipTransparent);
    setChecked("converterSkipBaseplate", state.skipBaseplate);
    setChecked("converterCenterOrigin", state.centerOrigin);
    setChecked("converterMeshPartPlaceholders", state.meshPartPlaceholders);
    setChecked("converterBoundsEnabled", state.boundsEnabled);
    setChecked("converterIncludeMtl", state.includeMtl);
    setValue("converterIncludeKeywords", state.includeKeywords);
    setValue("converterExcludeKeywords", state.excludeKeywords);
    setValue("converterBoundsX", state.bounds.centerX);
    setValue("converterBoundsY", state.bounds.centerY);
    setValue("converterBoundsZ", state.bounds.centerZ);
    setValue("converterBoundsRadius", state.bounds.radius);
    setValue("converterScale", state.scale);
    setValue("converterGrouping", state.grouping);
    setValue("converterOutputFormat", state.outputFormat);
    const boundsFields = document.getElementById("converterBoundsFields");
    if (boundsFields) boundsFields.hidden = !state.boundsEnabled;
}

function renderConverterFileSummary() {
    const el = document.getElementById("converterFileSummary");
    if (!el) return;
    const state = converterState;
    el.replaceChildren();
    if (!state.inspect) {
        el.hidden = true;
        return;
    }
    el.hidden = false;
    const title = document.createElement("strong");
    title.className = "converter-file-name";
    title.textContent = state.fileName;
    const info = document.createElement("span");
    info.className = "converter-file-meta";
    info.textContent = t("converterFileInfo", {
        format: String(state.fileFormat || "").toUpperCase(),
        instances: state.inspect.totalInstances
    });
    const expiry = document.createElement("span");
    expiry.className = "converter-file-expiry";
    expiry.textContent = t("converterExpiresAt", { time: converterFormatExpiry(state.expiresAt) });
    el.append(title, info, expiry);
}

function renderConverterTree() {
    const container = document.getElementById("converterTree");
    if (!container) return;
    container.replaceChildren();
    const state = converterState;
    const inspect = state.inspect;
    if (!inspect) return;
    const query = String(document.getElementById("converterTreeSearch")?.value || "").trim().toLowerCase();
    const matches = (node) => {
        if (!query) return true;
        const haystack = `${node.name || ""} ${node.className || ""} ${node.path || ""}`.toLowerCase();
        if (haystack.includes(query)) return true;
        return (node.children || []).some((child) => matches(child));
    };
    const nodeClassSummary = (node) => {
        const entries = Object.entries(node.classCounts || {})
            .filter(([, count]) => Number(count) > 0)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([cls, count]) => `${cls}: ${count}`);
        return entries.join(", ") || "—";
    };
    const build = (node) => {
        if (!matches(node)) return null;
        const wrapper = document.createElement("div");
        wrapper.className = "converter-tree-node";
        const row = document.createElement("label");
        row.className = "converter-tree-row";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = state.selectedIds.has(node.id);
        checkbox.dataset.converterNodeId = node.id;
        checkbox.addEventListener("change", () => {
            if (checkbox.checked) converterState.selectedIds.add(node.id);
            else converterState.selectedIds.delete(node.id);
            scheduleConverterSummary();
        });
        const name = document.createElement("span");
        name.className = "converter-tree-name";
        name.textContent = node.name || node.className;
        const cls = document.createElement("span");
        cls.className = "converter-tree-class";
        cls.textContent = node.className;
        const meta = document.createElement("span");
        meta.className = "converter-tree-meta";
        meta.textContent = t("converterNodeMeta", {
            classes: nodeClassSummary(node),
            count: Number(node.totalInstances) || 0
        });
        row.append(checkbox, name, cls, meta);
        wrapper.append(row);
        if (Array.isArray(node.sampleChildren) && node.sampleChildren.length) {
            const samples = document.createElement("div");
            samples.className = "converter-tree-samples";
            samples.textContent = node.sampleChildren.join(", ");
            samples.title = node.sampleChildren.join(", ");
            wrapper.append(samples);
        }
        const childNodes = (node.children || []).map(build).filter(Boolean);
        if (childNodes.length) {
            const childrenEl = document.createElement("div");
            childrenEl.className = "converter-tree-children";
            for (const childEl of childNodes) childrenEl.append(childEl);
            wrapper.append(childrenEl);
        }
        if (node.truncated) {
            const truncated = document.createElement("div");
            truncated.className = "converter-tree-truncated";
            truncated.textContent = t("converterTreeTruncated");
            wrapper.append(truncated);
        }
        return wrapper;
    };
    const treeEls = (inspect.tree || []).map(build).filter(Boolean);
    if (!treeEls.length) {
        const empty = document.createElement("div");
        empty.className = "converter-tree-empty";
        empty.textContent = t("converterTreeEmpty");
        container.append(empty);
        return;
    }
    for (const el of treeEls) container.append(el);
}

function renderConverterPills() {
    const container = document.getElementById("converterClassPills");
    if (!container) return;
    container.replaceChildren();
    const inspect = converterState.inspect;
    if (!inspect) return;
    for (const cls of CONVERTER_GEOMETRY_CLASSES) {
        const count = Number((inspect.classCounts || {})[cls]) || 0;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "converter-pill";
        btn.dataset.converterClass = cls;
        const active = converterState.classes.has(cls);
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
        btn.textContent = `${cls} (${count})`;
        container.append(btn);
    }
}

function renderConverterSummary() {
    const el = document.getElementById("converterSummary");
    const errEl = document.getElementById("converterSummaryError");
    if (!el) return;
    el.replaceChildren();
    const state = converterState;
    if (errEl) {
        errEl.hidden = !state.summaryError;
        errEl.textContent = state.summaryError || "";
    }
    if (!state.jobId) return;
    if (state.summaryLoading) {
        const loading = document.createElement("p");
        loading.className = "converter-summary-loading";
        loading.textContent = t("converterSummaryLoading");
        el.append(loading);
        return;
    }
    const summary = state.summary;
    if (!summary) return;
    const title = document.createElement("h4");
    title.className = "converter-summary-title";
    title.textContent = t("converterSummaryTitle");
    el.append(title);
    const grid = document.createElement("div");
    grid.className = "converter-summary-grid";
    const facts = [
        [t("converterSummaryIncluded"), summary.includedParts],
        [t("converterSummaryTriangles"), summary.triangles],
        [t("converterSummaryVertices"), summary.vertices],
        [t("converterSummaryMaterials"), summary.materials],
        [t("converterSummaryGroups"), summary.groups],
        [t("converterSummarySkipped"), summary.skippedTotal]
    ];
    for (const [label, value] of facts) {
        const fact = document.createElement("div");
        fact.className = "converter-summary-fact";
        const dt = document.createElement("span");
        dt.className = "converter-summary-label";
        dt.textContent = label;
        const dd = document.createElement("strong");
        dd.className = "converter-summary-value";
        dd.textContent = String(Number(value) || 0);
        fact.append(dt, dd);
        grid.append(fact);
    }
    el.append(grid);
    if (!summary.includedParts) {
        const empty = document.createElement("p");
        empty.className = "converter-summary-empty";
        empty.textContent = t("converterSummaryEmpty");
        el.append(empty);
    }
    const skippedTitle = document.createElement("div");
    skippedTitle.className = "converter-skipped-title";
    skippedTitle.textContent = t("converterSummarySkipped");
    el.append(skippedTitle);
    if (Array.isArray(summary.skipped) && summary.skipped.length) {
        const list = document.createElement("ul");
        list.className = "converter-skipped-list";
        for (const entry of summary.skipped) {
            const li = document.createElement("li");
            li.textContent = t("converterSummarySkippedItem", {
                className: entry.className,
                reason: converterReasonLabel(entry.reason),
                count: entry.count
            });
            list.append(li);
        }
        el.append(list);
    } else {
        const none = document.createElement("p");
        none.className = "converter-summary-empty";
        none.textContent = t("converterSummaryNoSkipped");
        el.append(none);
    }
}

function renderConverterControls() {
    const state = converterState;
    const chooseBtn = document.getElementById("converterChooseBtn");
    const exportBtn = document.getElementById("converterExportBtn");
    const previewBtn = document.getElementById("converterPreviewBtn");
    const dropzone = document.getElementById("converterDropzone");
    if (chooseBtn) chooseBtn.disabled = state.loadingInspect;
    if (exportBtn) {
        exportBtn.disabled = !state.jobId || state.loadingExport;
        exportBtn.textContent = state.loadingExport ? t("converterExporting") : t("converterExportBtn");
    }
    if (previewBtn) previewBtn.disabled = !state.jobId || state.loadingPreview;
    if (dropzone) dropzone.classList.toggle("is-loading", state.loadingInspect);
    document.querySelectorAll("[data-converter-step-chip]").forEach((chip) => {
        const step = chip.dataset.converterStepChip;
        const active = step === "1" ? !state.jobId : step === "2" ? Boolean(state.jobId) : Boolean(state.summary);
        const done = step === "1" ? Boolean(state.jobId) : step === "2" ? Boolean(state.summary) : false;
        chip.classList.toggle("is-active", active);
        chip.classList.toggle("is-done", done);
    });
    const uploadError = document.getElementById("converterUploadError");
    if (uploadError) {
        const message = converterDisplayError(state.uploadError);
        uploadError.hidden = !message;
        uploadError.textContent = message;
    }
    const exportError = document.getElementById("converterExportError");
    if (exportError) {
        const message = converterDisplayError(state.exportError);
        exportError.hidden = !message;
        exportError.textContent = message;
    }
    const filterEmpty = document.getElementById("converterFilterEmpty");
    const filterPanel = document.getElementById("converterFilterPanel");
    const exportEmpty = document.getElementById("converterExportEmpty");
    const exportPanel = document.getElementById("converterExportPanel");
    const showExport = Boolean(state.jobId) || Boolean(state.exportError);
    if (filterEmpty) filterEmpty.hidden = Boolean(state.jobId);
    if (filterPanel) filterPanel.hidden = !state.jobId;
    if (exportEmpty) exportEmpty.hidden = showExport;
    if (exportPanel) exportPanel.hidden = !showExport;
}

function renderConverter() {
    renderConverterFileSummary();
    renderConverterTree();
    renderConverterPills();
    renderConverterSummary();
    renderConverterControls();
}

function scheduleConverterSummary() {
    const state = converterState;
    if (!state.jobId) return;
    if (state.summaryTimer) clearTimeout(state.summaryTimer);
    state.summaryTimer = setTimeout(() => {
        converterState.summaryTimer = null;
        fetchConverterSummary();
    }, 350);
}

async function fetchConverterSummary() {
    const state = converterState;
    const jobId = state.jobId;
    if (!jobId) return;
    const seq = ++state.summarySeq;
    state.summaryLoading = true;
    state.summaryError = "";
    renderConverterSummary();
    renderConverterControls();
    try {
        const response = await fetch(`${BACKEND_URL}/api/converter/export`, {
            method: "POST",
            credentials: "include",
            headers: { ...acceptLanguageHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({
                jobId,
                filters: buildConverterFilters(),
                options: buildConverterOptions({ dryRun: true })
            })
        });
        const data = await readJsonSafe(response);
        if (seq !== state.summarySeq) return;
        if (!response.ok || !data || !data.success) {
            state.summary = null;
            state.summaryError = converterErrorMessage(data && data.code, data && data.message) || t("converterSummaryError");
            if (response.status === 404 || response.status === 410) {
                state.jobId = null;
            }
        } else {
            state.summary = data.summary;
            state.summaryError = "";
        }
    } catch {
        if (seq === state.summarySeq) {
            state.summary = null;
            state.summaryError = t("converterErrorOffline");
        }
    } finally {
        if (seq === state.summarySeq) {
            state.summaryLoading = false;
            renderConverterSummary();
            renderConverterControls();
        }
    }
}

async function handleConverterFile(file) {
    const state = converterState;
    if (state.loadingInspect) return;
    const validationKey = validateConverterUploadFile(file, CONVERTER_UPLOAD_MAX_BYTES);
    if (validationKey) {
        state.uploadError = { key: validationKey };
        renderConverterControls();
        return;
    }
    const oldJobId = state.jobId;
    if (state.summaryTimer) clearTimeout(state.summaryTimer);
    state.summarySeq += 1;
    disposeConverterPreview();
    converterState = createConverterState();
    converterState.loadingInspect = true;
    renderConverter();
    if (oldJobId) discardConverterJob(oldJobId);

    const form = new FormData();
    form.append("file", file, file.name);
    try {
        const response = await fetch(`${BACKEND_URL}/api/converter/inspect`, {
            method: "POST",
            credentials: "include",
            headers: acceptLanguageHeaders(),
            body: form
        });
        const data = await readJsonSafe(response);
        if (!response.ok || !data || !data.success) {
            converterState.loadingInspect = false;
            converterState.uploadError = {
                code: data && data.code,
                message: data && data.message
            };
            renderConverter();
            return;
        }
        const next = converterState;
        next.loadingInspect = false;
        next.jobId = data.jobId;
        next.fileName = data.fileName;
        next.fileFormat = data.fileFormat;
        next.expiresAt = data.expiresAt;
        next.inspect = data;
        next.selectedIds = new Set();
        const workspaceNodes = (data.tree || []).filter((node) => node.className === "Workspace");
        const initialNodes = workspaceNodes.length ? workspaceNodes : (data.tree || []);
        for (const node of initialNodes) next.selectedIds.add(node.id);
        next.classes = new Set(CONVERTER_DEFAULT_CLASSES);
        next.uploadError = null;
        syncConverterInputs();
        renderConverter();
        fetchConverterSummary();
    } catch {
        converterState.loadingInspect = false;
        converterState.uploadError = { key: "converterErrorOffline" };
        renderConverter();
    }
}

async function runConverterExport() {
    const state = converterState;
    if (!state.jobId || state.loadingExport) return;
    state.loadingExport = true;
    state.exportError = null;
    renderConverterControls();
    try {
        const response = await fetch(`${BACKEND_URL}/api/converter/export`, {
            method: "POST",
            credentials: "include",
            headers: { ...acceptLanguageHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({
                jobId: state.jobId,
                filters: buildConverterFilters(),
                options: buildConverterOptions()
            })
        });
        if (!response.ok) {
            const data = await readJsonSafe(response);
            throw Object.assign(new Error("export failed"), {
                code: data && data.code,
                message: data && data.message
            });
        }
        const blob = await response.blob();
        const disposition = response.headers.get("content-disposition") || "";
        const match = /filename="([^"]+)"/.exec(disposition);
        const ext = state.outputFormat === "zip" ? "zip" : "obj";
        const fallbackStem = String(state.fileName || "model").replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9._ -]/g, "_") || "model";
        const filename = match ? match[1] : `${fallbackStem}_converted.${ext}`;
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.rel = "noopener";
        link.style.display = "none";
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        showToast("success", t("converterExportSuccess"));
        if (!state.summary) fetchConverterSummary();
    } catch (error) {
        if (error && (error.code === "converter_job_not_found" || error.code === "converter_job_expired")) {
            state.jobId = null;
        }
        state.exportError = error && error.code
            ? { code: error.code, message: error.message }
            : { key: "converterErrorGeneric" };
    } finally {
        converterState.loadingExport = false;
        renderConverterControls();
    }
}

async function runConverterPreview() {
    const state = converterState;
    if (!state.jobId || state.loadingPreview) return;
    disposeConverterPreview();
    state.loadingPreview = true;
    state.exportError = null;
    const wrap = document.getElementById("converterPreviewWrap");
    const canvasWrap = document.getElementById("converterPreviewCanvasWrap");
    const stateEl = document.getElementById("converterPreviewState");
    if (wrap) wrap.hidden = false;
    if (stateEl) {
        stateEl.textContent = t("converterPreviewLoading");
        stateEl.hidden = false;
    }
    renderConverterControls();
    try {
        const response = await fetch(`${BACKEND_URL}/api/converter/export`, {
            method: "POST",
            credentials: "include",
            headers: { ...acceptLanguageHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({
                jobId: state.jobId,
                filters: buildConverterFilters(),
                options: buildConverterOptions({ outputFormat: "obj", includeMtl: false })
            })
        });
        if (!response.ok) {
            const data = await readJsonSafe(response);
            throw Object.assign(new Error("preview failed"), {
                code: data && data.code,
                message: data && data.message
            });
        }
        const objText = await response.text();
        const parsed = new OBJLoader().parse(objText);
        let meshCount = 0;
        parsed.traverse((child) => {
            if (child.isMesh) meshCount += 1;
        });
        if (!meshCount) {
            if (stateEl) {
                stateEl.textContent = t("converterPreviewEmpty");
                stateEl.hidden = false;
            }
            return;
        }
        if (!canvasWrap) return;
        const oldCanvas = document.getElementById("converterPreviewCanvas");
        const canvas = oldCanvas ? oldCanvas.cloneNode(false) : document.createElement("canvas");
        canvas.id = "converterPreviewCanvas";
        if (oldCanvas && oldCanvas.parentElement) oldCanvas.replaceWith(canvas);
        else canvasWrap.prepend(canvas);
        const width = Math.max(240, canvasWrap.clientWidth || 640);
        const height = Math.max(200, canvasWrap.clientHeight || 360);
        let renderer;
        try {
            renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
        } catch {
            if (stateEl) {
                stateEl.textContent = t("converterPreviewUnavailable");
                stateEl.hidden = false;
            }
            return;
        }
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.setSize(width, height, false);
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 10000);
        const controls = new OrbitControls(camera, canvas);
        controls.enableDamping = true;
        controls.dampingFactor = 0.08;
        controls.autoRotate = true;
        controls.autoRotateSpeed = 1.4;
        scene.add(new THREE.AmbientLight(0xffffff, 1.5));
        const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
        keyLight.position.set(4, 8, 5);
        scene.add(keyLight);
        const fillLight = new THREE.DirectionalLight(0xffffff, 0.9);
        fillLight.position.set(-5, 2, -4);
        scene.add(fillLight);

        const box = new THREE.Box3().setFromObject(parsed);
        const sphere = box.getBoundingSphere(new THREE.Sphere());
        const radius = Number.isFinite(sphere.radius) && sphere.radius > 0 ? sphere.radius : 1;
        const center = sphere.center.clone();
        parsed.position.sub(center);
        camera.position.set(radius * 1.8, radius * 1.35, radius * 2.2);
        camera.near = Math.max(radius / 1000, 0.001);
        camera.far = Math.max(radius * 100, 100);
        camera.updateProjectionMatrix();
        controls.target.set(0, 0, 0);
        controls.update();
        scene.add(parsed);

        converterState.previewOpen = true;
        converterState.previewRenderer = renderer;
        converterState.previewScene = scene;
        converterState.previewCamera = camera;
        converterState.previewControls = controls;
        converterState.previewObject = parsed;
        converterState.previewResizeHandler = () => {
            if (!converterState.previewOpen) return;
            const w = Math.max(220, canvasWrap.clientWidth || width);
            const h = Math.max(180, canvasWrap.clientHeight || height);
            camera.aspect = w / h;
            camera.updateProjectionMatrix();
            renderer.setSize(w, h, false);
        };
        window.addEventListener("resize", converterState.previewResizeHandler);
        const animate = () => {
            if (!converterState.previewOpen) return;
            converterState.previewRaf = requestAnimationFrame(animate);
            controls.update();
            renderer.render(scene, camera);
        };
        animate();
        if (stateEl) {
            stateEl.textContent = t("converterPreviewHint");
            stateEl.hidden = false;
        }
    } catch (error) {
        if (error && (error.code === "converter_job_not_found" || error.code === "converter_job_expired")) {
            converterState.jobId = null;
        }
        if (stateEl) {
            stateEl.textContent = converterErrorMessage(error && error.code, error && error.message) || t("converterPreviewFailed");
            stateEl.hidden = false;
        }
    } finally {
        converterState.loadingPreview = false;
        renderConverterControls();
    }
}

function initConverterUI() {
    const dropzone = document.getElementById("converterDropzone");
    const fileInput = document.getElementById("converterFileInput");
    const chooseBtn = document.getElementById("converterChooseBtn");
    const resetBtn = document.getElementById("converterResetBtn");
    const treeSearch = document.getElementById("converterTreeSearch");
    const pills = document.getElementById("converterClassPills");
    const exportBtn = document.getElementById("converterExportBtn");
    const previewBtn = document.getElementById("converterPreviewBtn");
    const previewClose = document.getElementById("converterPreviewClose");
    if (!dropzone || !fileInput) return;

    const openPicker = () => {
        if (!converterState.loadingInspect) fileInput.click();
    };
    dropzone.addEventListener("click", openPicker);
    dropzone.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openPicker();
        }
    });
    chooseBtn?.addEventListener("click", openPicker);
    fileInput.addEventListener("change", () => {
        const file = fileInput.files && fileInput.files[0];
        fileInput.value = "";
        if (file) handleConverterFile(file);
    });
    dropzone.addEventListener("dragenter", (event) => {
        event.preventDefault();
        dropzone.classList.add("is-dragover");
    });
    dropzone.addEventListener("dragover", (event) => {
        event.preventDefault();
        dropzone.classList.add("is-dragover");
    });
    dropzone.addEventListener("dragleave", () => {
        dropzone.classList.remove("is-dragover");
    });
    dropzone.addEventListener("drop", (event) => {
        event.preventDefault();
        dropzone.classList.remove("is-dragover");
        const file = event.dataTransfer && event.dataTransfer.files ? event.dataTransfer.files[0] : null;
        if (file) handleConverterFile(file);
    });
    resetBtn?.addEventListener("click", () => resetConverter());
    treeSearch?.addEventListener("input", () => renderConverterTree());
    pills?.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-converter-class]");
        if (!btn) return;
        const cls = btn.dataset.converterClass;
        if (converterState.classes.has(cls)) converterState.classes.delete(cls);
        else converterState.classes.add(cls);
        renderConverterPills();
        scheduleConverterSummary();
    });

    document.getElementById("converterSkipTransparent")?.addEventListener("change", (event) => {
        converterState.skipTransparent = event.target.checked;
        scheduleConverterSummary();
    });
    document.getElementById("converterSkipBaseplate")?.addEventListener("change", (event) => {
        converterState.skipBaseplate = event.target.checked;
        const input = document.getElementById("converterExcludeKeywords");
        if (event.target.checked) {
            converterState.excludeKeywords = CONVERTER_DEFAULT_EXCLUDE;
            if (input) input.value = CONVERTER_DEFAULT_EXCLUDE;
        } else if (input && input.value.trim() === CONVERTER_DEFAULT_EXCLUDE) {
            converterState.excludeKeywords = "";
            input.value = "";
        }
        scheduleConverterSummary();
    });
    document.getElementById("converterExcludeKeywords")?.addEventListener("input", (event) => {
        converterState.excludeKeywords = event.target.value;
        const terms = parseConverterKeywords(event.target.value);
        const defaults = parseConverterKeywords(CONVERTER_DEFAULT_EXCLUDE);
        const hasAllDefaults = defaults.every((term) => terms.includes(term));
        converterState.skipBaseplate = hasAllDefaults;
        const checkbox = document.getElementById("converterSkipBaseplate");
        if (checkbox) checkbox.checked = hasAllDefaults;
        scheduleConverterSummary();
    });
    document.getElementById("converterIncludeKeywords")?.addEventListener("input", (event) => {
        converterState.includeKeywords = event.target.value;
        scheduleConverterSummary();
    });
    document.getElementById("converterCenterOrigin")?.addEventListener("change", (event) => {
        converterState.centerOrigin = event.target.checked;
        scheduleConverterSummary();
    });
    document.getElementById("converterMeshPartPlaceholders")?.addEventListener("change", (event) => {
        converterState.meshPartPlaceholders = event.target.checked;
        if (event.target.checked) {
            converterState.classes.add("MeshPart");
            renderConverterPills();
        }
        scheduleConverterSummary();
    });
    document.getElementById("converterBoundsEnabled")?.addEventListener("change", (event) => {
        converterState.boundsEnabled = event.target.checked;
        const fields = document.getElementById("converterBoundsFields");
        if (fields) fields.hidden = !converterState.boundsEnabled;
        scheduleConverterSummary();
    });
    for (const [id, key] of [
        ["converterBoundsX", "centerX"],
        ["converterBoundsY", "centerY"],
        ["converterBoundsZ", "centerZ"],
        ["converterBoundsRadius", "radius"]
    ]) {
        document.getElementById(id)?.addEventListener("input", (event) => {
            const value = Number(event.target.value);
            converterState.bounds[key] = Number.isFinite(value) ? value : 0;
            scheduleConverterSummary();
        });
    }
    document.getElementById("converterScale")?.addEventListener("change", (event) => {
        converterState.scale = event.target.value || "1";
        scheduleConverterSummary();
    });
    document.getElementById("converterGrouping")?.addEventListener("change", (event) => {
        converterState.grouping = event.target.value || "by-model";
        scheduleConverterSummary();
    });
    document.getElementById("converterIncludeMtl")?.addEventListener("change", (event) => {
        converterState.includeMtl = event.target.checked;
        scheduleConverterSummary();
    });
    document.getElementById("converterOutputFormat")?.addEventListener("change", (event) => {
        converterState.outputFormat = event.target.value === "obj" ? "obj" : "zip";
    });
    exportBtn?.addEventListener("click", runConverterExport);
    previewBtn?.addEventListener("click", runConverterPreview);
    previewClose?.addEventListener("click", closeConverterPreview);
    syncConverterInputs();
    renderConverter();
}

initImageFallbackHandling();
initAuthAndAccount();
initAssetsUI();
initConverterUI();

setLanguage(getCurrentLang());

// Reload starts disabled until an avatar is loaded; Download stays enabled so
// a format can be chosen up front.
refreshControls();

renderApiStatus("checking");

// Clear a pending API test flag left by Apply/Unset. The normal page-load
// health check below already runs once and shows a localized result toast
// when the flag requested an explicit API test.
let pendingApiHealthTest = false;
try {
    if (localStorage.getItem("aae_api_pending_test") === "1") {
        localStorage.removeItem("aae_api_pending_test");
        pendingApiHealthTest = true;
    }
} catch { /* storage unavailable */ }

checkApiStatus({ notify: pendingApiHealthTest });
setInterval(() => checkApiStatus(), 30000);

