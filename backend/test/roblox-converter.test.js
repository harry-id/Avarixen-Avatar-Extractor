"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const { once } = require("node:events");
const express = require("express");
const JSZip = require("jszip");

const {
    parseRobloxFile,
    parseRobloxBinary,
    parseRobloxXml,
    buildInspectResponse,
    exportParsed,
    lz4DecompressBlock,
    ConverterError,
    safeDownloadStem
} = require("../roblox-converter-core");
const {
    createConverterService,
    createConverterRouter,
    runConverterInWorker,
    buildConverterWorkerEnv,
    CONVERTER_WORKER_ENV_ALLOWLIST
} = require("../roblox-converter");
const { createStorage } = require("../storage");
const { resolveStorageConfig } = require("../config");

const FIXTURES = path.join(__dirname, "fixtures");
const ALLOWED_ORIGIN = "https://rblx.harrykat.xyz";

function fixture(name) {
    return fs.readFileSync(path.join(FIXTURES, name));
}

function makeConverterConfig(overrides = {}) {
    return {
        uploadMaxBytes: 20971520,
        maxDecompressedBytes: 67108864,
        maxInstances: 50000,
        maxOutputTriangles: 250000,
        workerTimeoutMs: 30000,
        jobTtlMs: 900000,
        maxTreeNodes: 400,
        maxTreeDepth: 6,
        rateLimitMax: 30,
        rateLimitWindowMs: 900000,
        ...overrides
    };
}

async function startConverterServer(options = {}) {
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "aae-conv-"));
    const storageConfig = resolveStorageConfig({ STORAGE_DIR: tempRoot });
    const storage = createStorage(storageConfig);
    await storage.ensureDirs();
    const converterConfig = makeConverterConfig(options.converterConfig);
    const service = createConverterService({
        converterConfig,
        storage,
        storageConfig,
        now: options.now,
        log: () => {}
    });
    const app = express();
    app.use(express.json({ limit: "16kb" }));
    app.use((req, res, next) => {
        res.setHeader("Cache-Control", "no-store");
        next();
    });
    app.use("/api/converter", createConverterRouter({
        service,
        repository: options.repository || null,
        config: options.authConfig || { available: false },
        corsOrigins: [ALLOWED_ORIGIN],
        production: true,
        getClientIp: () => options.clientIp || "203.0.113.10",
        clientIdentityMode: "none",
        now: options.now
    }));
    app.get("/api/health", (req, res) => res.json({ status: "online" }));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    return {
        base: `http://127.0.0.1:${port}`,
        storage,
        storageConfig,
        service,
        converterConfig,
        tempRoot,
        close: async () => {
            service.stopMaintenance();
            await new Promise((resolve) => server.close(resolve));
            await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
        }
    };
}

async function uploadInspect(base, filename, data, options = {}) {
    const form = new FormData();
    const blob = new Blob([data], { type: options.type || "application/octet-stream" });
    form.append(options.field || "file", blob, filename);
    const headers = {};
    if (options.origin !== undefined) headers.origin = options.origin;
    return fetch(`${base}/api/converter/inspect`, {
        method: "POST",
        headers,
        body: form
    });
}

async function postExport(base, body, options = {}) {
    const headers = { "content-type": "application/json" };
    if (options.origin !== undefined) headers.origin = options.origin;
    return fetch(`${base}/api/converter/export`, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
    });
}

function parseObj(text) {
    const vertices = [];
    const faces = [];
    const objects = [];
    const usemtl = [];
    let mtllib = null;
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        if (trimmed.startsWith("v ")) {
            const parts = trimmed.split(/\s+/).slice(1).map(Number);
            assert.equal(parts.length, 3, `invalid vertex line: ${trimmed}`);
            assert.ok(parts.every(Number.isFinite), `non-finite vertex: ${trimmed}`);
            vertices.push(parts);
        } else if (trimmed.startsWith("f ")) {
            const parts = trimmed.split(/\s+/).slice(1).map(Number);
            assert.equal(parts.length, 3, `expected triangles only: ${trimmed}`);
            for (const index of parts) {
                assert.ok(Number.isInteger(index) && index >= 1 && index <= vertices.length, `bad face index ${index}`);
            }
            faces.push(parts);
        } else if (trimmed.startsWith("o ")) {
            objects.push(trimmed.slice(2));
        } else if (trimmed.startsWith("usemtl ")) {
            usemtl.push(trimmed.slice(7));
        } else if (trimmed.startsWith("mtllib ")) {
            mtllib = trimmed.slice(7);
        }
    }
    return { vertices, faces, objects, usemtl, mtllib };
}

