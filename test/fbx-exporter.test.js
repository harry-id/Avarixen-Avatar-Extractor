"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PNG } = require("pngjs");

const {
    buildFbx,
    buildPartGeometry,
    ensureModules,
    parsePngDimensions,
    __resetModulesForTests
} = require("../fbx-exporter");

async function loadFbx(buffer) {
    const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
    const loader = new FBXLoader();
    return loader.parse(
        buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
        ""
    );
}

const OBJ = `mtllib avatar.mtl
v 0 0 0
v 1 0 0
v 0 1 0
vt 0 0
vt 1 0
vt 0 1
vn 0 0 1
usemtl cloth
f 1/1/1 2/2/1 3/3/1
`;

const MTL = `newmtl cloth
Kd 1 1 1
`;

test("buildFbx produces a binary FBX buffer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), OBJ);
        fs.writeFileSync(path.join(dir, "avatar.mtl"), MTL);

        const fbx = await buildFbx({
            objText: OBJ,
            mtlText: MTL,
            assetDir: dir
        });

        assert.ok(Buffer.isBuffer(fbx));
        assert.ok(fbx.length > 0);
        assert.equal(fbx.subarray(0, 20).toString("ascii").startsWith("Kaydara FBX Binary"), true);

        // Deep artifact validation: the binary must decode into a scene that
        // contains mesh geometry with non-empty vertex data and a material.
        const group = await loadFbx(fbx);
        const meshes = [];
        group.traverse((object) => {
            if (object.isMesh) {
                meshes.push(object);
            }
        });
        assert.ok(meshes.length > 0, "FBX export should contain at least one mesh");
        const mesh = meshes[0];
        assert.ok(mesh.geometry.attributes.position);
        assert.ok(mesh.geometry.attributes.position.count > 0, "FBX geometry must have non-empty vertex data");
        assert.ok(mesh.material);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("buildFbx splits body parts in compatibility mode", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));

    const obj = [
        "g Head",
        "v 0 12 0",
        "v 1 12 0",
        "v 0 13 0",
        "f 1 2 3",
        "g Torso",
        "v 0 8 0",
        "v 1 8 0",
        "v 0 9 0",
        "f 4 5 6",
        ""
    ].join("\n");

    try {
        const fbx = await buildFbx({
            objText: obj,
            mtlText: "",
            assetDir: dir,
            splitParts: true,
            groupName: "Tester"
        });

        assert.ok(Buffer.isBuffer(fbx));
        assert.equal(fbx.subarray(0, 20).toString("ascii").startsWith("Kaydara FBX Binary"), true);
        assert.equal(fbx.includes(Buffer.from("Tester")), true);
        assert.equal(fbx.includes(Buffer.from("Head")), true);
        assert.equal(fbx.includes(Buffer.from("Torso")), true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("buildFbx rejects an OBJ without faces", async () => {
    await assert.rejects(
        () => buildFbx({
            objText: "v 0 0 0\n",
            mtlText: "",
            assetDir: os.tmpdir()
        }),
        /no faces/
    );
});

test("buildFbx references external textures when embedding is disabled", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));
    const png = new PNG({ width: 1, height: 1 });
    png.data.fill(255);

    const obj = [
        "mtllib avatar.mtl",
        "g Head",
        "v 0 0 0",
        "v 1 0 0",
        "v 0 1 0",
        "vt 0 0",
        "vt 1 0",
        "vt 0 1",
        "usemtl cloth",
        "f 1/1 2/2 3/3",
        ""
    ].join("\n");
    const mtl = "newmtl cloth\nmap_Kd texture1.png\n";

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);
        fs.writeFileSync(path.join(dir, "avatar.mtl"), mtl);
        fs.writeFileSync(path.join(dir, "texture1.png"), PNG.sync.write(png));

        const fbx = await buildFbx({
            objText: obj,
            mtlText: mtl,
            assetDir: dir,
            splitParts: true,
            groupName: "Tester",
            embedTextures: false
        });

        assert.equal(fbx.includes(Buffer.from("texture1.png")), true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("buildFbx subdivides geometry when a level is requested", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));
    const obj = [
        "g Torso",
        "v 0 0 0",
        "v 1 0 0",
        "v 0 1 0",
        "vt 0 0",
        "vt 1 0",
        "vt 0 1",
        "vn 0 0 1",
        "usemtl cloth",
        "f 1/1/1 2/2/1 3/3/1",
        ""
    ].join("\n");
    const mtl = "newmtl cloth\nKd 1 1 1\n";

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);
        fs.writeFileSync(path.join(dir, "avatar.mtl"), mtl);

        const base = await buildFbx({ objText: obj, mtlText: mtl, assetDir: dir });
        const refined = await buildFbx({
            objText: obj,
            mtlText: mtl,
            assetDir: dir,
            splitParts: true,
            groupName: "Tester",
            subdivision: 1
        });

        assert.ok(Buffer.isBuffer(refined));
        assert.equal(refined.subarray(0, 20).toString("ascii").startsWith("Kaydara FBX Binary"), true);

        const vertexCount = async (buffer) => {
            const group = await loadFbx(buffer);
            let count = 0;
            group.traverse((object) => {
                if (object.isMesh) {
                    count += object.geometry.attributes.position.count;
                }
            });
            return count;
        };

        assert.ok(await vertexCount(refined) > await vertexCount(base));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const R6_OBJ = [
    "g Head", "v 0 10 0", "v 1 10 0", "v 0 11 0", "f 1 2 3",
    "g Torso", "v -1 5 0", "v 1 5 0", "v 0 7 0", "f 4 5 6",
    "g LeftArm", "v -2 6 0", "v -1 6 0", "v -1.5 8 0", "f 7 8 9",
    "g RightArm", "v 1 6 0", "v 2 6 0", "v 1.5 8 0", "f 10 11 12",
    "g LeftLeg", "v -1 1 0", "v 0 1 0", "v -0.5 4 0", "f 13 14 15",
    "g RightLeg", "v 0 1 0", "v 1 1 0", "v 0.5 4 0", "f 16 17 18",
    ""
].join("\n");

