"use strict";

// Generates stage1.rbxm (tiny binary Roblox model fixture) with uncompressed,
// LZ4-compressed, and Zstd-compressed chunks. Run with:
//   node backend/test/fixtures/build-stage1-rbxm.js

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const MAGIC = Buffer.from([
    0x3c, 0x72, 0x6f, 0x62, 0x6c, 0x6f, 0x78, 0x21,
    0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a
]);

function u32le(n) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0, 0);
    return b;
}
function i32le(n) {
    const b = Buffer.alloc(4);
    b.writeInt32LE(n | 0, 0);
    return b;
}
function str(value) {
    const data = Buffer.from(String(value), "utf8");
    return Buffer.concat([u32le(data.length), data]);
}
function interleave(input, elementSize) {
    const count = input.length / elementSize;
    const out = Buffer.alloc(input.length);
    for (let j = 0; j < elementSize; j++) {
        for (let k = 0; k < count; k++) {
            out[j * count + k] = input[k * elementSize + j];
        }
    }
    return out;
}
function rotatedFloatBE(value) {
    const b = Buffer.alloc(4);
    b.writeFloatBE(value, 0);
    const bits = b.readUInt32BE(0);
    const rotated = ((bits << 1) | (bits >>> 31)) >>> 0;
    b.writeUInt32BE(rotated, 0);
    return b;
}
function encodeReferences(refs) {
    let prev = 0;
    const parts = [];
    for (const ref of refs) {
        const diff = ref - prev;
        prev = ref;
        const zz = ((diff << 1) ^ (diff >> 31)) >>> 0;
        const b = Buffer.alloc(4);
        b.writeUInt32BE(zz, 0);
        parts.push(b);
    }
    return interleave(Buffer.concat(parts), 4);
}
function encodeStringArray(values) {
    return Buffer.concat(values.map(str));
}
function encodeFloatArray(values) {
    return interleave(Buffer.concat(values.map(rotatedFloatBE)), 4);
}
function encodeVector3Array(values) {
    const parts = [];
    for (const v of values) {
        parts.push(rotatedFloatBE(v[0]), rotatedFloatBE(v[1]), rotatedFloatBE(v[2]));
    }
    return interleave(Buffer.concat(parts), 12);
}
function encodeCFrameArray(cframes) {
    const parts = [];
    for (const cf of cframes) {
        const rot = Buffer.alloc(1 + 36);
        rot[0] = 0;
        for (let i = 0; i < 9; i++) {
            rot.writeFloatLE(cf.matrix[i], 1 + i * 4);
        }
        parts.push(rot);
    }
    const posParts = [];
    for (const cf of cframes) {
        posParts.push(
            rotatedFloatBE(cf.position[0]),
            rotatedFloatBE(cf.position[1]),
            rotatedFloatBE(cf.position[2])
        );
    }
    return Buffer.concat([...parts, interleave(Buffer.concat(posParts), 12)]);
}
function encodeColor3Uint8Array(colors) {
    const parts = [];
    for (const c of colors) parts.push(Buffer.from([c[0], c[1], c[2]]));
    return interleave(Buffer.concat(parts), 3);
}
function encodeTokenArray(values) {
    const parts = values.map((v) => {
        const b = Buffer.alloc(4);
        b.writeUInt32BE(v >>> 0, 0);
        return b;
    });
    return interleave(Buffer.concat(parts), 4);
}
function lz4LiteralCompress(input) {
    const len = input.length;
    const out = [];
    if (len < 15) {
        out.push(len << 4);
    } else {
        out.push(0xf0);
        let remaining = len - 15;
        while (remaining >= 255) {
            out.push(255);
            remaining -= 255;
        }
        out.push(remaining);
    }
    return Buffer.concat([Buffer.from(out), input]);
}
function chunk(name, payload, compression = "none") {
    let body = payload;
    let compressedLength = 0;
    if (compression === "lz4") {
        body = lz4LiteralCompress(payload);
        compressedLength = body.length;
    } else if (compression === "zstd") {
        body = zlib.zstdCompressSync(payload);
        compressedLength = body.length;
    }
    const header = Buffer.alloc(16);
    header.write(name, 0, 4, "latin1");
    header.writeUInt32LE(compressedLength, 4);
    header.writeUInt32LE(payload.length, 8);
    header.writeUInt32LE(0, 12);
    return Buffer.concat([header, body]);
}
function instChunk(classId, className, refs) {
    return Buffer.concat([
        i32le(classId),
        str(className),
        Buffer.from([0]),
        u32le(refs.length),
        encodeReferences(refs)
    ]);
}
function propChunk(classId, name, typeId, payload) {
    return Buffer.concat([i32le(classId), str(name), Buffer.from([typeId]), payload]);
}
function prntChunk(children, parents) {
    return Buffer.concat([
        Buffer.from([0]),
        u32le(children.length),
        encodeReferences(children),
        encodeReferences(parents)
    ]);
}
function sstrChunk(strings) {
    const parts = [i32le(0), u32le(strings.length)];
    for (const s of strings) {
        parts.push(Buffer.alloc(16, 0));
        parts.push(str(s));
    }
    return Buffer.concat(parts);
}
function metaChunk(entries) {
    const parts = [u32le(entries.length)];
    for (const [k, v] of entries) parts.push(str(k), str(v));
    return Buffer.concat(parts);
}