function parseMtl(text) {
    const materials = new Map();
    let current = null;
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        if (trimmed.startsWith("newmtl ")) {
            current = { name: trimmed.slice(7), kd: null, d: null };
            materials.set(current.name, current);
        } else if (trimmed.startsWith("Kd ") && current) {
            current.kd = trimmed.split(/\s+/).slice(1).map(Number);
        } else if (trimmed.startsWith("d ") && current) {
            current.d = Number(trimmed.split(/\s+/)[1]);
        }
    }
    return materials;
}

test("converter validates magic/content, extension, multipart and rejects XXE", async (t) => {
    const srv = await startConverterServer();
    t.after(() => srv.close());

    const valid = await uploadInspect(srv.base, "stage1.rbxlx", fixture("stage1.rbxlx"), { origin: ALLOWED_ORIGIN });
    assert.equal(valid.status, 200);
    const validBody = await valid.json();
    assert.equal(validBody.success, true);
    assert.equal(validBody.fileFormat, "rbxlx");

    const wrongMagic = await uploadInspect(srv.base, "fake.rbxlx", Buffer.from("not a roblox file"));
    assert.equal(wrongMagic.status, 400);
    assert.equal((await wrongMagic.json()).code, "converter_invalid_magic");

    const extMismatch = await uploadInspect(srv.base, "stage1.rbxl", fixture("stage1.rbxlx"));
    assert.equal(extMismatch.status, 400);
    assert.equal((await extMismatch.json()).code, "converter_extension_mismatch");

    const binaryAsXml = await uploadInspect(srv.base, "stage1.rbxlx", fixture("stage1.rbxm"));
    assert.equal(binaryAsXml.status, 400);
    assert.equal((await binaryAsXml.json()).code, "converter_extension_mismatch");

    const badExt = await uploadInspect(srv.base, "stage1.txt", fixture("stage1.rbxlx"));
    assert.equal(badExt.status, 400);
    assert.equal((await badExt.json()).code, "converter_invalid_type");

    const xxe = await uploadInspect(srv.base, "hostile-xxe.rbxlx", fixture("hostile-xxe.rbxlx"));
    assert.equal(xxe.status, 400);
    assert.equal((await xxe.json()).code, "converter_xxe_rejected");

    const nonMultipart = await fetch(`${srv.base}/api/converter/inspect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
    });
    assert.equal(nonMultipart.status, 415);
    assert.equal((await nonMultipart.json()).code, "converter_invalid_content_type");

    const missing = await fetch(`${srv.base}/api/converter/inspect`, {
        method: "POST",
        headers: { origin: ALLOWED_ORIGIN },
        body: new FormData()
    });
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).code, "converter_file_missing");

    const badOrigin = await uploadInspect(srv.base, "stage1.rbxlx", fixture("stage1.rbxlx"), {
        origin: "https://evil.example"
    });
    assert.equal(badOrigin.status, 403);
    assert.equal((await badOrigin.json()).code, "auth_csrf_failed");
});

test("converter inspect returns capped tree, class counts, skipped summary, stages session, and DELETE discards it", async (t) => {
    const srv = await startConverterServer();
    t.after(() => srv.close());

    const res = await uploadInspect(srv.base, "stage1.rbxlx", fixture("stage1.rbxlx"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.match(body.jobId, /^[A-Za-z0-9_-]{16,64}$/);
    assert.equal(body.fileName, "stage1.rbxlx");
    assert.equal(body.fileFormat, "rbxlx");
    assert.equal(body.totalInstances, 19);
    assert.equal(body.classCounts.Workspace, 1);
    assert.equal(body.classCounts.Part, 7);
    assert.equal(body.classCounts.WedgePart, 1);
    assert.equal(body.classCounts.CornerWedgePart, 1);
    assert.equal(body.classCounts.TrussPart, 1);
    assert.equal(body.classCounts.MeshPart, 1);
    assert.equal(body.classCounts.Script, 1);
    assert.ok(Date.parse(body.expiresAt) > Date.now());

    const workspace = body.tree.find((node) => node.className === "Workspace");
    assert.ok(workspace);
    assert.equal(workspace.childCount, 5);
    assert.equal(workspace.totalInstances, 18);
    assert.ok(workspace.sampleChildren.includes("Car"));
    assert.ok(workspace.sampleChildren.includes("Terrain"));
    assert.ok(workspace.children.some((node) => node.className === "Model" && node.name === "Car"));
    const car = workspace.children.find((node) => node.name === "Car");
    assert.equal(car.childCount, 12);
    assert.ok(car.children.some((node) => node.name === "Nested"));

    assert.equal(body.skippedSummary.total, 6);
    assert.equal(body.skippedSummary.byClass.MeshPart, 1);
    assert.equal(body.skippedSummary.byClass.Script, 1);
    assert.equal(body.skippedSummary.byClass.Terrain, 1);
    assert.equal(body.skippedSummary.byClass.UnionOperation, 1);
    assert.equal(body.skippedSummary.byClass.Sound, 1);
    assert.equal(body.skippedSummary.byReason.meshpart_not_supported, 1);
    assert.equal(body.skippedSummary.byReason.script_skipped, 1);
    assert.equal(body.skippedSummary.byReason.csg_not_supported, 1);

    const jobDir = srv.storage.converterJobDir(body.jobId);
    assert.equal(fs.existsSync(path.join(jobDir, "session.json")), true);
    const session = JSON.parse(fs.readFileSync(path.join(jobDir, "session.json"), "utf8"));
    assert.equal(session.instances.length, 19);
    assert.equal(session.expiresAt, Date.parse(body.expiresAt));

    const del = await fetch(`${srv.base}/api/converter/${body.jobId}`, {
        method: "DELETE",
        headers: { origin: ALLOWED_ORIGIN }
    });
    assert.equal(del.status, 200);
    assert.equal((await del.json()).discarded, true);
    assert.equal(fs.existsSync(jobDir), false);

    const afterDelete = await postExport(srv.base, { jobId: body.jobId });
    assert.equal(afterDelete.status, 404);
    assert.equal((await afterDelete.json()).code, "converter_job_not_found");

    const badDelete = await fetch(`${srv.base}/api/converter/short`, { method: "DELETE" });
    assert.equal(badDelete.status, 400);
    assert.equal((await badDelete.json()).code, "converter_invalid_job_id");
});

test("converter tree caps depth and node count", () => {
    const parsed = parseRobloxFile(fixture("stage1.rbxlx"), { fileName: "stage1.rbxlx" });
    const inspect = buildInspectResponse(parsed, { limits: { maxTreeNodes: 2, maxTreeDepth: 1 } });
    let count = 0;
    const walk = (nodes) => {
        for (const node of nodes) {
            count += 1;
            walk(node.children || []);
        }
    };
    walk(inspect.tree);
    assert.ok(count <= 2, `expected capped tree, got ${count} nodes`);
    assert.equal(inspect.treeTruncated, true);
});

test("converter export produces valid OBJ/MTL/report ZIP and respects filters/options", async (t) => {
    const srv = await startConverterServer();
    t.after(() => srv.close());

    const inspectRes = await uploadInspect(srv.base, "stage1.rbxlx", fixture("stage1.rbxlx"));
    const inspect = await inspectRes.json();
    const jobId = inspect.jobId;

    // Default ZIP export.
    const zipRes = await postExport(srv.base, {
        jobId,
        filters: {},
        options: {}
    });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers.get("content-type"), "application/zip");
    assert.equal(zipRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(zipRes.headers.get("cache-control"), "no-store");
    assert.match(zipRes.headers.get("content-disposition"), /attachment; filename="stage1_converted\.zip"/);
    const zipBuffer = Buffer.from(await zipRes.arrayBuffer());
    const zip = await JSZip.loadAsync(zipBuffer);
    assert.ok(zip.file("model.obj"));
    assert.ok(zip.file("model.mtl"));
    assert.ok(zip.file("report.json"));
    const objText = await zip.file("model.obj").async("string");
    const mtlText = await zip.file("model.mtl").async("string");
    const report = JSON.parse(await zip.file("report.json").async("string"));

    const obj = parseObj(objText);
    assert.equal(obj.mtllib, "model.mtl");
    assert.ok(obj.vertices.length > 0);
    assert.ok(obj.faces.length > 0);
    assert.ok(obj.objects.length >= 1);
    const mtl = parseMtl(mtlText);
    for (const name of obj.usemtl) {
        assert.ok(mtl.has(name), `missing material ${name}`);
    }
    for (const mat of mtl.values()) {
        assert.equal(mat.kd.length, 3);
        assert.ok(mat.kd.every((v) => v >= 0 && v <= 1));
        assert.ok(mat.d >= 0 && mat.d <= 1);
    }
    assert.equal(report.summary.includedParts, 9);
    assert.equal(report.summary.triangles, 574);
    assert.equal(report.summary.skippedTotal, 7);
    assert.equal(report.summary.skippedByClass.MeshPart, 1);
    assert.equal(report.summary.skippedByClass.Part, 1);
    assert.equal(report.summary.skippedByReason.transparent, 1);
    assert.equal(report.summary.skippedByReason.meshpart_not_supported, 1);
    assert.equal(report.summary.skippedByReason.script_skipped, 1);
    assert.equal(report.summary.skippedByReason.terrain_not_supported, 1);
    assert.equal(report.summary.skippedByReason.csg_not_supported, 1);
    assert.equal(report.summary.skippedByReason.sound_skipped, 1);
    assert.ok(report.parts.some((p) => p.name === "Block" && p.materialToken === "default"));
    // Red material present with Kd 1 0 0 and alpha 1.
    const redMat = [...mtl.values()].find((m) => m.kd[0] === 1 && m.kd[1] === 0 && m.kd[2] === 0);
    assert.ok(redMat);
    assert.equal(redMat.d, 1);

    // OBJ-only export (no MTL).
    const objRes = await postExport(srv.base, {
        jobId,
        filters: { includeNamePattern: "Block" },
        options: { outputFormat: "obj", includeMtl: false, grouping: "merged", scale: 0.28, centerOrigin: true }
    });
    assert.equal(objRes.status, 200);
    assert.match(objRes.headers.get("content-type"), /^text\/plain/);
    assert.match(objRes.headers.get("content-disposition"), /stage1_converted\.obj/);
    const objOnly = await objRes.text();
    assert.equal(objOnly.includes("mtllib"), false);
    assert.equal(objOnly.includes("usemtl"), false);
    const parsedOnly = parseObj(objOnly);
    assert.equal(parsedOnly.vertices.length, 8);
    assert.equal(parsedOnly.faces.length, 12);
    const centered = exportParsed(
        parseRobloxFile(fixture("stage1.rbxlx"), { fileName: "stage1.rbxlx" }),
        { includeNamePattern: "Block" },
        { outputFormat: "obj", includeMtl: false, grouping: "merged", scale: 0.28, centerOrigin: true }
    );
    assert.deepEqual(centered.summary.bounds.center, [0, 0, 0]);
    assert.ok(Math.abs(centered.summary.bounds.size[0] - 6 * 0.28) < 1e-6);

    // Container selection: only nested model.
    const nestedRes = await postExport(srv.base, {
        jobId,
        filters: { includePaths: ["Workspace.Car.Nested"] },
        options: { dryRun: true }
    });
    const nestedBody = await nestedRes.json();
    assert.equal(nestedBody.success, true);
    assert.equal(nestedBody.summary.includedParts, 1);
    assert.equal(nestedBody.report.parts[0].name, "NestedPart");

    // selectedIds via tree id (Car model id).
    const carNode = inspect.tree[0].children.find((node) => node.name === "Car");
    const carRes = await postExport(srv.base, {
        jobId,
        filters: { selectedIds: [carNode.id], excludeNamePattern: "Hitbox" },
        options: { dryRun: true }
    });
    const carBody = await carRes.json();
    assert.equal(carBody.summary.includedParts, 8);
    assert.equal(carBody.summary.skippedByReason.name_excluded, 1);

    // Class filters.
    const wedgeRes = await postExport(srv.base, {
        jobId,
        filters: { classes: ["WedgePart"] },
        options: { dryRun: true }
    });
    const wedgeBody = await wedgeRes.json();
    assert.equal(wedgeBody.summary.includedParts, 1);
    assert.equal(wedgeBody.report.parts[0].className, "WedgePart");

    const noneRes = await postExport(srv.base, {
        jobId,
        filters: { classes: [] },
        options: { dryRun: true }
    });
    const noneBody = await noneRes.json();
    assert.equal(noneBody.summary.includedParts, 0);
    assert.ok(noneBody.summary.skippedByReason.class_filtered >= 10);

    // Transparency filters.
    const includeInvisible = await postExport(srv.base, {
        jobId,
        filters: { skipTransparent: false },
        options: { dryRun: true }
    });
    assert.equal((await includeInvisible.json()).summary.includedParts, 10);

    const threshold = await postExport(srv.base, {
        jobId,
        filters: { skipTransparent: false, minTransparency: 0.5 },
        options: { dryRun: true }
    });
    const thresholdBody = await threshold.json();
    assert.equal(thresholdBody.summary.includedParts, 9);
    assert.equal(thresholdBody.summary.skippedByReason.transparency_threshold, 1);

    // Keyword include/exclude.
    const kw = await postExport(srv.base, {
        jobId,
        filters: { includeNamePattern: "block, wedge" },
        options: { dryRun: true }
    });
    assert.equal((await kw.json()).summary.includedParts, 2);

    const exclude = await postExport(srv.base, {
        jobId,
        filters: { excludeNamePattern: "Baseplate, SpawnLocation, Hitbox, Barrier" },
        options: { dryRun: true }
    });
    const excludeBody = await exclude.json();
    assert.equal(excludeBody.summary.includedParts, 7);
    assert.equal(excludeBody.summary.skippedByReason.name_excluded, 2);

    // Bounds filter.
    const bounds = await postExport(srv.base, {
        jobId,
        filters: { bounds: { centerX: 0, centerY: 0, centerZ: 0, radius: 2 } },
        options: { dryRun: true }
    });
    const boundsBody = await bounds.json();
    assert.equal(boundsBody.summary.includedParts, 3);
    assert.deepEqual(
        boundsBody.report.parts.map((p) => p.name).sort(),
        ["Ball", "Baseplate", "Hitbox"]
    );

    // MeshPart placeholders.
    const placeholder = await postExport(srv.base, {
        jobId,
        filters: { classes: ["MeshPart"], meshPartPlaceholders: true },
        options: { dryRun: true }
    });
    const placeholderBody = await placeholder.json();
    assert.equal(placeholderBody.summary.includedParts, 1);
    assert.equal(placeholderBody.report.parts[0].placeholder, true);
    assert.equal(placeholderBody.summary.triangles, 12);

    // Grouping modes.
    const byMaterial = await postExport(srv.base, {
        jobId,
        filters: {},
        options: { grouping: "by-material", dryRun: true }
    });
    assert.equal((await byMaterial.json()).summary.materials, 4);
    const merged = await postExport(srv.base, {
        jobId,
        filters: {},
        options: { grouping: "merged", dryRun: true }
    });
    assert.equal((await merged.json()).summary.groups, 1);

    // Invalid filters/options.
    const badFilters = await postExport(srv.base, {
        jobId,
        filters: { bounds: { centerX: 0, centerY: 0, centerZ: 0, radius: -1 } },
        options: {}
    });
    assert.equal(badFilters.status, 400);
    assert.equal((await badFilters.json()).code, "converter_invalid_filters");
    const badOptions = await postExport(srv.base, {
        jobId,
        filters: {},
        options: { grouping: "nope" }
    });
    assert.equal(badOptions.status, 400);
    assert.equal((await badOptions.json()).code, "converter_invalid_options");
});

test("converter applies exact CFrame rotation and Size to vertices (XML and binary match)", async () => {
    const xml = parseRobloxFile(fixture("stage1.rbxlx"), { fileName: "stage1.rbxlx" });
    const xmlExport = exportParsed(xml, { includeNamePattern: "Block" }, { outputFormat: "obj", includeMtl: false, grouping: "merged" });
    const obj = parseObj(xmlExport.obj);
    assert.equal(obj.vertices.length, 8);
    assert.equal(obj.faces.length, 12);
    // Rotation 90deg around Y maps local (x,y,z) -> (z, y, -x); pos (10,5,-2).
    const expected = [];
    for (const wx of [7, 13]) {
        for (const wy of [4, 6]) {
            for (const wz of [-4, 0]) {
                expected.push([wx, wy, wz]);
            }
        }
    }
    const normalize = (list) => list
        .map((v) => v.map((n) => Math.round(n * 1e5) / 1e5).join(","))
        .sort();
    assert.deepEqual(normalize(obj.vertices), normalize(expected));

    const binary = parseRobloxFile(fixture("stage1.rbxm"), { fileName: "stage1.rbxm" });
    const binExport = exportParsed(binary, { includeNamePattern: "BinaryBlock" }, { outputFormat: "obj", includeMtl: false, grouping: "merged" });
    const binObj = parseObj(binExport.obj);
    assert.deepEqual(normalize(binObj.vertices), normalize(expected));
    assert.equal(binExport.summary.includedParts, 1);
    assert.equal(binExport.summary.triangles, 12);
});

test("converter binary parser supports LZ4/Zstd chunks, SSTR/META and rejects bad chunks/caps", async (t) => {
    const parsed = parseRobloxFile(fixture("stage1.rbxm"), { fileName: "stage1.rbxm" });
    assert.equal(parsed.instances.length, 5);
    assert.equal(parsed.metadata.ExplicitAutoJoints, "true");
    assert.deepEqual(parsed.sharedStrings, ["shared-string"]);
    const inspect = buildInspectResponse(parsed);
    assert.equal(inspect.skippedSummary.byClass.MeshPart, 1);
    assert.equal(inspect.skippedSummary.byClass.Script, 1);

    // LZ4 block with literal + overlapping match: "A" + 7 copies of "A".
    const lz4 = Buffer.from([0x13, 0x41, 0x01, 0x00]);
    assert.equal(lz4DecompressBlock(lz4, 8).toString("utf8"), "AAAAAAAA");
    assert.throws(
        () => lz4DecompressBlock(Buffer.from([0x13, 0x41, 0x05, 0x00]), 8),
        (err) => err instanceof ConverterError && err.code === "converter_corrupt_file"
    );

    const binary = fixture("stage1.rbxm");
    const magicBad = Buffer.from(binary);
    magicBad[0] = 0x00;
    assert.throws(
        () => parseRobloxBinary(magicBad),
        (err) => err instanceof ConverterError && err.code === "converter_invalid_magic"
    );

    // Unsupported chunk name.
    const unsupported = Buffer.concat([
        binary.subarray(0, 32),
        (() => {
            const header = Buffer.alloc(16);
            header.write("XXXX", 0, 4, "latin1");
            header.writeUInt32LE(0, 4);
            header.writeUInt32LE(0, 8);
            header.writeUInt32LE(0, 12);
            return header;
        })()
    ]);
    assert.throws(
        () => parseRobloxBinary(unsupported),
        (err) => err instanceof ConverterError && err.code === "converter_unsupported_chunk"
    );

    // Encrypted chunk marker.
    const encrypted = Buffer.concat([
        binary.subarray(0, 32),
        (() => {
            const header = Buffer.alloc(16);
            header.write("ENCR", 0, 4, "latin1");
            header.writeUInt32LE(0, 4);
            header.writeUInt32LE(0, 8);
            header.writeUInt32LE(0, 12);
            return header;
        })()
    ]);
    assert.throws(
        () => parseRobloxBinary(encrypted),
        (err) => err instanceof ConverterError && err.code === "converter_encrypted_chunk"
    );

    // Decompression budget cap (fixture has compressed chunks).
    assert.throws(
        () => parseRobloxBinary(binary, { limits: { maxDecompressedBytes: 10 } }),
        (err) => err instanceof ConverterError && err.code === "converter_decompression_bomb"
    );

    // Truncated / missing END.
    assert.throws(
        () => parseRobloxBinary(binary.subarray(0, binary.length - 20)),
        (err) => err instanceof ConverterError && err.code === "converter_corrupt_file"
    );

    // Instance cap.
    assert.throws(
        () => parseRobloxBinary(binary, { limits: { maxInstances: 2 } }),
        (err) => err instanceof ConverterError && err.code === "converter_too_many_instances"
    );

    // HTTP oversize upload cap.
    const srv = await startConverterServer({ converterConfig: { uploadMaxBytes: 64 } });
    t.after(() => srv.close());
    const tooLarge = await uploadInspect(srv.base, "stage1.rbxlx", fixture("stage1.rbxlx"));
    assert.equal(tooLarge.status, 413);
    assert.equal((await tooLarge.json()).code, "converter_too_large");
});

test("converter job TTL, pruning, expired export, and cleanup", async (t) => {
    const srv = await startConverterServer();
    t.after(() => srv.close());
    const inspect = await (await uploadInspect(srv.base, "stage1.rbxlx", fixture("stage1.rbxlx"))).json();
    const jobDir = srv.storage.converterJobDir(inspect.jobId);
    const sessionPath = path.join(jobDir, "session.json");
    const session = JSON.parse(fs.readFileSync(sessionPath, "utf8"));

    // Force expiry in session and verify export returns 410 and removes job.
    session.expiresAt = Date.now() - 1000;
    fs.writeFileSync(sessionPath, JSON.stringify(session));
    const expired = await postExport(srv.base, { jobId: inspect.jobId });
    assert.equal(expired.status, 410);
    assert.equal((await expired.json()).code, "converter_job_expired");
    assert.equal(fs.existsSync(jobDir), false);

    // Prune sweep removes an expired staged job.
    const second = await (await uploadInspect(srv.base, "stage1.rbxlx", fixture("stage1.rbxlx"))).json();
    const secondDir = srv.storage.converterJobDir(second.jobId);
    const secondSessionPath = path.join(secondDir, "session.json");
    const secondSession = JSON.parse(fs.readFileSync(secondSessionPath, "utf8"));
    secondSession.expiresAt = Date.now() - 5000;
    fs.writeFileSync(secondSessionPath, JSON.stringify(secondSession));
    const removed = await srv.service.pruneExpiredJobs();
    assert.ok(removed >= 1);
    assert.equal(fs.existsSync(secondDir), false);
});

test("converter worker env isolation, timeout, and dedicated rate limiter", async (t) => {
    for (const key of ["DB_PASSWORD", "SESSION_COOKIE_NAME", "ROBLOX_API_KEY", "WEBAUTHN_ORIGIN", "DISCORD_CLIENT_SECRET", "STORAGE_DIR"]) {
        assert.equal(CONVERTER_WORKER_ENV_ALLOWLIST.includes(key), false);
    }
    process.env.CONVERTER_TEST_SECRET = "top-secret";
    const env = buildConverterWorkerEnv(process.env);
    assert.deepEqual(env, {});
    delete process.env.CONVERTER_TEST_SECRET;

    // Worker timeout is reported as converter_timeout.
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "aae-conv-timeout-"));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    await assert.rejects(
        () => runConverterInWorker({
            action: "inspect",
            inputPath: path.join(FIXTURES, "stage1.rbxlx"),
            jobDir: dir,
            fileName: "stage1.rbxlx",
            extension: ".rbxlx",
            limits: makeConverterConfig(),
            expiresAt: Date.now() + 60000
        }, { timeoutMs: 1 }),
        (err) => err instanceof ConverterError && err.code === "converter_timeout" && err.status === 504
    );

    // Dedicated limiter: 2 requests allowed, third 429; health route unaffected.
    const srv = await startConverterServer({ converterConfig: { rateLimitMax: 2, rateLimitWindowMs: 60000 } });
    t.after(() => srv.close());
    const first = await uploadInspect(srv.base, "stage1.rbxlx", fixture("stage1.rbxlx"));
    assert.equal(first.status, 200);
    const body1 = await first.json();
    const second = await postExport(srv.base, { jobId: body1.jobId, options: { dryRun: true } });
    assert.equal(second.status, 200);
    const third = await uploadInspect(srv.base, "stage1.rbxlx", fixture("stage1.rbxlx"));
    assert.equal(third.status, 429);
    assert.equal((await third.json()).code, "converter_rate_limited");
    const health = await fetch(`${srv.base}/api/health`);
    assert.equal(health.status, 200);
});

test("converter helpers sanitize download stems and XML/place file parsing", () => {
    assert.equal(safeDownloadStem("My Place.rbxl"), "My Place");
    assert.equal(safeDownloadStem("../../evil.rbxlx"), "evil");
    assert.equal(safeDownloadStem(""), "model");
    const xmlModel = parseRobloxXml(fixture("stage1.rbxmx"), { fileFormat: "rbxmx" });
    assert.equal(xmlModel.instances.length, 3);
    assert.equal(xmlModel.instances.find((i) => i.className === "Part").name, "ModelBlock");
    const invalidXml = Buffer.from("<roblox><Item class=\"Workspace\"></roblox>");
    assert.throws(
        () => parseRobloxFile(invalidXml, { fileName: "bad.rbxlx" }),
        (err) => err instanceof ConverterError && err.code === "converter_corrupt_file"
    );
});