test("buildFbx writes an armature when rig is requested", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));

    try {
        const fbx = await buildFbx({
            objText: R6_OBJ,
            mtlText: "",
            assetDir: dir,
            splitParts: true,
            groupName: "Tester",
            rig: true,
            moreJoints: true
        });

        assert.ok(fbx.length > 0);
        assert.equal(fbx.includes(Buffer.from("LimbNode")), true);
        assert.equal(fbx.includes(Buffer.from("Cluster")), true);
        assert.equal(fbx.includes(Buffer.from("Deformer")), true);
        assert.equal(fbx.includes(Buffer.from("Left Hand")), true);
        // R6 root bone keeps its part name (no synthetic Waist in R6).
        assert.equal(fbx.includes(Buffer.from("HumanoidRootPart")), true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("buildFbx stays static without a rig", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));

    try {
        const fbx = await buildFbx({
            objText: R6_OBJ,
            mtlText: "",
            assetDir: dir,
            splitParts: true,
            groupName: "Tester"
        });

        assert.equal(fbx.includes(Buffer.from("LimbNode")), false);
        assert.equal(fbx.includes(Buffer.from("Cluster")), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("buildFbx preserves vertex colors and material opacity", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));
    const obj = [
        "g Torso",
        "v 0 0 0 1 0 0",
        "v 1 0 0 0 1 0",
        "v 0 1 0 0 0 1",
        "usemtl cloth",
        "f 1 2 3",
        ""
    ].join("\n");
    const mtl = "newmtl cloth\nKd 1 1 1\nd 0.4\n";

    try {
        const fbx = await buildFbx({
            objText: obj,
            mtlText: mtl,
            assetDir: dir,
            splitParts: true,
            groupName: "Tester"
        });
        const group = await loadFbx(fbx);
        let mesh = null;
        group.traverse((object) => {
            if (object.isMesh && object.name === "Torso") {
                mesh = object;
            }
        });

        assert.ok(mesh);
        assert.ok(mesh.geometry.attributes.color);
        assert.equal(mesh.geometry.attributes.color.count, 3);
        assert.equal(mesh.material.opacity, 0.4);
        assert.equal(mesh.material.transparent, true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("buildFbx supports ungrouped OBJ with negative indices", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));
    const obj = [
        "v 0 0 0",
        "v 1 0 0",
        "v 0 1 0",
        "f -3 -2 -1",
        ""
    ].join("\n");

    try {
        const fbx = await buildFbx({
            objText: obj,
            mtlText: "",
            assetDir: dir,
            splitParts: true,
            groupName: "Tester"
        });
        const group = await loadFbx(fbx);
        let mesh = null;
        group.traverse((object) => {
            if (object.isMesh) {
                mesh = object;
            }
        });

        assert.ok(mesh);
        assert.equal(mesh.geometry.attributes.position.count, 3);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("buildFbx embeds one copy of a texture shared by multiple materials", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));
    const png = new PNG({ width: 2, height: 2 });
    png.data.fill(200);

    const obj = [
        "mtllib avatar.mtl",
        "v 0 0 0",
        "v 1 0 0",
        "v 0 1 0",
        "vt 0 0",
        "vt 1 0",
        "vt 0 1",
        "usemtl clothA",
        "g Head",
        "f 1/1 2/2 3/3",
        "usemtl clothB",
        "g Torso",
        "f 1/1 2/2 3/3",
        ""
    ].join("\n");
    const mtl = [
        "newmtl clothA",
        "Kd 1 1 1",
        "map_Kd texture1.png",
        "",
        "newmtl clothB",
        "Kd 0.5 0.5 0.5",
        "map_Kd texture1.png",
        ""
    ].join("\n");

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);
        fs.writeFileSync(path.join(dir, "avatar.mtl"), mtl);
        fs.writeFileSync(path.join(dir, "texture1.png"), PNG.sync.write(png));

        const fbx = await buildFbx({
            objText: obj,
            mtlText: mtl,
            assetDir: dir,
            splitParts: true,
            groupName: "Tester"
        });

        // The FBX texture encoder emits PNG for RGBA DataTextures. Count the
        // PNG signature: a shared texture must be embedded exactly once.
        const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        let embedded = 0;
        let index = 0;
        while ((index = fbx.indexOf(pngSignature, index)) !== -1) {
            embedded += 1;
            index += pngSignature.length;
        }

        assert.equal(embedded, 1, "shared texture must be embedded once");
        // The texture is still referenced by the material(s).
        assert.equal(fbx.includes(Buffer.from("texture1.png")), true);
        assert.ok(fbx.length > 0, "FBX must still contain geometry");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ---- Layered-clothing metadata gate (FBX parity) ----

function boxLines(name, box, startIndex) {
    const [xmin, xmax, ymin, ymax, zmin, zmax] = box;
    const corners = [
        [xmin, ymin, zmin], [xmax, ymin, zmin], [xmax, ymax, zmin], [xmin, ymax, zmin],
        [xmin, ymin, zmax], [xmax, ymin, zmax], [xmax, ymax, zmax], [xmin, ymax, zmax]
    ];
    const lines = [`g ${name}`];
    for (const c of corners) lines.push(`v ${c[0]} ${c[1]} ${c[2]}`);
    const faces = [
        [1, 2, 3], [1, 3, 4], [5, 6, 7], [5, 7, 8],
        [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6],
        [3, 4, 8], [3, 8, 7], [4, 1, 5], [4, 5, 8]
    ];
    for (const f of faces) {
        lines.push(`f ${startIndex + f[0] - 1} ${startIndex + f[1] - 1} ${startIndex + f[2] - 1}`);
    }
    return { text: lines.join("\n"), next: startIndex + 8 };
}

function r15ObjWithMultiRegionHandle() {
    const boxes = {
        Head: [-0.5, 0.5, 9, 11, -0.5, 0.5],
        UpperTorso: [-1, 1, 7, 9, -0.5, 0.5],
        LowerTorso: [-1, 1, 5, 7, -0.5, 0.5],
        LeftUpperArm: [-2, -1.2, 7, 9, -0.3, 0.3],
        RightUpperArm: [1.2, 2, 7, 9, -0.3, 0.3],
        LeftLowerArm: [-2, -1.5, 5, 7, -0.3, 0.3],
        RightLowerArm: [1.5, 2, 5, 7, -0.3, 0.3],
        LeftHand: [-2, -1.5, 4, 5, -0.3, 0.3],
        RightHand: [1.5, 2, 4, 5, -0.3, 0.3],
        LeftUpperLeg: [-0.8, -0.1, 2, 5, -0.3, 0.3],
        RightUpperLeg: [0.1, 0.8, 2, 5, -0.3, 0.3],
        LeftLowerLeg: [-0.8, -0.1, 0.5, 2, -0.3, 0.3],
        RightLowerLeg: [0.1, 0.8, 0.5, 2, -0.3, 0.3],
        LeftFoot: [-0.8, -0.1, 0, 0.5, -0.3, 0.3],
        RightFoot: [0.1, 0.8, 0, 0.5, -0.3, 0.3],
        Handle1: [-1.5, 1.5, 6, 8, -0.4, 0.4]
    };

    const parts = [];
    let index = 1;
    for (const [name, box] of Object.entries(boxes)) {
        const built = boxLines(name, box, index);
        parts.push(built.text);
        index = built.next;
    }
    return parts.join("\n");
}

function writeAvatarMeta(dir, assets, playerAvatarType = "R15") {
    fs.writeFileSync(
        path.join(dir, "avatar.json"),
        JSON.stringify({ userId: "1", playerAvatarType, assets })
    );
}

async function fbxMeshes(fbx) {
    const group = await loadFbx(fbx);
    const meshes = [];
    group.traverse((object) => {
        if (object.isMesh) meshes.push(object);
    });
    return meshes;
}

test("FBX keeps rigid-only R15 handles as Mesh (no skin attributes)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));
    const obj = r15ObjWithMultiRegionHandle();

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);
        fs.writeFileSync(path.join(dir, "avatar.mtl"), "newmtl cloth\nKd 1 1 1\n");
        writeAvatarMeta(dir, [{ assetType: { id: 8, name: "Hat" } }]);

        const fbx = await buildFbx({
            objText: obj,
            mtlText: "newmtl cloth\nKd 1 1 1\n",
            assetDir: dir,
            splitParts: true,
            groupName: "Tester",
            rig: true,
            bendAccessories: true
        });

        const meshes = await fbxMeshes(fbx);
        const handle = meshes.find((mesh) => /^handle/i.test(mesh.name));
        const body = meshes.find((mesh) => !/^handle/i.test(mesh.name));

        assert.ok(handle, "expected a handle mesh");
        assert.ok(body, "expected a body mesh");
        assert.ok(!handle.isSkinnedMesh, "rigid-only handle must be a Mesh");
        assert.ok(!handle.geometry.attributes.skinIndex);
        assert.equal(body.isSkinnedMesh, true, "body parts must remain skinned");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("FBX keeps layered R15 handles as SkinnedMesh with skin attributes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));
    const obj = r15ObjWithMultiRegionHandle();

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);
        fs.writeFileSync(path.join(dir, "avatar.mtl"), "newmtl cloth\nKd 1 1 1\n");
        writeAvatarMeta(dir, [{ assetType: { id: 68, name: "SweaterAccessory" } }]);

        const fbx = await buildFbx({
            objText: obj,
            mtlText: "newmtl cloth\nKd 1 1 1\n",
            assetDir: dir,
            splitParts: true,
            groupName: "Tester",
            rig: true,
            bendAccessories: true
        });

        const meshes = await fbxMeshes(fbx);
        const handle = meshes.find((mesh) => /^handle/i.test(mesh.name));

        assert.ok(handle);
        assert.equal(handle.isSkinnedMesh, true);
        assert.ok(handle.geometry.attributes.skinIndex);
        assert.ok(handle.geometry.attributes.skinWeight);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function pngHeaderOnly(width, height) {
    const buf = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write("IHDR", 12, "ascii");
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    buf[24] = 8; // bit depth
    buf[25] = 6; // RGBA
    return buf;
}

function countPngSignatures(buffer) {
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let embedded = 0;
    let index = 0;
    while ((index = buffer.indexOf(pngSignature, index)) !== -1) {
        embedded += 1;
        index += pngSignature.length;
    }
    return embedded;
}

test("FBX rejects a PNG header dimension bomb before decoding it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));

    try {
        const obj = [
            "mtllib avatar.mtl",
            "v 0 0 0",
            "v 1 0 0",
            "v 0 1 0",
            "vt 0 0",
            "vt 1 0",
            "vt 0 1",
            "usemtl cloth",
            "f 1/1 2/2 3/3",
            ""
        ].join("\n");
        const mtl = "newmtl cloth\nmap_Kd bomb.png\n";
        const bomb = pngHeaderOnly(100_000, 100_000);
        assert.deepEqual(parsePngDimensions(bomb), { width: 100_000, height: 100_000 });

        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);
        fs.writeFileSync(path.join(dir, "avatar.mtl"), mtl);
        fs.writeFileSync(path.join(dir, "bomb.png"), bomb);

        const fbx = await buildFbx({
            objText: obj,
            mtlText: mtl,
            assetDir: dir,
            splitParts: true,
            groupName: "Tester"
        });

        assert.ok(Buffer.isBuffer(fbx));
        assert.equal(countPngSignatures(fbx), 0, "dimension bomb must not be decoded/embedded");
        assert.equal(fbx.includes(Buffer.from("bomb.png")), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("FBX enforces a shared per-job decoded-pixel budget across textures", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));

    try {
        const obj = [
            "mtllib avatar.mtl",
            "v 0 0 0",
            "v 1 0 0",
            "v 0 1 0",
            "vt 0 0",
            "vt 1 0",
            "vt 0 1",
            "usemtl clothA",
            "g Head",
            "f 1/1 2/2 3/3",
            "usemtl clothB",
            "g Torso",
            "f 1/1 2/2 3/3",
            ""
        ].join("\n");
        const mtl = [
            "newmtl clothA",
            "Kd 1 1 1",
            "map_Kd texture1.png",
            "",
            "newmtl clothB",
            "Kd 0.5 0.5 0.5",
            "map_Kd texture2.png",
            ""
        ].join("\n");
        const pngA = new PNG({ width: 2, height: 2 });
        pngA.data.fill(100);
        const pngB = new PNG({ width: 2, height: 2 });
        pngB.data.fill(200);

        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);
        fs.writeFileSync(path.join(dir, "avatar.mtl"), mtl);
        fs.writeFileSync(path.join(dir, "texture1.png"), PNG.sync.write(pngA));
        fs.writeFileSync(path.join(dir, "texture2.png"), PNG.sync.write(pngB));

        const fbx = await buildFbx({
            objText: obj,
            mtlText: mtl,
            assetDir: dir,
            splitParts: true,
            groupName: "Tester",
            // Each 2x2 texture is 4 pixels; only the first fits the job budget.
            maxTexturePixels: 4,
            maxJobTexturePixels: 4
        });

        assert.equal(countPngSignatures(fbx), 1, "only one texture fits the shared pixel budget");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("buildFbx returns a zero-copy view over its exact ArrayBuffer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));

    try {
        const fbx = await buildFbx({
            objText: OBJ,
            mtlText: MTL,
            assetDir: dir
        });

        assert.equal(fbx.byteOffset, 0);
        assert.equal(fbx.buffer.byteLength, fbx.byteLength);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("ensureModules retries after a failed import instead of poisoning the worker", async () => {
    __resetModulesForTests();
    const fakeThree = { fake: "three" };
    const FakeExporter = class FakeExporter {};
    let attempts = 0;

    try {
        await assert.rejects(
            () => ensureModules(async () => {
                attempts += 1;
                throw new Error("simulated import failure");
            }),
            /simulated import failure/
        );

        const loaded = await ensureModules(async () => {
            attempts += 1;
            return { THREE: fakeThree, FBXExporter: FakeExporter };
        });
        assert.equal(attempts, 2, "failed import must not be cached");
        assert.equal(loaded.THREE, fakeThree);
        assert.equal(loaded.FBXExporter, FakeExporter);

        const cached = await ensureModules(async () => {
            attempts += 1;
            return { THREE: {}, FBXExporter: class Other {} };
        });
        assert.equal(attempts, 2, "successful import is cached");
        assert.equal(cached.THREE, fakeThree);
        assert.equal(cached.FBXExporter, FakeExporter);
    } finally {
        __resetModulesForTests();
    }
});

test("FBX missing metadata preserves the geometric fallback", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-"));
    const obj = r15ObjWithMultiRegionHandle();

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);
        fs.writeFileSync(path.join(dir, "avatar.mtl"), "newmtl cloth\nKd 1 1 1\n");

        const fbx = await buildFbx({
            objText: obj,
            mtlText: "newmtl cloth\nKd 1 1 1\n",
            assetDir: dir,
            splitParts: true,
            groupName: "Tester",
            rig: true,
            bendAccessories: true
        });

        const meshes = await fbxMeshes(fbx);
        const handle = meshes.find((mesh) => /^handle/i.test(mesh.name));

        assert.ok(handle);
        assert.equal(handle.isSkinnedMesh, true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ---- Geometry deduplication / typed-array allocation ----

function quadObj() {
    return {
        positions: [
            [0, 0, 0],
            [1, 0, 0],
            [1, 1, 0],
            [0, 1, 0]
        ],
        normals: [[0, 0, 1]],
        uvs: [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
            [0.5, 0.5],
            [0.5, 0]
        ],
        colors: [
            [1, 1, 1, 1],
            [1, 1, 1, 1],
            [1, 1, 1, 1],
            [1, 1, 1, 1]
        ],
        polygons: [
            {
                corners: [
                    { p: 0, t: 0, n: 0 },
                    { p: 1, t: 1, n: 0 },
                    { p: 2, t: 2, n: 0 }
                ],
                material: "cloth",
                group: "Torso"
            },
            {
                corners: [
                    { p: 0, t: 0, n: 0 },
                    { p: 2, t: 2, n: 0 },
                    { p: 3, t: 3, n: 0 }
                ],
                material: "cloth",
                group: "Torso"
            }
        ]
    };
}

function makeGeometry(obj, options = {}) {
    return buildPartGeometry({
        T: options.T,
        obj,
        offsetX: 0,
        offsetY: 0,
        offsetZ: 0,
        polys: obj.polygons,
        fixedGroupName: "Torso",
        recenter: null,
        rigData: null,
        skinFn: null,
        excludeSubdivisionSet: new Set(),
        safeSubdivision: 0,
        ...options
    });
}

test("buildPartGeometry deduplicates shared vertices with typed index arrays", async () => {
    const { THREE: T } = await ensureModules();
    const obj = quadObj();

    const { geometry } = makeGeometry(obj, { T });

    // Two triangles = 6 corners, but the shared edge deduplicates to 4 vertices.
    assert.equal(geometry.attributes.position.count, 4);
    assert.equal(geometry.index.count, 6);
    assert.ok(geometry.index.array instanceof Uint16Array, "small mesh uses Uint16 indices");
    assert.ok(geometry.attributes.position.array instanceof Float32Array);
    assert.ok(geometry.attributes.uv.array instanceof Float32Array);
    assert.ok(geometry.attributes.color.array instanceof Float32Array);
});

test("buildPartGeometry preserves UV seams, hard normals, and vertex colors", async () => {
    const { THREE: T } = await ensureModules();

    // UV seam: same position, different UV on the second triangle.
    const seam = quadObj();
    seam.polygons[1].corners[0].t = 4;
    const seamGeometry = makeGeometry(seam, { T }).geometry;
    assert.equal(seamGeometry.attributes.position.count, 5, "seam vertex stays separate");
    assert.ok(seamGeometry.attributes.position.count < 6, "other shared corners still dedup");

    // Hard normal: same position/UV, different normal on the second triangle.
    const hardNormal = quadObj();
    hardNormal.normals.push([1, 0, 0]);
    hardNormal.polygons[1].corners[0].n = 1;
    const normalGeometry = makeGeometry(hardNormal, { T }).geometry;
    assert.equal(normalGeometry.attributes.position.count, 5, "hard normal stays separate");

    // Vertex color: same position/normal/UV, different color on the second triangle.
    const colored = quadObj();
    colored.colors[0] = [1, 0, 0, 1];
    // Give the second triangle its own color by using a distinct position index
    // with identical coordinates but different vertex color.
    colored.positions.push([0, 0, 0]);
    colored.colors.push([0, 0, 1, 1]);
    colored.polygons[1].corners[0].p = 4;
    const colorGeometry = makeGeometry(colored, { T }).geometry;
    assert.equal(colorGeometry.attributes.position.count, 5, "vertex color stays separate");
});

test("buildPartGeometry caches shared subdivision edge midpoints", async () => {
    const { THREE: T } = await ensureModules();
    const obj = quadObj();

    const { geometry } = makeGeometry(obj, { T, safeSubdivision: 1 });

    // 2 triangles -> 8 triangles -> 24 indices. Unique vertices are the 4
    // corners plus 5 shared edge midpoints (4 boundary + 1 diagonal).
    assert.equal(geometry.index.count, 24);
    assert.equal(geometry.attributes.position.count, 9);
});

test("buildPartGeometry computes skin weights once per unique vertex", async () => {
    const { THREE: T } = await ensureModules();
    const obj = quadObj();
    let skinCalls = 0;
    const rigData = {
        skinFor: (_groupName, x) => {
            skinCalls += 1;
            return {
                indices: [0, 0, 0, 0],
                weights: [1, 0, 0, 0]
            };
        }
    };

    const { geometry } = makeGeometry(obj, {
        T,
        rigData,
        excludeSubdivisionSet: new Set()
    });

    assert.equal(skinCalls, 4, "one skin evaluation per unique vertex, not per corner");
    assert.equal(geometry.attributes.skinIndex.count, 4);
    assert.equal(geometry.attributes.skinWeight.count, 4);
    assert.ok(geometry.attributes.skinIndex.array instanceof Uint16Array);
    assert.ok(geometry.attributes.skinWeight.array instanceof Float32Array);
    for (let i = 0; i < 4; i++) {
        assert.equal(geometry.attributes.skinWeight.getX(i), 1);
    }
});

test("buildFbx skinned meshes stay valid for Classic and Standard rigs", async () => {
    for (const rigVersion of ["classic", "standard"]) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-rig-"));
        try {
            fs.writeFileSync(path.join(dir, "avatar.obj"), R6_OBJ);
            fs.writeFileSync(path.join(dir, "avatar.mtl"), "");

            const fbx = await buildFbx({
                objText: R6_OBJ,
                mtlText: "",
                assetDir: dir,
                splitParts: true,
                groupName: "Tester",
                rig: true,
                moreJoints: true,
                rigVersion
            });

            const meshes = await fbxMeshes(fbx);
            const skinned = meshes.filter((mesh) => mesh.isSkinnedMesh);
            assert.ok(skinned.length > 0, `${rigVersion} rig produces skinned meshes`);

            for (const mesh of skinned) {
                const position = mesh.geometry.attributes.position;
                const skinIndex = mesh.geometry.attributes.skinIndex;
                const skinWeight = mesh.geometry.attributes.skinWeight;
                assert.ok(skinIndex, `${rigVersion} mesh has skinIndex`);
                assert.ok(skinWeight, `${rigVersion} mesh has skinWeight`);
                assert.equal(skinIndex.count, position.count);
                assert.equal(skinWeight.count, position.count);
                assert.ok(
                    mesh.geometry.attributes.position.array instanceof Float32Array
                );
                for (let i = 0; i < position.count; i++) {
                    const sum =
                        skinWeight.getX(i) +
                        skinWeight.getY(i) +
                        skinWeight.getZ(i) +
                        skinWeight.getW(i);
                    assert.ok(
                        Math.abs(sum - 1) < 1e-3,
                        `${rigVersion} skin weights sum to 1 (got ${sum})`
                    );
                }
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});