const chunks = [];
chunks.push(chunk("META", metaChunk([["ExplicitAutoJoints", "true"]]), "none"));
chunks.push(chunk("SSTR", sstrChunk(["shared-string"]), "lz4"));
chunks.push(chunk("INST", instChunk(1, "Workspace", [1]), "none"));
chunks.push(chunk("INST", instChunk(2, "Part", [2, 3]), "zstd"));
chunks.push(chunk("INST", instChunk(3, "Script", [4]), "none"));
chunks.push(chunk("INST", instChunk(4, "MeshPart", [5]), "none"));
chunks.push(chunk("PROP", propChunk(1, "Name", 0x01, encodeStringArray(["Workspace"])), "lz4"));
chunks.push(chunk("PROP", propChunk(2, "Name", 0x01, encodeStringArray(["BinaryBlock", "BinaryInvisible"])), "none"));
chunks.push(chunk("PROP", propChunk(2, "size", 0x0e, encodeVector3Array([[4, 2, 6], [1, 1, 1]])), "zstd"));
chunks.push(chunk("PROP", propChunk(2, "CFrame", 0x10, encodeCFrameArray([
    {
        position: [10, 5, -2],
        matrix: [0, 0, 1, 0, 1, 0, -1, 0, 0]
    },
    {
        position: [0, 10, 0],
        matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1]
    }
])), "none"));
chunks.push(chunk("PROP", propChunk(2, "Color3uint8", 0x1a, encodeColor3Uint8Array([[255, 0, 0], [0, 255, 0]])), "none"));
chunks.push(chunk("PROP", propChunk(2, "Transparency", 0x04, encodeFloatArray([0, 1])), "lz4"));
chunks.push(chunk("PROP", propChunk(2, "shape", 0x12, encodeTokenArray([1, 1])), "none"));
chunks.push(chunk("PROP", propChunk(3, "Name", 0x01, encodeStringArray(["BinaryScript"])), "none"));
chunks.push(chunk("PROP", propChunk(4, "Name", 0x01, encodeStringArray(["BinaryMesh"])), "none"));
chunks.push(chunk("PROP", propChunk(4, "size", 0x0e, encodeVector3Array([[2, 2, 2]])), "none"));
chunks.push(chunk("PRNT", prntChunk([1, 2, 3, 4, 5], [-1, 1, 1, 1, 1]), "none"));
chunks.push(chunk("END.", Buffer.from("</roblox>", "utf8"), "none"));

const header = Buffer.alloc(32);
MAGIC.copy(header, 0);
header.writeUInt16LE(0, 14);
header.writeUInt32LE(4, 16);
header.writeUInt32LE(5, 20);

const output = Buffer.concat([header, ...chunks]);
const target = path.join(__dirname, "stage1.rbxm");
fs.writeFileSync(target, output);
console.log(`Wrote ${target} (${output.length} bytes)`);
