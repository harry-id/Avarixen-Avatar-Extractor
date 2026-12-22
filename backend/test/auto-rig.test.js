"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PNG } = require("pngjs");
const { NodeIO } = require("@gltf-transform/core");

const {
    parseObj,
    parseObjString,
    parseMtl,
    detectRigType,
    detectNamedRigType,
    resolveRigType,
    computeCompatibility,
    computeBox,
    computeRecenter,
    resolvePartMapping,
    matchBodyParts,
    getPartInfo,
    convertAvatar,
    assignHandleBone,
    splitHandleGroups,
    computeJoints,
    computeRig,
    buildParentMap,
    subdivideParsed
} = require("../auto-rig");
const { buildFbx } = require("../fbx-exporter");

const OBJ_FIXTURE = `# minimal avatar
mtllib avatar.mtl
v 0 0 0
v 2 0 0
v 0 2 0
vt 0 0
vt 1 0
vt 0 1
vn 0 0 1
usemtl cloth
g Player1
f 1/1/1 2/2/1 3/3/1
g Handle1
f 1/1/1 2/2/1 3/3/1
`;

const MTL_FIXTURE = `newmtl cloth
Kd 0.8 0.8 0.8
map_Kd texture1.png
`;

test("parseObj keeps groups, faces, and materials", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
    const objPath = path.join(dir, "avatar.obj");

    try {
        fs.writeFileSync(objPath, OBJ_FIXTURE);

        const parsed = parseObj(objPath);

        assert.equal(parsed.groups.length, 2);
        assert.deepEqual(parsed.groups.map((g) => g.name), ["Player1", "Handle1"]);
        assert.equal(parsed.groups[0].faceCount, 1);
        assert.equal(parsed.groups[0].material, "cloth");
        assert.equal(parsed.faces.length, 2);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("parseMtl reads Kd and map_Kd", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
    const mtlPath = path.join(dir, "avatar.mtl");

    try {
        fs.writeFileSync(mtlPath, MTL_FIXTURE);

        const materials = parseMtl(mtlPath);

        assert.deepEqual(materials.cloth.Kd, [0.8, 0.8, 0.8]);
        assert.equal(materials.cloth.map_Kd, "texture1.png");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("detectRigType accepts R6 and full/partial R15 player groups", () => {
    assert.equal(detectRigType(6), "R6");
    assert.equal(detectRigType(15), "R15");
    assert.equal(detectRigType(14), "R15");
    assert.equal(detectRigType(7), "R15");
    assert.equal(detectRigType(5), null);
    assert.equal(detectRigType(16), null);
});

test("computeBox reports bounds and centre", () => {
    const positions = [0, 0, 0, 2, 4, 6];
    const box = computeBox([0, 1], positions);

    assert.equal(box.cx, 1);
    assert.equal(box.cy, 2);
    assert.equal(box.cz, 3);
    assert.equal(box.sx, 2);
    assert.equal(box.sy, 4);
    assert.equal(box.sz, 6);
});

test("computeRecenter centres X/Z and puts feet on y = 0", () => {
    const boxes = {
        Torso: { cx: 2, cz: 4, ymin: 10 },
        Head: { cx: 6, cz: 8, ymin: 20 }
    };

    const recenter = computeRecenter(boxes, { Torso: "Torso", Head: "Head" });

    assert.equal(recenter.offsetX, 4);
    assert.equal(recenter.offsetZ, 6);
    assert.equal(recenter.offsetY, 10);
});

test("matchBodyParts maps R6 groups by position", () => {
    const boxes = {
        Head: { cx: 0, cy: 12 },
        Torso: { cx: 0, cy: 8 },
        LeftArm: { cx: -2, cy: 8 },
        RightArm: { cx: 2, cy: 8 },
        LeftLeg: { cx: -1, cy: 2 },
        RightLeg: { cx: 1, cy: 2 }
    };

    const playerGroups = Object.keys(boxes).map((name) => ({ name }));
    const mapping = matchBodyParts(playerGroups, boxes);

    assert.equal(mapping.Head, "Head");
    assert.equal(mapping.Torso, "Torso");
    assert.equal(mapping["Left Arm"], "LeftArm");
    assert.equal(mapping["Right Arm"], "RightArm");
    assert.equal(mapping["Left Leg"], "LeftLeg");
    assert.equal(mapping["Right Leg"], "RightLeg");
});

test("detectNamedRigType recognizes renamed body-part groups", () => {
    const r6 = ["Head", "Torso", "Left Arm", "Right Arm", "Left Leg", "Right Leg"];
    const partial = ["Head", "Torso", "Left Arm"];
    const r15 = [
        "Head", "UpperTorso", "LowerTorso",
        "LeftUpperArm", "RightUpperArm", "LeftLowerArm", "RightLowerArm",
        "LeftHand", "RightHand",
        "LeftUpperLeg", "RightUpperLeg", "LeftLowerLeg", "RightLowerLeg",
        "LeftFoot", "RightFoot"
    ];

    assert.equal(detectNamedRigType(r6.map((name) => ({ name }))), "R6");
    assert.equal(detectNamedRigType(partial.map((name) => ({ name }))), null);
    assert.equal(detectNamedRigType(r15.map((name) => ({ name }))), "R15");

    // Partial named R15 (missing a forearm + foot): still detected as R15.
    const partialR15 = r15.filter(
        (name) => name !== "RightLowerArm" && name !== "RightFoot"
    );
    assert.equal(detectNamedRigType(partialR15.map((name) => ({ name }))), "R15");

    // 13 of 15 parts (missing LeftLowerLeg + RightFoot).
    const partialR15b = r15.filter(
        (name) => name !== "LeftLowerLeg" && name !== "RightFoot"
    );
    assert.equal(detectNamedRigType(partialR15b.map((name) => ({ name }))), "R15");
});

test("resolveRigType disambiguates with the Roblox hint", () => {
    const six = ["Player1", "Player2", "Player3", "Player4", "Player5", "Player6"]
        .map((name) => ({ name }));

    // Six groups, no hint -> R6.
    assert.deepEqual(resolveRigType(six, 6, null), { rigType: "R6", source: "players" });

    // Six groups but Roblox says R15 (merged R15) -> R15 via hint.
    assert.deepEqual(resolveRigType(six, 6, "R15"), { rigType: "R15", source: "hint" });

    // Six groups, Roblox says R6 -> R6 via hint.
    assert.deepEqual(resolveRigType(six, 6, "R6"), { rigType: "R6", source: "hint" });

    // Named partial R15 wins over the hint.
    const named = ["Head", "UpperTorso", "LowerTorso", "LeftUpperArm",
        "RightUpperArm", "LeftHand", "RightHand", "LeftUpperLeg", "RightUpperLeg"]
        .map((name) => ({ name }));
    assert.deepEqual(resolveRigType(named, 0, null), { rigType: "R15", source: "named" });

    // Nothing to go on -> null.
    assert.deepEqual(resolveRigType([], 0, null), { rigType: null, source: null });

    // No geometry but a hint still classifies.
    assert.deepEqual(resolveRigType([], 0, "R15"), { rigType: "R15", source: "hint" });
});

test("computeCompatibility reports complete vs partial rigs", () => {
    const fullR6 = {
        Head: "Head", Torso: "Torso", "Left Arm": "LeftArm",
        "Right Arm": "RightArm", "Left Leg": "LeftLeg", "Right Leg": "RightLeg"
    };
    const r6 = computeCompatibility("R6", fullR6);
    assert.equal(r6.status, "compatible");
    assert.equal(r6.complete, true);
    assert.deepEqual(r6.missing, []);

    const partialR15 = {
        Head: "Head", UpperTorso: "UpperTorso", LowerTorso: "LowerTorso",
        LeftUpperArm: "LeftUpperArm", RightUpperArm: "RightUpperArm",
        LeftHand: "LeftHand", RightHand: "RightHand"
    };
    const r15 = computeCompatibility("R15", partialR15);
    assert.equal(r15.status, "partial");
    assert.equal(r15.complete, false);
    assert.equal(r15.expected, 15);
    assert.equal(r15.matched, 7);
    assert.ok(r15.missing.includes("LeftFoot"));

    const none = computeCompatibility(null, {});
    assert.equal(none.status, "incompatible");
    assert.equal(none.complete, false);
});

test("getPartInfo maps renamed groups back to body parts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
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
        "g Left Arm",
        "v -2 8 0",
        "v -1 8 0",
        "v -2 9 0",
        "f 7 8 9",
        "g Right Arm",
        "v 2 8 0",
        "v 3 8 0",
        "v 2 9 0",
        "f 10 11 12",
        "g Left Leg",
        "v -1 2 0",
        "v 0 2 0",
        "v -1 3 0",
        "f 13 14 15",
        "g Right Leg",
        "v 1 2 0",
        "v 2 2 0",
        "v 1 3 0",
        "f 16 17 18",
        ""
    ].join("\n");

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);

        const info = getPartInfo(dir);

        assert.equal(info.rigType, "R6");
        assert.equal(info.groups.length, 6);
        assert.equal(info.groups.every((group) => group.type === "player"), true);
        assert.equal(info.groups.find((group) => group.name === "Head").part, "Head");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("non-rigged conversion centres on the body, not accessories", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
    const obj = [
        "g Player1",
        "v -1 100 0",
        "v 1 100 0",
        "v 0 102 2",
        "f 1 2 3",
        "g Handle1",
        "v 10 102 100",
        "v 11 102 100",
        "v 10 103 101",
        "f 4 5 6",
        ""
    ].join("\n");

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);

        const conversion = await convertAvatar(dir);
        const prim = conversion.doc
            .getRoot()
            .listMeshes()[0]
            .listPrimitives()[0];
        const pos = prim.getAttribute("POSITION").getArray();

        // Feet on the ground.
        assert.equal(pos[1], 0);

        // Body vertices (first three) are centred on X/Z.
        const bodyZ = [pos[2], pos[5], pos[8]];
        assert.equal((Math.min(...bodyZ) + Math.max(...bodyZ)) / 2, 0);

        // The accessory stays far away and did not influence the offsets.
        assert.ok(pos[11] > 90);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function makeBox(xmin, xmax, ymin, ymax, zmin, zmax) {
    return {
        xmin, xmax, ymin, ymax, zmin, zmax,
        cx: (xmin + xmax) / 2,
        cy: (ymin + ymax) / 2,
        cz: (zmin + zmax) / 2,
        sx: xmax - xmin,
        sy: ymax - ymin,
        sz: zmax - zmin
    };
}

// Build an OBJ where each part is a small box, so convertAvatar can classify
// it without needing real mesh data.
function objFromBoxes(boxes, startIndex = 1) {
    const lines = [];
    let offset = startIndex;

    for (const [name, b] of Object.entries(boxes)) {
        lines.push(`g ${name}`);

        const corners = [
            [b.xmin, b.ymin, b.zmin], [b.xmax, b.ymin, b.zmin],
            [b.xmax, b.ymax, b.zmin], [b.xmin, b.ymax, b.zmin],
            [b.xmin, b.ymin, b.zmax], [b.xmax, b.ymin, b.zmax],
            [b.xmax, b.ymax, b.zmax], [b.xmin, b.ymax, b.zmax]
        ];
        for (const c of corners) lines.push(`v ${c[0]} ${c[1]} ${c[2]}`);

        const faces = [
            [1, 2, 3], [1, 3, 4], [5, 6, 7], [5, 7, 8],
            [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6],
            [3, 4, 8], [3, 8, 7], [4, 1, 5], [4, 5, 8]
        ];
        for (const f of faces) {
            lines.push(`f ${offset + f[0] - 1} ${offset + f[1] - 1} ${offset + f[2] - 1}`);
        }
        offset += 8;
    }

    return lines.join("\n");
}

function handleFrom(points) {
    const positions = [];
    const vertexIndices = [];
    points.forEach((p, i) => {
        positions.push(p[0], p[1], p[2]);
        vertexIndices.push(i);
    });
    return { handleGroup: { vertexIndices }, positions };
}

// Full R15 body, used by the connected-mesh segmentation tests.
function r15Body() {
    return {
        Head: makeBox(-0.53, 0.53, 4.85, 5.5, -0.55, 0.55),
        UpperTorso: makeBox(-0.91, 0.91, 3.04, 4.97, -0.51, 0.51),
        LowerTorso: makeBox(-0.99, 0.99, 2.64, 3.04, -0.51, 0.51),
        LeftUpperArm: makeBox(-1.91, -0.91, 3.50, 4.91, -0.50, 0.50),
        LeftLowerArm: makeBox(-1.91, -0.91, 2.86, 4.13, -0.50, 0.50),
        LeftHand: makeBox(-1.88, -0.93, 2.56, 2.92, -0.55, 0.55),
        RightUpperArm: makeBox(0.91, 1.91, 3.50, 4.91, -0.50, 0.50),
        RightLowerArm: makeBox(0.91, 1.91, 2.86, 4.13, -0.50, 0.50),
        RightHand: makeBox(0.93, 1.88, 2.56, 2.92, -0.55, 0.55),
        LeftUpperLeg: makeBox(-0.98, 0.00, 1.20, 2.90, -0.45, 0.46),
        LeftLowerLeg: makeBox(-0.98, 0.00, 0.22, 1.77, -0.45, 0.46),
        LeftFoot: makeBox(-1.01, 0.02, 0.00, 0.34, -0.50, 0.50),
        RightUpperLeg: makeBox(0.00, 0.98, 1.20, 2.90, -0.45, 0.46),
        RightLowerLeg: makeBox(0.00, 0.98, 0.22, 1.77, -0.45, 0.46),
        RightFoot: makeBox(-0.02, 1.01, 0.00, 0.34, -0.50, 0.50)
    };
}

// One connected triangle grid with shared vertices, UVs, and normals. It is a
// good stand-in for a continuous garment surface (jacket, trousers) and keeps
// attribute handling testable.
function objGrid({
    group = "Handle1",
    x0, x1, y0, y1, z,
    cols = 24,
    rows = 1,
    vOffset = 1,
    vtOffset = 1,
    vnOffset = 1,
    wobble = 0
}) {
    const lines = [`g ${group}`, "usemtl cloth"];

    for (let r = 0; r <= rows; r++) {
        for (let c = 0; c <= cols; c++) {
            const x = x0 + (x1 - x0) * (c / cols);
            const y = y0 + (y1 - y0) * (r / rows);
            const zz = z + (wobble ? Math.sin(c * 1.7 + r) * wobble : 0);
            lines.push(`v ${x} ${y} ${zz}`);
            lines.push(`vt ${c / cols} ${r / rows}`);
        }
    }

    lines.push("vn 0 0 1");

    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            const a = vOffset + r * (cols + 1) + c;
            const b = a + 1;
            const d = a + cols + 1;
            const e = d + 1;
            const vt = (index) => vtOffset + index - vOffset;
            lines.push(`f ${a}/${vt(a)}/${vnOffset} ${b}/${vt(b)}/${vnOffset} ${e}/${vt(e)}/${vnOffset}`);
            lines.push(`f ${a}/${vt(a)}/${vnOffset} ${e}/${vt(e)}/${vnOffset} ${d}/${vt(d)}/${vnOffset}`);
        }
    }

    return {
        text: lines.join("\n"),
        vertexCount: (rows + 1) * (cols + 1),
        faceCount: rows * cols * 2
    };
}

const CLOTH_MTL = `newmtl cloth
Kd 0.8 0.2 0.2
`;

function writeR15Avatar(dir, gridOptions = null, body = r15Body(), mtl = CLOTH_MTL) {
    const bodyVertCount = Object.keys(body).length * 8;
    const parts = [objFromBoxes(body)];
    let handle = null;

    if (gridOptions) {
        handle = objGrid({
            ...gridOptions,
            vOffset: bodyVertCount + 1,
            vtOffset: 1,
            vnOffset: 1
        });
        parts.push(handle.text);
    }

    fs.writeFileSync(path.join(dir, "avatar.obj"), parts.join("\n"));
    fs.writeFileSync(path.join(dir, "avatar.mtl"), mtl);
    return { handle, bodyVertCount };
}


const R15_BOXES = {
    Head: makeBox(-0.5, 0.5, 9, 11, -0.5, 0.5),
    UpperTorso: makeBox(-1, 1, 7, 9, -0.5, 0.5),
    LowerTorso: makeBox(-1, 1, 5, 7, -0.5, 0.5),
    LeftHand: makeBox(-2, -1.5, 7, 8, -0.5, 0.5),
    RightHand: makeBox(1.5, 2, 7, 8, -0.5, 0.5),
    LeftUpperLeg: makeBox(-0.8, -0.1, 2, 5, -0.5, 0.5),
    RightUpperLeg: makeBox(0.1, 0.8, 2, 5, -0.5, 0.5)
};

test("partial R15 avatars (14 parts) still map to body parts", () => {
    const boxes = {
        Player8: makeBox(-0.58, 0.58, 3.97, 5.15, -0.58, 0.58),
        Player7: makeBox(-0.45, 0.45, 2.31, 4.09, -0.42, 0.29),
        Player6: makeBox(-0.46, 0.46, 2.16, 2.57, -0.33, 0.29),
        Player3: makeBox(0.33, 0.80, 2.85, 3.67, -0.25, 0.23),
        Player2: makeBox(0.76, 1.03, 2.15, 2.58, -0.24, 0.08),
        Player1: makeBox(0.84, 1.22, 1.69, 2.27, -0.49, -0.03),
        Player5: makeBox(-0.80, -0.33, 2.84, 3.67, -0.25, 0.23),
        Player4: makeBox(-1.22, -0.84, 1.69, 2.28, -0.49, -0.03),
        Player9: makeBox(-0.10, 0.59, 1.03, 2.37, -0.42, 0.42),
        Player10: makeBox(-0.10, 0.59, 0.21, 1.49, -0.42, 0.42),
        Player11: makeBox(-0.11, 0.60, 0.0, 0.31, -0.43, 0.43),
        Player12: makeBox(-0.59, 0.10, 1.03, 2.37, -0.42, 0.42),
        Player13: makeBox(-0.59, 0.10, 0.21, 1.49, -0.42, 0.42),
        Player14: makeBox(-0.60, 0.11, 0.0, 0.31, -0.43, 0.43)
    };

    const playerGroups = Object.keys(boxes).map((name) => ({ name }));
    const mapping = matchBodyParts(playerGroups, boxes);

    assert.equal(detectRigType(playerGroups.length), "R15");
    assert.equal(mapping.Head, "Player8");
    assert.equal(mapping.UpperTorso, "Player7");
    assert.equal(mapping.LowerTorso, "Player6");
    assert.equal(mapping.RightUpperArm, "Player3");
    assert.equal(mapping.RightLowerArm, "Player2");
    assert.equal(mapping.RightHand, "Player1");
    assert.equal(mapping.LeftUpperArm, "Player5");
    assert.equal(mapping.LeftHand, "Player4");
    assert.equal(mapping.LeftLowerArm, undefined);
    assert.equal(mapping.RightUpperLeg, "Player9");
    assert.equal(mapping.RightLowerLeg, "Player10");
    assert.equal(mapping.RightFoot, "Player11");
    assert.equal(mapping.LeftUpperLeg, "Player12");
    assert.equal(mapping.LeftLowerLeg, "Player13");
    assert.equal(mapping.LeftFoot, "Player14");
});

test("R15 hip bones originate at the LowerTorso hip ratios", () => {
    const boxes = {
        Head: makeBox(-0.53, 0.53, 4.85, 5.97, -0.55, 0.55),
        UpperTorso: makeBox(-0.91, 0.91, 3.04, 4.97, -0.51, 0.51),
        LowerTorso: makeBox(-0.99, 0.99, 2.64, 3.04, -0.51, 0.51),
        LeftUpperLeg: makeBox(-0.98, 0.00, 1.20, 2.90, -0.45, 0.46),
        LeftLowerLeg: makeBox(-0.98, 0.00, 0.22, 1.77, -0.45, 0.46),
        LeftFoot: makeBox(-1.01, 0.02, 0.00, 0.34, -0.50, 0.50),
        RightUpperLeg: makeBox(0.00, 0.98, 1.20, 2.90, -0.45, 0.46),
        RightLowerLeg: makeBox(0.00, 0.98, 0.22, 1.77, -0.45, 0.46),
        RightFoot: makeBox(-0.02, 1.01, 0.00, 0.34, -0.50, 0.50)
    };
    const mapping = {
        Head: "Head",
        UpperTorso: "UpperTorso",
        LowerTorso: "LowerTorso",
        LeftUpperLeg: "LeftUpperLeg",
        LeftLowerLeg: "LeftLowerLeg",
        LeftFoot: "LeftFoot",
        RightUpperLeg: "RightUpperLeg",
        RightLowerLeg: "RightLowerLeg",
        RightFoot: "RightFoot"
    };

    const joints = computeJoints(mapping, boxes, 0, 0, 0, "R15", false, "standard");

    // Mesh-class body (UpperTorso sx/sy = 1.82/1.93): hip x inset is
    // 0.595 * LowerTorso.sx/2 = 0.595 * 0.99 from center, y at the
    // LowerTorso bottom (2.64) plus -0.005 * 0.4.
    const near = (a, b) => Math.abs(a - b) < 1e-9;
    assert.ok(near(joints.LeftUpperLeg[0], -0.58905), joints.LeftUpperLeg);
    assert.ok(near(joints.LeftUpperLeg[1], 2.638), joints.LeftUpperLeg);
    assert.ok(near(joints.RightUpperLeg[0], 0.58905), joints.RightUpperLeg);
    assert.ok(near(joints.RightUpperLeg[1], 2.638), joints.RightUpperLeg);
});

function boxFromCenter(cx, cy, cz, sx, sy, sz) {
    return makeBox(cx - sx / 2, cx + sx / 2, cy - sy / 2, cy + sy / 2, cz - sz / 2, cz + sz / 2);
}

function assertJointNear(joints, name, expected, tol = 0.02) {
    const actual = joints[name];
    assert.ok(actual, `missing joint ${name}`);
    for (let i = 0; i < 3; i += 1) {
        assert.ok(
            Math.abs(actual[i] - expected[i]) <= tol,
            `${name}[${i}] = ${actual[i]}, expected ${expected[i]} ±${tol}`
        );
    }
}

test("R6 pivots match Roblox block fixture ground truth", () => {
    // Part centers/sizes from docs/research/fixtures/roblox_generated/r6_block.
    const boxes = {
        Head: boxFromCenter(0, 4.5, 0, 2, 1, 1),
        Torso: boxFromCenter(0, 3, 0, 2, 2, 1),
        "Left Arm": boxFromCenter(-1.5, 3, 0, 1, 2, 1),
        "Right Arm": boxFromCenter(1.5, 3, 0, 1, 2, 1),
        "Left Leg": boxFromCenter(-0.5, 1, 0, 1, 2, 1),
        "Right Leg": boxFromCenter(0.5, 1, 0, 1, 2, 1)
    };
    const mapping = Object.fromEntries(Object.keys(boxes).map((n) => [n, n]));
    const joints = computeJoints(mapping, boxes, 0, 0, 0, "R6", false, "standard");

    // RootJoint/Neck/Shoulder/Hip Motor6D world pivots from the fixture.
    assertJointNear(joints, "HumanoidRootPart", [0, 3, 0]);
    assertJointNear(joints, "Torso", [0, 3, 0]);
    assertJointNear(joints, "Neck", [0, 4, 0]);
    assertJointNear(joints, "Left Arm", [-1, 3.5, 0]);
    assertJointNear(joints, "Right Arm", [1, 3.5, 0]);
    assertJointNear(joints, "Left Leg", [-1, 2, 0]);
    assertJointNear(joints, "Right Leg", [1, 2, 0]);

    const { parentOf, rootName } = buildParentMap("R6", joints, "standard");
    assert.equal(rootName, "HumanoidRootPart");
    assert.equal(parentOf["Left Leg"], "Torso");
    assert.equal(parentOf["Right Leg"], "Torso");
    assert.equal(parentOf.Waist, undefined, "R6 has no synthetic Waist bone");
    assert.equal(joints.Waist, undefined);
});

test("R15 pivots match Roblox block fixture ground truth", () => {
    // Part centers/sizes from docs/research/fixtures/roblox_generated/r15_block;
    // expected pivots are the paired *RigAttachment world positions.
    const boxes = {
        Head: boxFromCenter(0, 4.59, 0, 1.2, 1.2, 1.2),
        UpperTorso: boxFromCenter(0, 3.2, 0, 2, 1.6, 1),
        LowerTorso: boxFromCenter(0, 2.2, 0, 2, 0.4, 1),
        LeftUpperArm: boxFromCenter(-1.5, 3.369, 0, 1, 1.169, 1),
        LeftLowerArm: boxFromCenter(-1.5, 2.776, 0, 1, 1.052, 1),
        LeftHand: boxFromCenter(-1.5, 2.15, 0, 1, 0.3, 1),
        RightUpperArm: boxFromCenter(1.5, 3.369, 0, 1, 1.169, 1),
        RightLowerArm: boxFromCenter(1.5, 2.776, 0, 1, 1.052, 1),
        RightHand: boxFromCenter(1.5, 2.15, 0, 1, 0.3, 1),
        LeftUpperLeg: boxFromCenter(-0.5, 1.58, 0, 1, 1.22, 1),
        LeftLowerLeg: boxFromCenter(-0.5, 0.8, 0, 1, 1.19, 1),
        LeftFoot: boxFromCenter(-0.5, 0.15, 0, 1, 0.3, 1),
        RightUpperLeg: boxFromCenter(0.5, 1.58, 0, 1, 1.22, 1),
        RightLowerLeg: boxFromCenter(0.5, 0.8, 0, 1, 1.19, 1),
        RightFoot: boxFromCenter(0.5, 0.15, 0, 1, 0.3, 1)
    };
    const mapping = Object.fromEntries(Object.keys(boxes).map((n) => [n, n]));
    const joints = computeJoints(mapping, boxes, 0, 0, 0, "R15", false, "standard");

    assertJointNear(joints, "HumanoidRootPart", [0, 2, 0]);
    assertJointNear(joints, "Waist", [0, 2.4, 0]);
    assertJointNear(joints, "UpperTorso", [0, 2.4, 0]);
    assertJointNear(joints, "Neck", [0, 4.0, 0]);
    assertJointNear(joints, "LeftUpperArm", [-1, 3.763, 0]);
    assertJointNear(joints, "RightUpperArm", [1, 3.763, 0]);
    assertJointNear(joints, "LeftLowerArm", [-1.5, 3.04, 0]);
    assertJointNear(joints, "LeftHand", [-1.5, 2.275, 0]);
    assertJointNear(joints, "LeftUpperLeg", [-0.5, 2.0, 0]);
    assertJointNear(joints, "RightUpperLeg", [0.5, 2.0, 0]);
    assertJointNear(joints, "LeftLowerLeg", [-0.5, 1.18, 0]);
    assertJointNear(joints, "LeftFoot", [-0.5, 0.252, 0]);

    const { parentOf, rootName } = buildParentMap("R15", joints, "standard");
    assert.equal(rootName, "HumanoidRootPart");
    assert.equal(parentOf.Waist, "LowerTorso");
    assert.equal(parentOf.UpperTorso, "Waist");
});

test("R15 shoulder/hip pivots follow scaled (Rthro/skinned) fixture ratios", () => {
    // Centers/sizes from r15_rthro and r15_skinned fixtures; expected
    // pivots are their LeftShoulder/LeftHip RigAttachment world positions.
    // Hip Z varies ±0.04 across scaled fixtures, so only x/y are asserted.
    const cases = [
        {
            label: "rthro",
            upperTorso: boxFromCenter(0, 4.49, 0, 1.7, 2.36, 1.22),
            lowerTorso: boxFromCenter(0, 3.29, -0.08, 1.28, 0.84, 0.99),
            upperArm: boxFromCenter(-0.82, 4.66, 0.2, 0.64, 1.36, 0.65),
            upperLeg: boxFromCenter(-0.4, 2.44, -0.06, 0.73, 1.72, 0.79),
            shoulder: [-0.63, 5.143, 0.219],
            hipXY: [-0.325, 3.112]
        },
        {
            label: "skinned",
            upperTorso: boxFromCenter(0, 4.31, 0.04, 1.4, 1.77, 0.73),
            lowerTorso: boxFromCenter(0, 3.33, 0.04, 1.14, 0.82, 0.72),
            upperArm: boxFromCenter(-0.68, 4.4, 0.15, 0.34, 0.97, 0.38),
            upperLeg: boxFromCenter(-0.32, 2.49, 0.01, 0.55, 1.48, 0.57),
            shoulder: [-0.547, 4.812, 0.171],
            hipXY: [-0.33, 3.171]
        }
    ];

    for (const c of cases) {
        const boxes = {
            UpperTorso: c.upperTorso,
            LowerTorso: c.lowerTorso,
            LeftUpperArm: c.upperArm,
            LeftUpperLeg: c.upperLeg
        };
        const mapping = Object.fromEntries(Object.keys(boxes).map((n) => [n, n]));
        const joints = computeJoints(mapping, boxes, 0, 0, 0, "R15", false, "standard");
        assertJointNear(joints, "LeftUpperArm", c.shoulder);
        assert.ok(
            Math.abs(joints.LeftUpperLeg[0] - c.hipXY[0]) <= 0.02 &&
            Math.abs(joints.LeftUpperLeg[1] - c.hipXY[1]) <= 0.02,
            `${c.label} hip ${joints.LeftUpperLeg} vs ${c.hipXY}`
        );
    }
});

test("R6 classic pivots (default rigVersion)", () => {
    // Pre-6fd3240: root at [torso.cx, torso.ymin, cz], legs under
    // HumanoidRootPart, synthetic Waist with moreJoints, shoulder at arm
    // center X / torso top, hip at leg center X / torso bottom.
    const boxes = {
        Head: boxFromCenter(0, 4.5, 0, 2, 1, 1),
        Torso: boxFromCenter(0, 3, 0, 2, 2, 1),
        "Left Arm": boxFromCenter(-1.5, 3, 0, 1, 2, 1),
        "Right Arm": boxFromCenter(1.5, 3, 0, 1, 2, 1),
        "Left Leg": boxFromCenter(-0.5, 1, 0, 1, 2, 1),
        "Right Leg": boxFromCenter(0.5, 1, 0, 1, 2, 1)
    };
    const mapping = Object.fromEntries(Object.keys(boxes).map((n) => [n, n]));
    const joints = computeJoints(mapping, boxes, 0, 0, 0, "R6");

    // Default rigVersion is "classic": root at torso bottom (ymin = 2).
    assertJointNear(joints, "HumanoidRootPart", [0, 2, 0]);
    assertJointNear(joints, "Torso", [0, 3, 0]);
    assertJointNear(joints, "Neck", [0, 4, 0]);
    // Classic shoulder at arm center X, torso top (ymax = 4).
    assertJointNear(joints, "Left Arm", [-1.5, 4, 0]);
    assertJointNear(joints, "Right Arm", [1.5, 4, 0]);
    // Classic hip at leg center X, torso bottom (ymin = 2).
    assertJointNear(joints, "Left Leg", [-0.5, 2, 0]);
    assertJointNear(joints, "Right Leg", [0.5, 2, 0]);

    const { parentOf, rootName } = buildParentMap("R6", joints);
    assert.equal(rootName, "HumanoidRootPart");
    // Classic R6: legs parented under HumanoidRootPart.
    assert.equal(parentOf["Left Leg"], "HumanoidRootPart");
    assert.equal(parentOf["Right Leg"], "HumanoidRootPart");
    // No synthetic Waist without moreJoints.
    assert.equal(parentOf.Waist, undefined);
    assert.equal(joints.Waist, undefined);
});

test("R6 classic more-joints adds Waist bone", () => {
    const boxes = {
        Head: boxFromCenter(0, 4.5, 0, 2, 1, 1),
        Torso: boxFromCenter(0, 3, 0, 2, 2, 1),
        "Left Arm": boxFromCenter(-1.5, 3, 0, 1, 2, 1),
        "Right Arm": boxFromCenter(1.5, 3, 0, 1, 2, 1),
        "Left Leg": boxFromCenter(-0.5, 1, 0, 1, 2, 1),
        "Right Leg": boxFromCenter(0.5, 1, 0, 1, 2, 1)
    };
    const mapping = Object.fromEntries(Object.keys(boxes).map((n) => [n, n]));
    const joints = computeJoints(mapping, boxes, 0, 0, 0, "R6", true);

    // Classic: synthetic Waist above the hip.
    assert.ok(joints.Waist);
    assertJointNear(joints, "Waist", [0, 2.6, 0]); // ymin + sy*0.3 = 2 + 0.6

    const { parentOf } = buildParentMap("R6", joints);
    assert.equal(parentOf["Left Leg"], "HumanoidRootPart");
    assert.equal(parentOf.Waist, "Torso");
});

test("R6 classic more-joints Waist is attached in glTF exports", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
    const boxes = {
        Head: makeBox(-0.5, 0.5, 4.5, 5.5, -0.5, 0.5),
        Torso: makeBox(-1, 1, 2, 4, -0.5, 0.5),
        "Left Arm": makeBox(-2, -1, 2, 4, -0.5, 0.5),
        "Right Arm": makeBox(1, 2, 2, 4, -0.5, 0.5),
        "Left Leg": makeBox(-1, 0, 0, 2, -0.5, 0.5),
        "Right Leg": makeBox(0, 1, 0, 2, -0.5, 0.5)
    };

    try {
        const objText = objFromBoxes(boxes);
        fs.writeFileSync(path.join(dir, "avatar.obj"), objText);
        fs.writeFileSync(path.join(dir, "avatar.mtl"), "newmtl cloth\nKd 1 1 1\n");

        const parsed = parseObjString(objText);
        const rig = computeRig(parsed, { moreJoints: true });
        assert.ok(rig.joints.Waist);
        assert.equal(rig.parentOf.Waist, "Torso");

        const conversion = await convertAvatar(dir, {
            rig: true,
            splitParts: true,
            moreJoints: true
        });
        const nodes = conversion.doc.getRoot().listNodes();
        const waist = nodes.find((node) => node.getName() === "Waist");
        const torso = nodes.find((node) => node.getName() === "Torso");
        assert.ok(waist, "Waist node exists");
        assert.ok(torso, "Torso node exists");
        assert.equal(waist.getParentNode(), torso, "Waist is not orphaned");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("computeRig propagates rigVersion into parentOf", () => {
    const parsed = parseObjString(objFromBoxes(r15Body()));

    const classic = computeRig(parsed);
    assert.equal(classic.rigType, "R15");
    assert.equal(classic.rootName, "Root");
    assert.equal(classic.parentOf.UpperTorso, "Root");
    assert.equal(classic.parentOf.Waist, undefined);

    const standard = computeRig(parsed, { rigVersion: "standard" });
    assert.equal(standard.rigType, "R15");
    assert.equal(standard.rootName, "HumanoidRootPart");
    assert.equal(standard.parentOf.LowerTorso, "HumanoidRootPart");
    assert.equal(standard.parentOf.Waist, "LowerTorso");
    assert.equal(standard.parentOf.UpperTorso, "Waist");
});

test("FBX standard rig hierarchy follows computeRig parentOf", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-fbx-rig-"));

    try {
        const objText = objFromBoxes(r15Body());
        const fbx = await buildFbx({
            objText,
            mtlText: "",
            assetDir: dir,
            splitParts: true,
            groupName: "Tester",
            rig: true,
            rigVersion: "standard"
        });
        const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
        const scene = new FBXLoader().parse(
            fbx.buffer.slice(fbx.byteOffset, fbx.byteOffset + fbx.byteLength),
            ""
        );
        const bones = new Map();
        scene.traverse((object) => {
            if (object.isBone && !bones.has(object.name)) {
                bones.set(object.name, object);
            }
        });
        assert.equal(bones.get("LowerTorso").parent.name, "HumanoidRootPart");
        assert.equal(bones.get("Waist").parent.name, "LowerTorso");
        assert.equal(bones.get("UpperTorso").parent.name, "Waist");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("R6 rig tolerates an unmapped Torso", () => {
    const boxes = {
        Head: makeBox(-0.5, 0.5, 4.5, 5.5, -0.5, 0.5),
        "Left Arm": makeBox(-2, -1, 2, 4, -0.5, 0.5),
        "Left Leg": makeBox(-1, 0, 0, 2, -0.5, 0.5)
    };
    const mapping = { Head: "Head", "Left Arm": "Left Arm", "Left Leg": "Left Leg" };
    const joints = computeJoints(mapping, boxes, 0, 0, 0, "R6", true, "classic");
    assert.ok(joints["Left Arm"]);
    assert.ok(joints["Left Leg"]);
    assert.equal(joints.Waist, undefined);

    const rig = computeRig(parseObjString(objFromBoxes(boxes)), { hint: "R6", moreJoints: true });
    assert.ok(rig.joints["Left Arm"]);
    assert.ok(rig.joints["Left Leg"]);
});

test("R15 classic root and torso (default rigVersion)", () => {
    // Pre-6fd3240: R15 root is "Root", no Waist, UpperTorso/LowerTorso
    // at part centers, outer-box shoulder/hip pivots.
    const boxes = {
        Head: boxFromCenter(0, 4.59, 0, 1.2, 1.2, 1.2),
        UpperTorso: boxFromCenter(0, 3.2, 0, 2, 1.6, 1),
        LowerTorso: boxFromCenter(0, 2.2, 0, 2, 0.4, 1),
        LeftUpperArm: boxFromCenter(-1.5, 3.369, 0, 1, 1.169, 1),
        LeftLowerArm: boxFromCenter(-1.5, 2.776, 0, 1, 1.052, 1),
        LeftHand: boxFromCenter(-1.5, 2.15, 0, 1, 0.3, 1),
        RightUpperArm: boxFromCenter(1.5, 3.369, 0, 1, 1.169, 1),
        RightLowerArm: boxFromCenter(1.5, 2.776, 0, 1, 1.052, 1),
        RightHand: boxFromCenter(1.5, 2.15, 0, 1, 0.3, 1),
        LeftUpperLeg: boxFromCenter(-0.5, 1.58, 0, 1, 1.22, 1),
        LeftLowerLeg: boxFromCenter(-0.5, 0.8, 0, 1, 1.19, 1),
        LeftFoot: boxFromCenter(-0.5, 0.15, 0, 1, 0.3, 1),
        RightUpperLeg: boxFromCenter(0.5, 1.58, 0, 1, 1.22, 1),
        RightLowerLeg: boxFromCenter(0.5, 0.8, 0, 1, 1.19, 1),
        RightFoot: boxFromCenter(0.5, 0.15, 0, 1, 0.3, 1)
    };
    const mapping = Object.fromEntries(Object.keys(boxes).map((n) => [n, n]));
    const joints = computeJoints(mapping, boxes, 0, 0, 0, "R15");

    // Classic: root is "Root" at LowerTorso bottom (ymin = 2.0).
    assertJointNear(joints, "Root", [0, 2, 0]);
    assert.equal(joints["HumanoidRootPart"], undefined);
    // Classic: no Waist bone.
    assert.equal(joints.Waist, undefined);
    // Classic: UpperTorso/LowerTorso at part centers.
    assertJointNear(joints, "UpperTorso", [0, 3.2, 0]);
    assertJointNear(joints, "LowerTorso", [0, 2.2, 0]);

    const { parentOf, rootName } = buildParentMap("R15", joints);
    assert.equal(rootName, "Root");
    // Classic: no Waist in parent map.
    assert.equal(parentOf.Waist, undefined);
    assert.equal(parentOf.UpperTorso, "Root");
    assert.equal(parentOf.LowerTorso, "Root");
});

test("R15 classic uses parent-face-point limb pivots (no blend)", () => {
    const boxes = {
        Head: boxFromCenter(0, 4.59, 0, 1.2, 1.2, 1.2),
        UpperTorso: boxFromCenter(0, 3.2, 0, 2, 1.6, 1),
        LowerTorso: boxFromCenter(0, 2.2, 0, 2, 0.4, 1),
        LeftUpperArm: boxFromCenter(-1.5, 3.369, 0, 1, 1.169, 1),
        LeftLowerArm: boxFromCenter(-1.5, 2.776, 0, 1, 1.052, 1),
        LeftHand: boxFromCenter(-1.5, 2.15, 0, 1, 0.3, 1),
        LeftUpperLeg: boxFromCenter(-0.5, 1.58, 0, 1, 1.22, 1),
        LeftLowerLeg: boxFromCenter(-0.5, 0.8, 0, 1, 1.19, 1),
        LeftFoot: boxFromCenter(-0.5, 0.15, 0, 1, 0.3, 1)
    };
    const mapping = Object.fromEntries(Object.keys(boxes).map((n) => [n, n]));
    const joints = computeJoints(mapping, boxes, 0, 0, 0, "R15");

    // Classic: elbow at parent face point (UpperArm bottom center = 3.369 - 1.169/2 = 2.7845),
    // NOT at the facing midpoint (~3.04 in standard).
    assert.ok(Math.abs(joints.LeftLowerArm[1] - 2.7845) < 0.01, `elbow y=${joints.LeftLowerArm[1]}`);
    // Classic: wrist at LowerArm face point (bottom center = 2.776 - 1.052/2 = 2.25).
    assert.ok(Math.abs(joints.LeftHand[1] - 2.25) < 0.01, `wrist y=${joints.LeftHand[1]}`);
    // Classic: knee at UpperLeg face point (bottom center = 1.58 - 1.22/2 = 0.97).
    assert.ok(Math.abs(joints.LeftLowerLeg[1] - 0.97) < 0.01, `knee y=${joints.LeftLowerLeg[1]}`);
    // Classic: ankle at LowerLeg face point (bottom center = 0.8 - 1.19/2 = 0.205).
    assert.ok(Math.abs(joints.LeftFoot[1] - 0.205) < 0.01, `ankle y=${joints.LeftFoot[1]}`);

    // Classic: no R15 entries in LIMB_BONES → rigid segments, no blend.
    const { limbSkinFor } = require("../auto-rig");
    // Access via createSkinner internals: LIMB_BONES has no R15 keys in classic.
    const { createSkinner } = require("../auto-rig");
    const boneNameToIdx = {};
    Object.keys(joints).forEach((name, i) => { boneNameToIdx[name] = i; });
    const { limbSkinFor: classicSkin } = createSkinner(joints, boneNameToIdx);
    // R15 part bones should not blend in classic.
    assert.equal(classicSkin("LeftUpperArm"), null);
    assert.equal(classicSkin("LeftUpperLeg"), null);
});

test("GLB rig orients bones along the limbs", async () => {
    const boxes = {
        Head: makeBox(-0.53, 0.53, 4.85, 5.97, -0.55, 0.55),
        UpperTorso: makeBox(-0.91, 0.91, 3.04, 4.97, -0.51, 0.51),
        LowerTorso: makeBox(-0.99, 0.99, 2.64, 3.04, -0.51, 0.51),
        LeftUpperArm: makeBox(-1.91, -0.91, 3.50, 4.91, -0.50, 0.50),
        LeftLowerArm: makeBox(-1.91, -0.91, 2.86, 4.13, -0.50, 0.50),
        LeftHand: makeBox(-1.88, -0.93, 2.56, 2.92, -0.55, 0.55),
        RightUpperArm: makeBox(0.91, 1.91, 3.50, 4.91, -0.50, 0.50),
        RightLowerArm: makeBox(0.91, 1.91, 2.86, 4.13, -0.50, 0.50),
        RightHand: makeBox(0.93, 1.88, 2.56, 2.92, -0.55, 0.55),
        LeftUpperLeg: makeBox(-0.98, 0.00, 1.20, 2.90, -0.45, 0.46),
        LeftLowerLeg: makeBox(-0.98, 0.00, 0.22, 1.77, -0.45, 0.46),
        LeftFoot: makeBox(-1.01, 0.02, 0.00, 0.34, -0.50, 0.50),
        RightUpperLeg: makeBox(0.00, 0.98, 1.20, 2.90, -0.45, 0.46),
        RightLowerLeg: makeBox(0.00, 0.98, 0.22, 1.77, -0.45, 0.46),
        RightFoot: makeBox(-0.02, 1.01, 0.00, 0.34, -0.50, 0.50)
    };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), objFromBoxes(boxes));

        const conversion = await convertAvatar(dir, { rig: true, splitParts: true });
        const root = conversion.doc.getRoot();
        const find = (name) => root.listNodes().find((n) => n.getName() === name);

        const upper = find("LeftUpperArm");
        const lower = find("LeftLowerArm");

        assert.ok(upper && lower);
        assert.equal(conversion.rigType, "R15");

        // The upper-arm node must have a non-identity rotation.
        const q = upper.getRotation();
        assert.ok(
            Math.abs(q[0]) + Math.abs(q[1]) + Math.abs(q[2]) + Math.abs(q[3] - 1) > 0.1,
            "upper arm should be rotated toward its child"
        );

        // Its local +Y (the bone direction) should point at the lower arm.
        const m = upper.getWorldMatrix();
        const dirY = [m[4], m[5], m[6]];
        const up = upper.getWorldTranslation();
        const lo = lower.getWorldTranslation();
        const expected = [lo[0] - up[0], lo[1] - up[1], lo[2] - up[2]];
        const dot =
            (dirY[0] * expected[0] + dirY[1] * expected[1] + dirY[2] * expected[2]) /
            (Math.hypot(...dirY) * Math.hypot(...expected));

        assert.ok(dot > 0.99, `bone +Y should align with its child (dot=${dot})`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("GLB accessories are bone-parented to their body part's bone", async () => {
    // Full R15 body + a hat-like handle box sitting on top of the head.
    const body = {
        Head: makeBox(-0.53, 0.53, 4.85, 5.5, -0.55, 0.55),
        UpperTorso: makeBox(-0.91, 0.91, 3.04, 4.97, -0.51, 0.51),
        LowerTorso: makeBox(-0.99, 0.99, 2.64, 3.04, -0.51, 0.51),
        LeftUpperArm: makeBox(-1.91, -0.91, 3.50, 4.91, -0.50, 0.50),
        LeftLowerArm: makeBox(-1.91, -0.91, 2.86, 4.13, -0.50, 0.50),
        LeftHand: makeBox(-1.88, -0.93, 2.56, 2.92, -0.55, 0.55),
        RightUpperArm: makeBox(0.91, 1.91, 3.50, 4.91, -0.50, 0.50),
        RightLowerArm: makeBox(0.91, 1.91, 2.86, 4.13, -0.50, 0.50),
        RightHand: makeBox(0.93, 1.88, 2.56, 2.92, -0.55, 0.55),
        LeftUpperLeg: makeBox(-0.98, 0.00, 1.20, 2.90, -0.45, 0.46),
        LeftLowerLeg: makeBox(-0.98, 0.00, 0.22, 1.77, -0.45, 0.46),
        LeftFoot: makeBox(-1.01, 0.02, 0.00, 0.34, -0.50, 0.50),
        RightUpperLeg: makeBox(0.00, 0.98, 1.20, 2.90, -0.45, 0.46),
        RightLowerLeg: makeBox(0.00, 0.98, 0.22, 1.77, -0.45, 0.46),
        RightFoot: makeBox(-0.02, 1.01, 0.00, 0.34, -0.50, 0.50)
    };
    const hat = makeBox(-0.4, 0.4, 5.5, 5.9, -0.4, 0.4);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        // objFromBoxes restarts face indices per call, so offset the handle's
        // vertices past the body's (15 boxes × 8 verts) to keep them distinct.
        const bodyVertCount = Object.keys(body).length * 8;
        const obj = [
            objFromBoxes(body),
            objFromBoxes({ Handle1: hat }, bodyVertCount + 1)
        ].join("\n");
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);

        const conversion = await convertAvatar(dir, { rig: true, splitParts: true, rigVersion: "standard" });
        const root = conversion.doc.getRoot();
        const find = (name) => root.listNodes().find((n) => n.getName() === name);

        const handle = find("Handle1");
        const headMesh = root.listNodes().find(
            (n) => n.getName() === "Head" && n.getMesh()
        );
        const headBone = root.listNodes().find(
            (n) => n.getName() === "Head" && !n.getMesh()
        );

        assert.ok(handle, "handle node exists");
        assert.ok(handle.getParentNode(), "handle has a parent");

        // Bone-parent: the handle's parent is the Head BONE, not the mesh node.
        assert.equal(handle.getParentNode(), headBone);
        assert.ok(headBone && !headBone.getMesh(), "parent is a bone node");
        assert.notEqual(handle.getParentNode(), headMesh);

        // The handle keeps its original world position (centered geometry on
        // top of the head): the node's rest rotation is cancelled.
        const world = handle.getWorldTranslation();
        assert.ok(Math.abs(world[0] - 0) < 0.01, `x=${world[0]}`);
        assert.ok(Math.abs(world[1] - 5.7) < 0.01, `y=${world[1]}`);
        assert.ok(Math.abs(world[2] - 0) < 0.01, `z=${world[2]}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("R15 layered clothing is skinned to the skeleton, not bone-parented", async () => {
    const body = {
        Head: makeBox(-0.53, 0.53, 4.85, 5.5, -0.55, 0.55),
        UpperTorso: makeBox(-0.91, 0.91, 3.04, 4.97, -0.51, 0.51),
        LowerTorso: makeBox(-0.99, 0.99, 2.64, 3.04, -0.51, 0.51),
        LeftUpperArm: makeBox(-1.91, -0.91, 3.50, 4.91, -0.50, 0.50),
        LeftLowerArm: makeBox(-1.91, -0.91, 2.86, 4.13, -0.50, 0.50),
        LeftHand: makeBox(-1.88, -0.93, 2.56, 2.92, -0.55, 0.55),
        RightUpperArm: makeBox(0.91, 1.91, 3.50, 4.91, -0.50, 0.50),
        RightLowerArm: makeBox(0.91, 1.91, 2.86, 4.13, -0.50, 0.50),
        RightHand: makeBox(0.93, 1.88, 2.56, 2.92, -0.55, 0.55),
        LeftUpperLeg: makeBox(-0.98, 0.00, 1.20, 2.90, -0.45, 0.46),
        LeftLowerLeg: makeBox(-0.98, 0.00, 0.22, 1.77, -0.45, 0.46),
        LeftFoot: makeBox(-1.01, 0.02, 0.00, 0.34, -0.50, 0.50),
        RightUpperLeg: makeBox(0.00, 0.98, 1.20, 2.90, -0.45, 0.46),
        RightLowerLeg: makeBox(0.00, 0.98, 0.22, 1.77, -0.45, 0.46),
        RightFoot: makeBox(-0.02, 1.01, 0.00, 0.34, -0.50, 0.50)
    };
    // A jacket-like handle spanning the torso and both arms (3 body regions).
    const jacket = makeBox(-1.5, 1.5, 3.0, 5.0, -0.6, 0.6);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const bodyVertCount = Object.keys(body).length * 8;
        const obj = [
            objFromBoxes(body),
            objFromBoxes({ Handle1: jacket }, bodyVertCount + 1)
        ].join("\n");
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);

        const conversion = await convertAvatar(dir, {
            rig: true,
            splitParts: true,
            bendAccessories: true
        });
        const root = conversion.doc.getRoot();
        const handle = root.listNodes().find((n) => n.getName() === "Handle1");

        assert.ok(handle, "handle node exists");

        // Skinned clothing: bound to the skeleton with JOINTS_0/WEIGHTS_0 and
        // NOT rigidly parented to a single bone.
        assert.ok(handle.getSkin(), "clothing handle is skinned");
        const prim = handle.getMesh().listPrimitives()[0];
        assert.ok(prim.getAttribute("JOINTS_0"), "has JOINTS_0");
        assert.ok(prim.getAttribute("WEIGHTS_0"), "has WEIGHTS_0");

        const parent = handle.getParentNode();
        assert.ok(parent, "has a parent");
        assert.equal(parent.getMesh(), null, "parent is a container, not a bone");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("R15 clothing stays rigid when bendAccessories is off", async () => {
    const body = {
        Head: makeBox(-0.53, 0.53, 4.85, 5.5, -0.55, 0.55),
        UpperTorso: makeBox(-0.91, 0.91, 3.04, 4.97, -0.51, 0.51),
        LowerTorso: makeBox(-0.99, 0.99, 2.64, 3.04, -0.51, 0.51),
        LeftUpperArm: makeBox(-1.91, -0.91, 3.50, 4.91, -0.50, 0.50),
        LeftLowerArm: makeBox(-1.91, -0.91, 2.86, 4.13, -0.50, 0.50),
        LeftHand: makeBox(-1.88, -0.93, 2.56, 2.92, -0.55, 0.55),
        RightUpperArm: makeBox(0.91, 1.91, 3.50, 4.91, -0.50, 0.50),
        RightLowerArm: makeBox(0.91, 1.91, 2.86, 4.13, -0.50, 0.50),
        RightHand: makeBox(0.93, 1.88, 2.56, 2.92, -0.55, 0.55),
        LeftUpperLeg: makeBox(-0.98, 0.00, 1.20, 2.90, -0.45, 0.46),
        LeftLowerLeg: makeBox(-0.98, 0.00, 0.22, 1.77, -0.45, 0.46),
        LeftFoot: makeBox(-1.01, 0.02, 0.00, 0.34, -0.50, 0.50),
        RightUpperLeg: makeBox(0.00, 0.98, 1.20, 2.90, -0.45, 0.46),
        RightLowerLeg: makeBox(0.00, 0.98, 0.22, 1.77, -0.45, 0.46),
        RightFoot: makeBox(-0.02, 1.01, 0.00, 0.34, -0.50, 0.50)
    };
    const jacket = makeBox(-1.5, 1.5, 3.0, 5.0, -0.6, 0.6);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const bodyVertCount = Object.keys(body).length * 8;
        const obj = [
            objFromBoxes(body),
            objFromBoxes({ Handle1: jacket }, bodyVertCount + 1)
        ].join("\n");
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);

        const conversion = await convertAvatar(dir, {
            rig: true,
            splitParts: true,
            bendAccessories: false
        });
        const root = conversion.doc.getRoot();
        const handle = root.listNodes().find((n) => n.getName() === "Handle1");

        assert.ok(handle, "handle node exists");
        // Rigid: no skin, parented to a bone (no JOINTS_0/WEIGHTS_0).
        assert.equal(handle.getSkin(), null, "clothing handle is not skinned");
        const parent = handle.getParentNode();
        assert.ok(parent && !parent.getMesh(), "parent is a bone node");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("tail-like accessory attaches to the hips (R15)", () => {
    const { handleGroup, positions } = handleFrom([
        [0, 4.2, 1.6], [0.2, 4.1, 1.7], [-0.2, 4.3, 1.5]
    ]);

    assert.equal(assignHandleBone(handleGroup, R15_BOXES, positions), "LowerTorso");
});

test("hand accessory stays on the hand", () => {
    const { handleGroup, positions } = handleFrom([
        [1.8, 7.5, 0], [1.9, 7.6, 0.1], [1.7, 7.4, -0.1]
    ]);

    assert.equal(assignHandleBone(handleGroup, R15_BOXES, positions), "RightHand");
});

test("head accessory attaches to the head", () => {
    const { handleGroup, positions } = handleFrom([
        [0, 10, 0], [0.2, 10.1, 0.1], [-0.2, 9.9, -0.1]
    ]);

    assert.equal(assignHandleBone(handleGroup, R15_BOXES, positions), "Head");
});

test("tail-like accessory attaches to the Torso (R6)", () => {
    const r6 = {
        Head: makeBox(-0.5, 0.5, 9, 11, -0.5, 0.5),
        Torso: makeBox(-1, 1, 5, 7, -0.5, 0.5),
        "Left Leg": makeBox(-0.8, -0.1, 2, 5, -0.5, 0.5),
        "Right Leg": makeBox(0.1, 0.8, 2, 5, -0.5, 0.5)
    };
    const { handleGroup, positions } = handleFrom([
        [0, 4.2, 1.6], [0.2, 4.1, 1.7], [-0.2, 4.3, 1.5]
    ]);

    assert.equal(assignHandleBone(handleGroup, r6, positions), "Torso");
});

test("R6 rig adds hand bones at the arm bottom and foot bones at the leg bottom", () => {
    const mapping = {
        Head: "Player6",
        Torso: "Player5",
        "Left Arm": "Player4",
        "Right Arm": "Player3",
        "Left Leg": "Player2",
        "Right Leg": "Player1"
    };
    const boxes = {
        Player6: makeBox(-0.5, 0.5, 10, 11, -0.5, 0.5),
        Player5: makeBox(-1, 1, 6, 9, -0.5, 0.5),
        Player4: makeBox(-1.8, -1.1, 7, 9.5, -0.3, 0.3),
        Player3: makeBox(1.1, 1.8, 7, 9.5, -0.3, 0.3),
        Player2: makeBox(-0.9, -0.1, 2, 6, -0.3, 0.3),
        Player1: makeBox(0.1, 0.9, 2, 6, -0.3, 0.3)
    };

    const joints = computeJoints(mapping, boxes, 0, 0, 0, "R6");
    assert.ok(joints["Left Hand"]);
    assert.ok(joints["Right Hand"]);
    assert.equal(joints["Left LowerArm"], undefined);
    assert.ok(joints["Left Foot"]);
    assert.ok(joints["Right Foot"]);
    assert.equal(joints["Left LowerLeg"], undefined);
    // Feet sit at the bottom of the legs (OBJ Y is up).
    assert.equal(joints["Left Foot"][1], 2);
    assert.equal(joints["Right Foot"][1], 2);

    const { parentOf } = buildParentMap("R6", joints);
    assert.equal(parentOf["Left Foot"], "Left Leg");
    assert.equal(parentOf["Right Foot"], "Right Leg");
});

test("R6 more-joints adds lower arm/leg and foot joints", () => {
    const mapping = {
        Head: "Player6",
        Torso: "Player5",
        "Left Arm": "Player4",
        "Right Arm": "Player3",
        "Left Leg": "Player2",
        "Right Leg": "Player1"
    };
    const boxes = {
        Player6: makeBox(-0.5, 0.5, 10, 11, -0.5, 0.5),
        Player5: makeBox(-1, 1, 6, 9, -0.5, 0.5),
        Player4: makeBox(-1.8, -1.1, 7, 9.5, -0.3, 0.3),
        Player3: makeBox(1.1, 1.8, 7, 9.5, -0.3, 0.3),
        Player2: makeBox(-0.9, -0.1, 2, 6, -0.3, 0.3),
        Player1: makeBox(0.1, 0.9, 2, 6, -0.3, 0.3)
    };

    const joints = computeJoints(mapping, boxes, 0, 0, 0, "R6", true, "standard");
    assert.ok(joints["Left LowerArm"]);
    assert.ok(joints["Right LowerArm"]);
    assert.ok(joints["Left LowerLeg"]);
    assert.ok(joints["Left Foot"]);
    assert.ok(joints["Right Foot"]);
    // Roblox R6 has no Waist joint: RootJoint at the torso center replaces
    // the old synthetic Waist bone.
    assert.equal(joints["Waist"], undefined);
    const { parentOf } = buildParentMap("R6", joints, "standard");
    assert.equal(parentOf["Left Leg"], "Torso");
    assert.equal(parentOf["Right Leg"], "Torso");
});

test("R15 limb meshes blend skin weights across elbows and knees", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        writeR15Avatar(dir);
        const conversion = await convertAvatar(dir, {
            rig: true,
            splitParts: true,
            rigVersion: "standard"
        });
        const root = conversion.doc.getRoot();

        const blendedSeam = (meshName, jointsExpected) => {
            const mesh = root.listMeshes().find((m) => m.getName() === meshName);
            assert.ok(mesh, `mesh ${meshName} not found`);
            const prim = mesh.listPrimitives()[0];
            const weights = prim.getAttribute("WEIGHTS_0");
            const jointsAttr = prim.getAttribute("JOINTS_0");
            assert.ok(weights && jointsAttr, `${meshName} should be skinned`);
            const w = weights.getArray();
            const j = jointsAttr.getArray();
            const node = root.listNodes().find((n) => n.getMesh() === mesh);
            const skinJoints = node.getSkin().listJoints().map((jn) => jn.getName());
            let blended = 0;
            const used = new Set();
            for (let i = 0; i < weights.getCount(); i += 1) {
                const nz = [0, 1, 2, 3].filter((c) => (w[i * 4 + c] || 0) > 0.01);
                if (nz.length >= 2) blended += 1;
                for (const c of nz) used.add(skinJoints[j[i * 4 + c]]);
            }
            assert.ok(blended > 0, `${meshName} has no blended vertices`);
            for (const expected of jointsExpected) {
                assert.ok(used.has(expected), `${meshName} should weight ${expected} (got ${[...used]})`);
            }
        };

        blendedSeam("LeftLowerArm_mesh", ["LeftUpperArm", "LeftLowerArm"]);
        blendedSeam("LeftLowerLeg_mesh", ["LeftUpperLeg", "LeftLowerLeg"]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("subdivision quadruples faces and keeps groups and UVs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
    const obj = [
        "g Torso",
        "v 0 0 0",
        "v 1 0 0",
        "v 0 1 0",
        "vt 0 0",
        "vt 1 0",
        "vt 0 1",
        "vn 0 0 1",
        "f 1/1/1 2/2/1 3/3/1",
        ""
    ].join("\n");

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);
        const parsed = parseObj(path.join(dir, "avatar.obj"));

        assert.equal(parsed.faces.length, 1);
        assert.equal(parsed.groups[0].name, "Torso");

        const refined = subdivideParsed(parsed, 1);

        assert.equal(refined.faces.length, 4);
        assert.equal(refined.groups[0].name, "Torso");
        assert.ok(refined.uvs.length >= 8);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("parseMtl reads opacity from d and Tr", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
    const mtlPath = path.join(dir, "avatar.mtl");

    try {
        fs.writeFileSync(mtlPath, [
            "newmtl opaque",
            "Kd 1 1 1",
            "d 0.25",
            "newmtl inverted",
            "Kd 1 1 1",
            "Tr 0.4",
            ""
        ].join("\n"));

        const materials = parseMtl(mtlPath);
        assert.equal(materials.opaque.opacity, 0.25);
        assert.equal(materials.inverted.opacity, 0.6);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("parseObj supports object groups, ungrouped faces, and negative indices", () => {
    const ungrouped = parseObjString([
        "v 0 0 0",
        "v 1 0 0",
        "v 0 1 0",
        "f -3 -2 -1",
        ""
    ].join("\n"));

    assert.equal(ungrouped.faces.length, 1);
    assert.deepEqual(ungrouped.faces[0].verts, [0, 1, 2]);
    assert.equal(ungrouped.groups[0].name, "Avatar");

    const objectGroup = parseObjString([
        "o Body",
        "v 0 0 0",
        "v 1 0 0",
        "v 0 1 0",
        "f 1 2 3",
        ""
    ].join("\n"));

    assert.equal(objectGroup.groups[0].name, "Body");
});

test("parseObj rejects invalid face indices", () => {
    assert.throws(
        () => parseObjString("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 4\n"),
        /invalid vertex index/
    );
    assert.throws(
        () => parseObjString("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1/9 2/9 3/9\n"),
        /invalid UV index/
    );
});

test("convertAvatar rejects an OBJ without faces", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), "# no faces\n");
        await assert.rejects(
            () => convertAvatar(dir),
            /contains no faces/
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("GLTF materials honour opacity and are double-sided", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
    const obj = [
        "g Torso",
        "v 0 0 0",
        "v 1 0 0",
        "v 0 1 0",
        "usemtl cloth",
        "f 1 2 3",
        ""
    ].join("\n");
    const mtl = "newmtl cloth\nKd 0.2 0.3 0.4\nd 0.5\n";

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);
        fs.writeFileSync(path.join(dir, "avatar.mtl"), mtl);

        const conversion = await convertAvatar(dir, { splitParts: true });
        const material = conversion.doc.getRoot().listMaterials()[0];

        assert.equal(material.getDoubleSided(), true);
        assert.equal(material.getAlphaMode(), "BLEND");
        assert.equal(material.getBaseColorFactor()[3], 0.5);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("subdivision shares midpoints across adjacent faces", () => {
    const parsed = parseObjString([
        "g Torso",
        "v 0 0 0",
        "v 1 0 0",
        "v 0 1 0",
        "v 1 1 0",
        "f 1 2 3",
        "f 2 4 3",
        ""
    ].join("\n"));

    assert.equal(parsed.faces.length, 2);

    const refined = subdivideParsed(parsed, 1);

    assert.equal(refined.faces.length, 8);
    // 4 original vertices + 5 unique edge midpoints (one edge is shared).
    assert.equal(refined.positions.length / 3, 9);
});

test("mixed named and Player groups keep named parts and map safe leftovers", () => {
    const boxes = {
        Head: makeBox(-0.5, 0.5, 9, 11, -0.5, 0.5),
        UpperTorso: makeBox(-1, 1, 7, 9, -0.5, 0.5),
        LowerTorso: makeBox(-1, 1, 5, 7, -0.5, 0.5),
        LeftUpperArm: makeBox(-2, -1.2, 7, 9, -0.3, 0.3),
        RightUpperArm: makeBox(1.2, 2, 7, 9, -0.3, 0.3),
        LeftLowerArm: makeBox(-2, -1.5, 5, 7, -0.3, 0.3),
        RightLowerArm: makeBox(1.5, 2, 5, 7, -0.3, 0.3),
        LeftUpperLeg: makeBox(-0.8, -0.1, 2, 5, -0.3, 0.3),
        RightUpperLeg: makeBox(0.1, 0.8, 2, 5, -0.3, 0.3),
        LeftLowerLeg: makeBox(-0.8, -0.1, 0.5, 2, -0.3, 0.3),
        RightLowerLeg: makeBox(0.1, 0.8, 0.5, 2, -0.3, 0.3),
        LeftFoot: makeBox(-0.8, -0.1, 0, 0.5, -0.3, 0.3),
        RightFoot: makeBox(0.1, 0.8, 0, 0.5, -0.3, 0.3),
        Player12: makeBox(0.1, 0.8, 0, 0.3, -0.3, 0.3),
        Player15: makeBox(-0.8, -0.1, 0, 0.3, -0.3, 0.3),
        Player20: makeBox(1.5, 1.8, 4.5, 5, -0.3, 0.3)
    };
    const groups = Object.keys(boxes).map((name) => ({ name }));

    const { partMapping, extraGroupParts } = resolvePartMapping(groups, boxes, "R15");

    assert.equal(partMapping.Head, "Head");
    assert.equal(partMapping.UpperTorso, "UpperTorso");
    assert.equal(partMapping.RightFoot, "RightFoot");
    assert.equal(partMapping.RightHand, "Player20");
    assert.equal(partMapping.LeftHand, undefined);
    assert.equal(extraGroupParts.Player12, "RightFoot");
    assert.equal(extraGroupParts.Player15, "LeftFoot");
});

test("getPartInfo keeps handles typed as handles after attachment mapping", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
    const boxes = {
        Head: makeBox(-0.5, 0.5, 9, 11, -0.5, 0.5),
        UpperTorso: makeBox(-1, 1, 7, 9, -0.5, 0.5),
        LowerTorso: makeBox(-1, 1, 5, 7, -0.5, 0.5),
        LeftUpperArm: makeBox(-2, -1.2, 7, 9, -0.3, 0.3),
        RightUpperArm: makeBox(1.2, 2, 7, 9, -0.3, 0.3),
        LeftLowerArm: makeBox(-2, -1.5, 5, 7, -0.3, 0.3),
        RightLowerArm: makeBox(1.5, 2, 5, 7, -0.3, 0.3),
        LeftUpperLeg: makeBox(-0.8, -0.1, 2, 5, -0.3, 0.3),
        RightUpperLeg: makeBox(0.1, 0.8, 2, 5, -0.3, 0.3),
        LeftLowerLeg: makeBox(-0.8, -0.1, 0.5, 2, -0.3, 0.3),
        RightLowerLeg: makeBox(0.1, 0.8, 0.5, 2, -0.3, 0.3),
        LeftFoot: makeBox(-0.8, -0.1, 0, 0.5, -0.3, 0.3),
        RightFoot: makeBox(0.1, 0.8, 0, 0.5, -0.3, 0.3),
        Handle1: makeBox(-0.2, 0.2, 10.5, 11.2, -0.2, 0.2)
    };

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), objFromBoxes(boxes));
        const info = getPartInfo(dir);
        const handle = info.groups.find((group) => group.name === "Handle1");

        assert.ok(handle);
        assert.equal(handle.type, "handle");
        assert.equal(handle.part, "Head");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("splitHandleGroups separates disconnected accessories by body part", () => {
    const left = makeBox(-2.2, -1.1, 7, 9, -0.3, 0.3);
    const right = makeBox(1.1, 2.2, 7, 9, -0.3, 0.3);
    const obj = [
        objFromBoxes({ Handle1: left }),
        objFromBoxes({ Handle1: right }, 9)
    ].join("\n");

    const parsed = parseObjString(obj);
    assert.equal(parsed.groups.length, 1);
    assert.equal(parsed.groups[0].name, "Handle1");

    const playerBoxes = {
        LeftUpperArm: makeBox(-2, -1.2, 7, 9, -0.3, 0.3),
        RightUpperArm: makeBox(1.2, 2, 7, 9, -0.3, 0.3)
    };

    assert.equal(splitHandleGroups(parsed, playerBoxes), true);
    assert.equal(parsed.groups.length, 2);

    const parts = parsed.groups.map((group) => group.splitPart).sort();
    assert.deepEqual(parts, ["LeftUpperArm", "RightUpperArm"]);
    assert.ok(parsed.groups.every((group) => group.baseName === "Handle1"));
});

function handleMeshNodes(root) {
    return root.listNodes().filter(
        (node) => /^Handle/i.test(node.getName()) && node.getMesh()
    );
}

function triangleCount(nodes) {
    let total = 0;

    for (const node of nodes) {
        for (const primitive of node.getMesh().listPrimitives()) {
            total += primitive.getIndices().getCount() / 3;
        }
    }

    return total;
}


function writeHandlePieces(dir, pieceOptions, body = r15Body()) {
    const bodyVertCount = Object.keys(body).length * 8;
    const parts = [objFromBoxes(body)];
    let vOffset = bodyVertCount + 1;
    let vtOffset = 1;
    let vnOffset = 1;
    let faceCount = 0;

    for (const options of pieceOptions) {
        const grid = objGrid({
            ...options,
            vOffset,
            vtOffset,
            vnOffset
        });
        parts.push(grid.text);
        vOffset += grid.vertexCount;
        vtOffset += grid.vertexCount;
        vnOffset += 1;
        faceCount += grid.faceCount;
    }

    fs.writeFileSync(path.join(dir, "avatar.obj"), parts.join("\n"));
    fs.writeFileSync(path.join(dir, "avatar.mtl"), CLOTH_MTL);
    return { faceCount };
}

const SLEEVE_LEFT = { x0: -1.91, x1: -0.91, y0: 3.2, y1: 4.8, z: 0.52, cols: 10 };
const SLEEVE_RIGHT = { x0: 0.91, x1: 1.91, y0: 3.2, y1: 4.8, z: 0.52, cols: 10 };

test("spatially separate accessory islands become one object per side", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const { faceCount } = writeHandlePieces(dir, [SLEEVE_LEFT, SLEEVE_RIGHT]);
        const info = getPartInfo(dir);
        const handles = info.groups.filter((group) => group.type === "handle");

        assert.equal(handles.length, 2);
        assert.equal(
            handles.reduce((sum, group) => sum + group.faces, 0),
            faceCount
        );
        assert.ok(
            handles.every((group) => /Arm|Hand/.test(group.part)),
            `parts=${handles.map((group) => group.part)}`
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("separate sleeve objects keep UVs, normals, materials and triangles", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const { faceCount } = writeHandlePieces(dir, [SLEEVE_LEFT, SLEEVE_RIGHT]);
        const conversion = await convertAvatar(dir, { rig: true, splitParts: true });
        const nodes = handleMeshNodes(conversion.doc.getRoot());

        assert.equal(nodes.length, 2);
        assert.equal(triangleCount(nodes), faceCount);

        for (const node of nodes) {
            for (const primitive of node.getMesh().listPrimitives()) {
                assert.ok(primitive.getAttribute("POSITION"));
                assert.ok(primitive.getAttribute("NORMAL"));
                assert.ok(primitive.getAttribute("TEXCOORD_0"));
                assert.equal(primitive.getMaterial().getName(), "cloth");
            }
            assert.equal(node.getSkin(), null);
            assert.ok(node.getParentNode() && !node.getParentNode().getMesh());
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("overlapping accessory panels stay one object on the hips", () => {
    const body = r15Body();
    const leftPanel = makeBox(-1.0, 0.2, 1.0, 2.9, -0.4, 0.4);
    const rightPanel = makeBox(-0.2, 1.0, 1.0, 2.9, -0.4, 0.4);

    const obj = [
        objFromBoxes({ Handle1: leftPanel }),
        objFromBoxes({ Handle1: rightPanel }, 9)
    ].join("\n");

    const parsed = parseObjString(obj);
    assert.equal(splitHandleGroups(parsed, body), false);
    assert.equal(parsed.groups.length, 1);
    assert.equal(parsed.groups[0].name, "Handle1");
});

test("a connected single-surface garment stays whole by default", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const { handle } = writeR15Avatar(dir, {
            x0: -1.91, x1: 1.91, y0: 3.2, y1: 4.8, z: 0.52, cols: 24
        });

        const info = getPartInfo(dir);
        const handles = info.groups.filter((group) => group.type === "handle");

        assert.equal(handles.length, 1);
        assert.equal(handles[0].name, "Handle1");
        assert.equal(handles[0].faces, handle.faceCount);
        assert.equal(info.segmentation.groups, 0);

        const conversion = await convertAvatar(dir, { rig: true, splitParts: true });
        const nodes = handleMeshNodes(conversion.doc.getRoot());

        assert.equal(nodes.length, 1);
        assert.equal(triangleCount(nodes), handle.faceCount);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("connected surface segmentation remains available as an opt-in", () => {
    const body = r15Body();
    const bodyVertCount = Object.keys(body).length * 8;
    const jacket = objGrid({
        x0: -1.91, x1: 1.91, y0: 3.2, y1: 4.8, z: 0.52, cols: 24,
        vOffset: bodyVertCount + 1
    });

    const parsed = parseObjString([objFromBoxes(body), jacket.text].join("\n"));
    assert.equal(
        splitHandleGroups(parsed, body, { segmentConnected: true }),
        true
    );

    const parts = parsed.groups
        .filter((group) => /^Handle/i.test(group.name))
        .map((group) => group.splitPart)
        .filter(Boolean)
        .sort();

    assert.deepEqual(parts, ["LeftUpperArm", "RightUpperArm", "UpperTorso"]);
});

test("connected layered clothing stays one export node", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const { handle } = writeR15Avatar(dir, {
            x0: -1.91, x1: 1.91, y0: 3.2, y1: 4.8, z: 0.52, cols: 24
        });

        const conversion = await convertAvatar(dir, {
            rig: true,
            splitParts: true,
            bendAccessories: true
        });
        const nodes = handleMeshNodes(conversion.doc.getRoot());

        assert.equal(nodes.length, 1);
        assert.equal(triangleCount(nodes), handle.faceCount);
        const primitive = nodes[0].getMesh().listPrimitives()[0];
        assert.ok(primitive.getAttribute("TEXCOORD_0"));
        assert.ok(primitive.getAttribute("NORMAL"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("custom body proportions still split spatially separate sleeves", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const body = r15Body();
        const shift = 0.6;
        for (const name of ["LeftUpperArm", "LeftLowerArm", "LeftHand"]) {
            const box = body[name];
            body[name] = makeBox(
                box.xmin - shift, box.xmax - shift,
                box.ymin, box.ymax, box.zmin, box.zmax
            );
        }

        const { faceCount } = writeHandlePieces(dir, [
            { ...SLEEVE_LEFT, x0: -2.51, x1: -1.51 },
            SLEEVE_RIGHT
        ], body);

        const info = getPartInfo(dir);
        const handles = info.groups.filter((group) => group.type === "handle");
        const parts = handles.map((group) => group.part);

        assert.equal(handles.length, 2);
        assert.ok(parts.includes("LeftUpperArm") || parts.includes("LeftLowerArm"));
        assert.ok(parts.includes("RightUpperArm") || parts.includes("RightLowerArm"));
        assert.equal(
            handles.reduce((sum, group) => sum + group.faces, 0),
            faceCount
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("missing body parts do not break spatial sleeve splitting", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const body = r15Body();
        delete body.LeftLowerArm;

        const { faceCount } = writeHandlePieces(dir, [
            { ...SLEEVE_LEFT, y0: 2.6, rows: 2 },
            SLEEVE_RIGHT
        ], body);

        const info = getPartInfo(dir);
        const handles = info.groups.filter((group) => group.type === "handle");

        assert.equal(handles.length, 2);
        assert.equal(
            handles.reduce((sum, group) => sum + group.faces, 0),
            faceCount
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("FBX exports spatially separate sleeves as two objects", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const { faceCount } = writeHandlePieces(dir, [SLEEVE_LEFT, SLEEVE_RIGHT]);

        const fbx = await buildFbx({
            objText: fs.readFileSync(path.join(dir, "avatar.obj"), "utf8"),
            mtlText: fs.readFileSync(path.join(dir, "avatar.mtl"), "utf8"),
            assetDir: dir,
            rig: true,
            splitParts: true,
            groupName: "Avatar"
        });

        const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
        const scene = new FBXLoader().parse(
            fbx.buffer.slice(fbx.byteOffset, fbx.byteOffset + fbx.byteLength),
            ""
        );

        const names = [];
        let triangles = 0;

        scene.traverse((object) => {
            if (!object.isMesh || !/^Handle/i.test(object.name)) return;
            names.push(object.name);
            const geometry = object.geometry;
            triangles += (geometry.index
                ? geometry.index.count
                : geometry.attributes.position.count) / 3;
            assert.ok(geometry.attributes.uv);
            assert.ok(geometry.attributes.normal);
        });

        assert.equal(names.length, 2);
        assert.equal(new Set(names).size, 2);
        assert.equal(triangles, faceCount);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a separate island and a connected garment split as two objects", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const body = r15Body();
        const bodyVertCount = Object.keys(body).length * 8;
        const hat = makeBox(-0.4, 0.4, 5.5, 5.9, -0.4, 0.4);

        const hatObj = objFromBoxes({ Handle1: hat }, bodyVertCount + 1);
        const jacket = objGrid({
            x0: -1.91, x1: 1.91, y0: 3.2, y1: 4.8, z: 0.52, cols: 24,
            vOffset: bodyVertCount + 9
        });

        fs.writeFileSync(
            path.join(dir, "avatar.obj"),
            [objFromBoxes(body), hatObj, jacket.text].join("\n")
        );
        fs.writeFileSync(path.join(dir, "avatar.mtl"), CLOTH_MTL);

        const info = getPartInfo(dir);
        const handles = info.groups.filter((group) => group.type === "handle");
        const names = handles.map((group) => group.name);

        assert.equal(handles.length, 2);
        assert.equal(new Set(names).size, 2);
        assert.ok(names.includes("Handle1_Head"));
        assert.ok(names.includes("Handle1_UpperTorso"));
        assert.equal(
            handles.reduce((sum, group) => sum + group.faces, 0),
            12 + jacket.faceCount
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("irregular connected geometry is preserved without fragmentation", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const { handle } = writeR15Avatar(dir, {
            x0: -1.91, x1: 1.91, y0: 3.2, y1: 4.8, z: 0.52,
            cols: 24, rows: 3, wobble: 0.05
        });

        const info = getPartInfo(dir);
        const handles = info.groups.filter((group) => group.type === "handle");

        assert.equal(handles.length, 1);
        assert.equal(handles[0].faces, handle.faceCount);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a full-body outfit splits into per-body-part objects", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const body = r15Body();
        const pieces = [
            makeBox(-0.90, 0.90, 3.10, 4.90, -0.55, 0.55),
            makeBox(-1.90, -0.95, 3.50, 4.80, -0.52, 0.52),
            makeBox(0.95, 1.90, 3.50, 4.80, -0.52, 0.52),
            makeBox(-0.95, -0.05, 1.20, 2.85, -0.50, 0.50),
            makeBox(0.05, 0.95, 1.20, 2.85, -0.50, 0.50)
        ];

        let offset = Object.keys(body).length * 8 + 1;
        const chunks = [objFromBoxes(body)];

        for (const piece of pieces) {
            chunks.push(objFromBoxes({ Handle1: piece }, offset));
            offset += 8;
        }

        fs.writeFileSync(path.join(dir, "avatar.obj"), chunks.join("\n"));

        const info = getPartInfo(dir);
        const handles = info.groups.filter((group) => group.type === "handle");
        const parts = handles.map((group) => group.part).sort();

        assert.deepEqual(parts, [
            "LeftUpperArm",
            "LeftUpperLeg",
            "RightUpperArm",
            "RightUpperLeg",
            "UpperTorso"
        ]);
        assert.equal(handles.length, 5);
        assert.equal(
            handles.reduce((sum, group) => sum + group.faces, 0),
            pieces.length * 12
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function objBoxWithMaterial(name, box, startIndex, flipped) {
    const lines = [`usemtl ${name}Mtl`, `g ${name}`];
    const corners = [
        [box.xmin, box.ymin, box.zmin], [box.xmax, box.ymin, box.zmin],
        [box.xmax, box.ymax, box.zmin], [box.xmin, box.ymax, box.zmin],
        [box.xmin, box.ymin, box.zmax], [box.xmax, box.ymin, box.zmax],
        [box.xmax, box.ymax, box.zmax], [box.xmin, box.ymax, box.zmax]
    ];
    for (const corner of corners) lines.push(`v ${corner.join(" ")}`);

    const faces = [
        [1, 2, 3], [1, 3, 4], [5, 6, 7], [5, 7, 8],
        [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6],
        [3, 4, 8], [3, 8, 7], [4, 1, 5], [4, 5, 8]
    ];

    for (const face of faces) {
        const order = flipped ? face.slice().reverse() : face;
        lines.push(`f ${order.map((index) => index + startIndex - 1).join(" ")}`);
    }

    return lines.join("\n");
}

test("inverted-normal accessories keep single-sided materials in export", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const body = r15Body();
        const bodyVertCount = Object.keys(body).length * 8;
        const hat = makeBox(-0.4, 0.4, 5.5, 5.9, -0.4, 0.4);
        const outline = makeBox(-0.9, 0.9, 3.1, 4.8, -0.55, 0.55);

        fs.writeFileSync(
            path.join(dir, "avatar.obj"),
            [
                objFromBoxes(body),
                objBoxWithMaterial("Handle1", hat, bodyVertCount + 1, false),
                objBoxWithMaterial("Handle2", outline, bodyVertCount + 9, true)
            ].join("\n")
        );
        fs.writeFileSync(
            path.join(dir, "avatar.mtl"),
            "newmtl Handle1Mtl\nKd 1 1 1\nnewmtl Handle2Mtl\nKd 1 1 1\n"
        );

        const conversion = await convertAvatar(dir, { rig: true, splitParts: true });
        const materials = conversion.doc.getRoot().listMaterials();
        const byName = (name) => materials.find((material) => material.getName() === name);

        assert.equal(byName("Handle1Mtl").getDoubleSided(), true);
        assert.equal(byName("Handle2Mtl").getDoubleSided(), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("OBJ byte, vertex, and face limits are enforced", () => {
    const { assertObjTextLimits } = require("../auto-rig");

    const text = "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n";

    assert.throws(
        () => assertObjTextLimits(text, { maxBytes: 4, maxVertices: 10, maxFaces: 10 }),
        (error) => error.code === "EOBJTOOLARGE"
    );
    assert.throws(
        () => assertObjTextLimits(text, { maxBytes: 1000, maxVertices: 2, maxFaces: 10 }),
        (error) => error.code === "EOBJTOOLARGE"
    );
    assert.throws(
        () => assertObjTextLimits(text, { maxBytes: 1000, maxVertices: 10, maxFaces: 0 }),
        (error) => error.code === "EOBJTOOLARGE"
    );
    assert.doesNotThrow(() => assertObjTextLimits(text, {
        maxBytes: 1000,
        maxVertices: 10,
        maxFaces: 10
    }));
});

test("OBJ face limit counts triangulated quads and n-gons", () => {
    const { assertObjTextLimits } = require("../auto-rig");
    const quad = [
        "v 0 0 0",
        "v 1 0 0",
        "v 1 1 0",
        "v 0 1 0",
        "f 1 2 3 4",
        ""
    ].join("\n");
    const ngon = [
        "v 0 0 0",
        "v 1 0 0",
        "v 1 1 0",
        "v 0 1 0",
        "v -1 1 0",
        "f 1 2 3 4 5",
        ""
    ].join("\n");

    // A quad emits 2 triangles even though it is one `f` line.
    assert.throws(
        () => parseObjString(quad, { maxBytes: 1000, maxVertices: 10, maxFaces: 1 }),
        (error) => error.code === "EOBJTOOLARGE"
    );
    assert.doesNotThrow(() => parseObjString(quad, {
        maxBytes: 1000,
        maxVertices: 10,
        maxFaces: 2
    }));
    assert.throws(
        () => assertObjTextLimits(quad, { maxBytes: 1000, maxVertices: 10, maxFaces: 1 }),
        (error) => error.code === "EOBJTOOLARGE"
    );

    // An n-gon emits n - 2 triangles.
    assert.throws(
        () => parseObjString(ngon, { maxBytes: 1000, maxVertices: 10, maxFaces: 2 }),
        (error) => error.code === "EOBJTOOLARGE"
    );
    assert.doesNotThrow(() => parseObjString(ngon, {
        maxBytes: 1000,
        maxVertices: 10,
        maxFaces: 3
    }));
    assert.throws(
        () => assertObjTextLimits(ngon, { maxBytes: 1000, maxVertices: 10, maxFaces: 2 }),
        (error) => error.code === "EOBJTOOLARGE"
    );
});

test("generated GLB rig produces valid skin weights and intact bone hierarchy", async () => {
    const body = {
        Head: makeBox(-0.53, 0.53, 4.85, 5.5, -0.55, 0.55),
        UpperTorso: makeBox(-0.91, 0.91, 3.04, 4.97, -0.51, 0.51),
        LowerTorso: makeBox(-0.99, 0.99, 2.64, 3.04, -0.51, 0.51),
        LeftUpperArm: makeBox(-1.91, -0.91, 3.50, 4.91, -0.50, 0.50),
        LeftLowerArm: makeBox(-1.91, -0.91, 2.86, 4.13, -0.50, 0.50),
        LeftHand: makeBox(-1.88, -0.93, 2.56, 2.92, -0.55, 0.55),
        RightUpperArm: makeBox(0.91, 1.91, 3.50, 4.91, -0.50, 0.50),
        RightLowerArm: makeBox(0.91, 1.91, 2.86, 4.13, -0.50, 0.50),
        RightHand: makeBox(0.93, 1.88, 2.56, 2.92, -0.55, 0.55),
        LeftUpperLeg: makeBox(-0.98, 0.00, 1.20, 2.90, -0.45, 0.46),
        LeftLowerLeg: makeBox(-0.98, 0.00, 0.22, 1.77, -0.45, 0.46),
        LeftFoot: makeBox(-1.01, 0.02, 0.00, 0.34, -0.50, 0.50),
        RightUpperLeg: makeBox(0.00, 0.98, 1.20, 2.90, -0.45, 0.46),
        RightLowerLeg: makeBox(0.00, 0.98, 0.22, 1.77, -0.45, 0.46),
        RightFoot: makeBox(0.00, 0.98, 1.20, 2.90, -0.45, 0.46)
    };
    const jacket = makeBox(-1.5, 1.5, 3.0, 5.0, -0.6, 0.6);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        const obj = [
            objFromBoxes(body),
            objFromBoxes({ Handle1: jacket }, Object.keys(body).length * 8 + 1)
        ].join("\n");
        fs.writeFileSync(path.join(dir, "avatar.obj"), obj);

        const conversion = await convertAvatar(dir, {
            rig: true,
            splitParts: true,
            bendAccessories: true
        });
        const root = conversion.doc.getRoot();
        const scene = root.listScenes()[0];
        assert.ok(scene, "rigged export should have a scene");

        const nodes = [];
        scene.traverse((node) => nodes.push(node));

        for (const node of nodes) {
            const parent = node.getParentNode();
            assert.ok(!(parent && parent === node), "no node should be its own parent");

            const chain = new Set();
            let current = parent;
            let hops = 0;
            while (current) {
                assert.ok(!chain.has(current), "bone parent chain must not contain a cycle");
                chain.add(current);
                current = current.getParentNode();
                hops += 1;
                if (hops > nodes.length + 1) {
                    break;
                }
            }
        }

        const skinned = [];
        for (const node of nodes) {
            const skin = node.getSkin ? node.getSkin() : null;
            if (skin) {
                skinned.push({ node, skin });
            }
        }
        assert.ok(skinned.length > 0, "rigged export should contain skinned geometry");

        for (const { node, skin } of skinned) {
            const joints = skin.listJoints();
            assert.ok(joints.length > 0, "skin should list at least one joint");
            const inverseBindMatrices = skin.getInverseBindMatrices();
            assert.ok(inverseBindMatrices, "skin should have inverse bind matrices");

            const mesh = node.getMesh();
            assert.ok(mesh, "skinned node should own a mesh");
            const prim = mesh.listPrimitives()[0];
            const jointsAccessor = prim.getAttribute("JOINTS_0");
            const weightsAccessor = prim.getAttribute("WEIGHTS_0");
            const positionsAccessor = prim.getAttribute("POSITION");
            assert.ok(jointsAccessor, "skinned primitive should have JOINTS_0");
            assert.ok(weightsAccessor, "skinned primitive should have WEIGHTS_0");
            assert.ok(positionsAccessor, "skinned primitive should have POSITION");
            assert.equal(jointsAccessor.getCount(), weightsAccessor.getCount());
            assert.equal(jointsAccessor.getCount(), positionsAccessor.getCount());

            const jointValues = jointsAccessor.getArray();
            const weightValues = weightsAccessor.getArray();
            const vertexCount = positionsAccessor.getCount();

            for (let i = 0; i < vertexCount; i += 1) {
                const base = i * 4;
                for (let j = 0; j < 4; j += 1) {
                    const jointIndex = Number(jointValues[base + j]);
                    assert.ok(
                        Number.isInteger(jointIndex) && jointIndex >= 0 && jointIndex < joints.length,
                        `skin joint index resolves: ${jointIndex}`
                    );
                }
            }

            for (let i = 0; i < vertexCount; i += 1) {
                const base = i * 4;
                let sum = 0;
                for (let j = 0; j < 4; j += 1) {
                    const weight = Number(weightValues[base + j]);
                    assert.ok(Number.isFinite(weight), "skin weight must be finite");
                    assert.ok(weight >= 0, "skin weight must be non-negative");
                    sum += weight;
                }
                assert.ok(Math.abs(sum - 1) <= 1e-3, `skin weights should sum to 1: ${sum}`);
            }
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("materials sharing an image embed a single texture", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
    const png = new PNG({ width: 2, height: 2 });
    png.data.fill(128);

    const obj = [
        "mtllib avatar.mtl",
        "v 0 0 0",
        "v 1 0 0",
        "v 0 1 0",
        "vt 0 0",
        "vt 1 0",
        "vt 0 1",
        "vn 0 0 1",
        "usemtl clothA",
        "g Head",
        "f 1/1/1 2/2/1 3/3/1",
        "usemtl clothB",
        "g Torso",
        "f 1/1/1 2/2/1 3/3/1",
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

        const { doc } = await convertAvatar(dir, { splitParts: true });
        const textures = doc.getRoot().listTextures();

        assert.equal(textures.length, 1, "identical images must share one texture");

        const materials = doc.getRoot().listMaterials();
        assert.equal(materials.length, 2, "both materials must remain independent");
        assert.equal(materials[0].getBaseColorTexture(), textures[0]);
        assert.equal(materials[1].getBaseColorTexture(), textures[0]);
        assert.notEqual(
            materials[0].getBaseColorFactor(),
            materials[1].getBaseColorFactor(),
            "material properties must not be merged"
        );

        // The serialized GLB must contain exactly one image and one texture.
        const glb = Buffer.from(await new NodeIO().writeBinary(doc));
        const jsonLength = glb.readUInt32LE(12);
        const json = JSON.parse(glb.toString("utf8", 20, 20 + jsonLength));

        assert.equal(json.images.length, 1, "GLB must embed one image");
        assert.equal(json.textures.length, 1, "GLB must declare one texture");
        assert.equal(json.materials.length, 2, "GLB must keep both materials");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ---- Layered-clothing metadata gate (GLB/glTF share convertAvatar) ----

function writeAvatarMeta(dir, assets, playerAvatarType = "R15") {
    fs.writeFileSync(
        path.join(dir, "avatar.json"),
        JSON.stringify({ userId: "1", playerAvatarType, assets })
    );
}

const RIGID_ONLY_ASSETS = [{ assetType: { id: 8, name: "Hat" } }];
const LAYERED_ASSETS = [{ assetType: { id: 68, name: "SweaterAccessory" } }];
const MIXED_ASSETS = [
    { assetType: { id: 8, name: "Hat" } },
    { assetType: { id: 68, name: "SweaterAccessory" } }
];

// A connected panel spanning the torso and both arms: geometrically this looks
// like multi-region clothing, so it is the case the metadata gate must control.
const MULTI_REGION_GRID = { x0: -1.91, x1: 1.91, y0: 3.2, y1: 4.8, z: 0.0, cols: 24 };

function handlePrimitives(doc) {
    const primitives = [];
    for (const node of handleMeshNodes(doc.getRoot())) {
        for (const primitive of node.getMesh().listPrimitives()) {
            primitives.push(primitive);
        }
    }
    return primitives;
}

function bodyPrimitive(doc) {
    const node = doc
        .getRoot()
        .listNodes()
        .find((candidate) => candidate.getMesh() && !/^handle/i.test(candidate.getName()));
    return node ? node.getMesh().listPrimitives()[0] : null;
}

async function convertR15(dir) {
    return convertAvatar(dir, {
        rig: true,
        splitParts: true,
        bendAccessories: true
    });
}

test("rigid-only R15 metadata keeps every handle rigid", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        writeR15Avatar(dir, MULTI_REGION_GRID);
        writeAvatarMeta(dir, RIGID_ONLY_ASSETS);

        const { doc } = await convertR15(dir);
        const handles = handlePrimitives(doc);

        assert.ok(handles.length > 0, "expected at least one handle primitive");
        for (const primitive of handles) {
            assert.ok(
                !primitive.getAttribute("JOINTS_0"),
                "rigid-only metadata must not skin handles"
            );
        }

        // Body-part skinning is unaffected.
        const body = bodyPrimitive(doc);
        assert.ok(body, "expected a body primitive");
        assert.ok(body.getAttribute("JOINTS_0"), "body parts must stay skinned");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("layered R15 metadata keeps geometric clothing skinning", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        writeR15Avatar(dir, MULTI_REGION_GRID);
        writeAvatarMeta(dir, LAYERED_ASSETS);

        const { doc } = await convertR15(dir);
        const handles = handlePrimitives(doc);

        assert.ok(handles.length > 0);
        assert.ok(
            handles.some((primitive) => primitive.getAttribute("JOINTS_0")),
            "layered metadata must preserve geometric skinning"
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("mixed R15 metadata keeps existing geometric behavior", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        writeR15Avatar(dir, MULTI_REGION_GRID);
        writeAvatarMeta(dir, MIXED_ASSETS);

        const { doc } = await convertR15(dir);
        const handles = handlePrimitives(doc);

        // Residual risk: with layered assets present the geometric heuristic
        // still runs, so a rigid multi-region handle can be skinned.
        assert.ok(handles.length > 0);
        assert.ok(handles.some((primitive) => primitive.getAttribute("JOINTS_0")));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("rigid multi-region accessory stays rigid with rigid-only metadata", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        writeR15Avatar(dir, MULTI_REGION_GRID);
        writeAvatarMeta(dir, RIGID_ONLY_ASSETS);

        const { doc } = await convertR15(dir);

        assert.equal(handlePrimitives(doc).length, 1);
        assert.ok(!handlePrimitives(doc)[0].getAttribute("JOINTS_0"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("missing avatar.json preserves the geometric fallback", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        writeR15Avatar(dir, MULTI_REGION_GRID);

        const { doc } = await convertR15(dir);

        assert.ok(
            handlePrimitives(doc).some((primitive) => primitive.getAttribute("JOINTS_0")),
            "missing metadata must keep the previous geometric behavior"
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("empty assets preserve the geometric fallback", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        writeR15Avatar(dir, MULTI_REGION_GRID);
        writeAvatarMeta(dir, []);

        const { doc } = await convertR15(dir);

        assert.ok(handlePrimitives(doc).some((primitive) => primitive.getAttribute("JOINTS_0")));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("unknown asset type preserves the geometric fallback", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        writeR15Avatar(dir, MULTI_REGION_GRID);
        writeAvatarMeta(dir, [{ assetType: { id: 999, name: "FutureType" } }]);

        const { doc } = await convertR15(dir);

        assert.ok(handlePrimitives(doc).some((primitive) => primitive.getAttribute("JOINTS_0")));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("thin layered ids 76/77 preserve the geometric fallback", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        writeR15Avatar(dir, MULTI_REGION_GRID);
        writeAvatarMeta(dir, [{ assetType: { id: 76, name: "EyebrowAccessory" } }]);

        const { doc } = await convertR15(dir);

        assert.ok(handlePrimitives(doc).some((primitive) => primitive.getAttribute("JOINTS_0")));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("R6 layered metadata never skins accessories", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));
    const r6 = {
        Head: makeBox(-0.5, 0.5, 9, 11, -0.5, 0.5),
        Torso: makeBox(-1, 1, 5, 9, -0.5, 0.5),
        "Left Arm": makeBox(-2, -1.2, 6, 9, -0.3, 0.3),
        "Right Arm": makeBox(1.2, 2, 6, 9, -0.3, 0.3),
        "Left Leg": makeBox(-0.8, -0.1, 0.5, 5, -0.3, 0.3),
        "Right Leg": makeBox(0.1, 0.8, 0.5, 5, -0.3, 0.3),
        Handle1: makeBox(-1.5, 1.5, 6, 8, -0.4, 0.4)
    };

    try {
        fs.writeFileSync(path.join(dir, "avatar.obj"), objFromBoxes(r6));
        fs.writeFileSync(path.join(dir, "avatar.mtl"), CLOTH_MTL);
        writeAvatarMeta(dir, LAYERED_ASSETS, "R6");

        const { doc } = await convertR15(dir);

        assert.ok(handlePrimitives(doc).length > 0);
        for (const primitive of handlePrimitives(doc)) {
            assert.ok(!primitive.getAttribute("JOINTS_0"));
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("conversion budget reduces level 4 to 3 above the output-face budget", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aae-test-"));

    try {
        // 60 * 32 * 2 = 3,840 grid faces + 14 body boxes * 12 = 168 subdividable
        // body faces (the head is excluded) = 4,008 subdividable faces.
        // Level 4 would be 1,026,048 > 500,000 budget, so it must drop to 3
        // (4,008 * 64 = 256,512 <= budget).
        writeR15Avatar(dir, {
            group: "UpperTorso",
            x0: -1.9, x1: 1.9, y0: 3.2, y1: 4.8, z: 0,
            cols: 60, rows: 32
        });
        writeAvatarMeta(dir, RIGID_ONLY_ASSETS);

        const { doc: four } = await convertAvatar(dir, {
            rig: true, splitParts: true, subdivision: 4
        });
        const { doc: three } = await convertAvatar(dir, {
            rig: true, splitParts: true, subdivision: 3
        });

        const triangles = (doc) => {
            let total = 0;
            for (const mesh of doc.getRoot().listMeshes()) {
                for (const primitive of mesh.listPrimitives()) {
                    const indices = primitive.getIndices();
                    if (indices) total += indices.getCount() / 3;
                }
            }
            return total;
        };

        const fourTris = triangles(four);
        const threeTris = triangles(three);

        assert.ok(fourTris <= 500_000, `level 4 output ${fourTris} exceeds budget`);
        assert.equal(
            fourTris,
            threeTris,
            "level 4 must be reduced to level 3 above the budget"
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
