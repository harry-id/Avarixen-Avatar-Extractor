"use strict";

// Pure parsing/conversion core for the Stage 1 Roblox Converter.
//
// This module is executed inside backend/worker/roblox-converter-worker.js
// (spawned with an empty env). It performs:
//   - strict XML parsing for .rbxlx/.rbxmx (no DTD / external entities)
//   - binary .rbxl/.rbxm parsing (META/SSTR/INST/PROP/PRNT, LZ4 + Zstd)
//   - primitive geometry generation (Part shapes, WedgePart, CornerWedgePart,
//     TrussPart, optional MeshPart bounding boxes)
//   - filtering, OBJ/MTL/report generation and ZIP bundling.

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const zlib = require("zlib");
const JSZip = require("jszip");

const ALLOWED_EXTENSIONS = Object.freeze({
    ".rbxl": "rbxl",
    ".rbxlx": "rbxlx",
    ".rbxm": "rbxm",
    ".rbxmx": "rbxmx"
});

const BINARY_MAGIC = Buffer.from([
    0x3c, 0x72, 0x6f, 0x62, 0x6c, 0x6f, 0x78, 0x21,
    0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a
]);

const GEOMETRY_CLASSES = Object.freeze([
    "Part",
    "WedgePart",
    "CornerWedgePart",
    "TrussPart",
    "MeshPart"
]);

const SKIPPED_REASONS = Object.freeze({
    Script: "script_skipped",
    LocalScript: "script_skipped",
    ModuleScript: "script_skipped",
    Sound: "sound_skipped",
    Terrain: "terrain_not_supported",
    UnionOperation: "csg_not_supported",
    MeshPart: "meshpart_not_supported"
});

const CONTAINER_CLASSES = new Set([
    "Workspace",
    "Model",
    "Folder",
    "ReplicatedStorage",
    "ReplicatedFirst",
    "ServerScriptService",
    "ServerStorage",
    "StarterGui",
    "StarterPack",
    "StarterPlayer",
    "StarterPlayerScripts",
    "StarterCharacterScripts",
    "Lighting",
    "SoundService",
    "Chat",
    "Teams",
    "MaterialService",
    "NetworkClient",
    "LocalizationService",
    "TestService",
    "Players",
    "Debris",
    "ChangeHistoryService",
    "Selection",
    "ServerStorage"
]);

const DEFAULT_LIMITS = Object.freeze({
    maxDecompressedBytes: 67108864,
    maxInstances: 50000,
    maxOutputTriangles: 250000,
    maxTreeNodes: 400,
    maxTreeDepth: 6
});

const DEFAULT_SIZE = [4, 1, 2];
const DEFAULT_COLOR = [163, 162, 165];
const DEFAULT_CFRAME = Object.freeze({
    position: [0, 0, 0],
    matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1]
});

const ROTATION_MATRICES = Object.freeze({
    0x02: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    0x03: [1, 0, 0, 0, 0, -1, 0, 1, 0],
    0x05: [1, 0, 0, 0, -1, 0, 0, 0, -1],
    0x06: [1, 0, 0, 0, 0, 1, 0, -1, 0],
    0x07: [0, 1, 0, 1, 0, 0, 0, 0, -1],
    0x09: [0, 0, 1, 1, 0, 0, 0, 1, 0],
    0x0a: [0, -1, 0, 1, 0, 0, 0, 0, 1],
    0x0c: [0, 0, -1, 1, 0, 0, 0, -1, 0],
    0x0d: [0, 1, 0, 0, 0, 1, 1, 0, 0],
    0x0e: [0, 0, -1, 0, 1, 0, 1, 0, 0],
    0x10: [0, -1, 0, 0, 0, -1, 1, 0, 0],
    0x11: [0, 0, 1, 0, -1, 0, 1, 0, 0],
    0x14: [-1, 0, 0, 0, 1, 0, 0, 0, -1],
    0x15: [-1, 0, 0, 0, 0, 1, 0, 1, 0],
    0x17: [-1, 0, 0, 0, -1, 0, 0, 0, 1],
    0x18: [-1, 0, 0, 0, 0, -1, 0, -1, 0],
    0x19: [0, 1, 0, -1, 0, 0, 0, 0, 1],
    0x1b: [0, 0, -1, -1, 0, 0, 0, 1, 0],
    0x1c: [0, -1, 0, -1, 0, 0, 0, 0, -1],
    0x1e: [0, 0, 1, -1, 0, 0, 0, -1, 0],
    0x1f: [0, 1, 0, 0, 0, -1, -1, 0, 0],
    0x20: [0, 0, 1, 0, 1, 0, -1, 0, 0],
    0x22: [0, -1, 0, 0, 0, 1, -1, 0, 0],
    0x23: [0, 0, -1, 0, -1, 0, -1, 0, 0]
});

class ConverterError extends Error {
    constructor(code, message, options = {}) {
        super(message || code);
        this.name = "ConverterError";
        this.code = code || "converter_failed";
        this.status = options.status || 400;
        this.details = options.details || null;
    }
}

function resolveLimits(limits = {}) {
    const out = {};
    for (const [key, fallback] of Object.entries(DEFAULT_LIMITS)) {
        const value = Number(limits[key]);
        out[key] = Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
    }
    return out;
}

function extensionOf(fileName) {
    const name = String(fileName || "").trim().toLowerCase();
    const dot = name.lastIndexOf(".");
    return dot === -1 ? "" : name.slice(dot);
}

function fileFormatFromName(fileName) {
    const ext = extensionOf(fileName);
    return ALLOWED_EXTENSIONS[ext] || null;
}

function isBinaryMagic(buffer) {
    return Buffer.isBuffer(buffer) &&
        buffer.length >= BINARY_MAGIC.length &&
        buffer.subarray(0, BINARY_MAGIC.length).equals(BINARY_MAGIC);
}

function looksLikeXmlRoblox(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
    let text = buffer.subarray(0, Math.min(buffer.length, 4096)).toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    text = text.replace(/^\s+/, "");
    if (text.startsWith("<?xml")) {
        const end = text.indexOf("?>");
        if (end === -1) return false;
        text = text.slice(end + 2).replace(/^\s+/, "");
    }
    // Allow leading comments before the <roblox> root.
    let guard = 0;
    while (text.startsWith("<!--") && guard < 8) {
        const end = text.indexOf("-->");
        if (end === -1) return false;
        text = text.slice(end + 3).replace(/^\s+/, "");
        guard += 1;
    }
    const head = text.slice(0, 16).toLowerCase();
    if (head.startsWith("<!doctype") || head.startsWith("<!entity")) {
        // Let parseXmlDocument reject DTD/entity declarations explicitly.
        return true;
    }
    const tag = text.slice(0, 8).toLowerCase();
    return tag.startsWith("<roblox") && !tag.startsWith("<roblox!");
}

// ---------------------------------------------------------------------------
// Strict XML parser (no DTD, no external entities, no custom entity expansion)
// ---------------------------------------------------------------------------

function decodeXmlEntities(text) {
    if (typeof text !== "string" || text.indexOf("&") === -1) {
        return text;
    }
    let out = "";
    let i = 0;
    while (i < text.length) {
        const amp = text.indexOf("&", i);
        if (amp === -1) {
            out += text.slice(i);
            break;
        }
        out += text.slice(i, amp);
        const semi = text.indexOf(";", amp + 1);
        if (semi === -1) {
            throw new ConverterError("converter_corrupt_file", "Unterminated XML entity.");
        }
        const entity = text.slice(amp + 1, semi);
        if (entity === "amp") out += "&";
        else if (entity === "lt") out += "<";
        else if (entity === "gt") out += ">";
        else if (entity === "quot") out += "\"";
        else if (entity === "apos") out += "'";
        else if (/^#\d{1,7}$/.test(entity)) {
            const code = Number(entity.slice(1));
            if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) {
                throw new ConverterError("converter_corrupt_file", "Invalid numeric XML entity.");
            }
            out += String.fromCodePoint(code);
        } else if (/^#x[0-9a-fA-F]{1,6}$/.test(entity)) {
            const code = Number.parseInt(entity.slice(2), 16);
            if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) {
                throw new ConverterError("converter_corrupt_file", "Invalid numeric XML entity.");
            }
            out += String.fromCodePoint(code);
        } else {
            throw new ConverterError("converter_corrupt_file", "Unknown XML entity reference.");
        }
        i = semi + 1;
    }
    return out;
}

function parseXmlDocument(text, limits) {
    if (/<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST)\b/i.test(text)) {
        throw new ConverterError("converter_xxe_rejected", "XML DTD/entity declarations are rejected.");
    }
    const maxNodes = Math.max(100000, limits.maxInstances * 12 + 1000);
    let i = 0;
    if (text.charCodeAt(0) === 0xfeff) i = 1;
    const root = { name: "#document", attrs: {}, children: [], text: "" };
    const stack = [root];
    let nodeCount = 0;

    const current = () => stack[stack.length - 1];

    while (i < text.length) {
        const lt = text.indexOf("<", i);
        if (lt === -1) {
            const tail = text.slice(i);
            if (tail.trim()) current().text += decodeXmlEntities(tail);
            break;
        }
        if (lt > i) {
            const chunk = text.slice(i, lt);
            if (chunk.trim()) current().text += decodeXmlEntities(chunk);
        }
        i = lt;
        if (text.startsWith("<!--", i)) {
            const end = text.indexOf("-->", i + 4);
            if (end === -1) throw new ConverterError("converter_corrupt_file", "Unterminated XML comment.");
            i = end + 3;
            continue;
        }
        if (text.startsWith("<![CDATA[", i)) {
            const end = text.indexOf("]]>", i + 9);
            if (end === -1) throw new ConverterError("converter_corrupt_file", "Unterminated XML CDATA.");
            current().text += text.slice(i + 9, end);
            i = end + 3;
            continue;
        }
        if (text.startsWith("<?", i)) {
            const end = text.indexOf("?>", i + 2);
            if (end === -1) throw new ConverterError("converter_corrupt_file", "Unterminated XML processing instruction.");
            i = end + 2;
            continue;
        }
        if (text.startsWith("<!", i)) {
            throw new ConverterError("converter_xxe_rejected", "XML declarations are not allowed.");
        }
        if (text.startsWith("</", i)) {
            i += 2;
            const nameStart = i;
            while (i < text.length && /[A-Za-z0-9_.:-]/.test(text[i])) i++;
            const name = text.slice(nameStart, i);
            while (i < text.length && /\s/.test(text[i])) i++;
            if (text[i] !== ">") throw new ConverterError("converter_corrupt_file", "Malformed XML closing tag.");
            i += 1;
            const top = stack.pop();
            if (!top || top.name !== name) {
                throw new ConverterError("converter_corrupt_file", "Mismatched XML closing tag.");
            }
            if (stack.length === 0) throw new ConverterError("converter_corrupt_file", "Unexpected XML root close.");
            continue;
        }
        // Opening tag
        i += 1;
        const nameStart = i;
        while (i < text.length && /[A-Za-z0-9_.:-]/.test(text[i])) i++;
        const name = text.slice(nameStart, i);
        if (!name) throw new ConverterError("converter_corrupt_file", "Malformed XML tag name.");
        const attrs = {};
        let selfClosing = false;
        while (i < text.length) {
            while (i < text.length && /\s/.test(text[i])) i++;
            if (text.startsWith("/>", i)) {
                selfClosing = true;
                i += 2;
                break;
            }
            if (text[i] === ">") {
                i += 1;
                break;
            }
            const attrStart = i;
            while (i < text.length && /[A-Za-z0-9_.:-]/.test(text[i])) i++;
            const attrName = text.slice(attrStart, i);
            if (!attrName) throw new ConverterError("converter_corrupt_file", "Malformed XML attribute.");
            while (i < text.length && /\s/.test(text[i])) i++;
            if (text[i] !== "=") throw new ConverterError("converter_corrupt_file", "Malformed XML attribute value.");
            i += 1;
            while (i < text.length && /\s/.test(text[i])) i++;
            const quote = text[i];
            if (quote !== "\"" && quote !== "'") {
                throw new ConverterError("converter_corrupt_file", "XML attributes must be quoted.");
            }
            i += 1;
            const valStart = i;
            const end = text.indexOf(quote, i);
            if (end === -1) throw new ConverterError("converter_corrupt_file", "Unterminated XML attribute.");
            attrs[attrName] = decodeXmlEntities(text.slice(valStart, end));
            i = end + 1;
        }
        const node = { name, attrs, children: [], text: "" };
        nodeCount += 1;
        if (nodeCount > maxNodes) {
            throw new ConverterError("converter_too_many_instances", "XML document has too many elements.");
        }
        current().children.push(node);
        if (!selfClosing) {
            if (stack.length > 512) {
                throw new ConverterError("converter_corrupt_file", "XML nesting is too deep.");
            }
            stack.push(node);
        }
    }
    if (stack.length !== 1) {
        throw new ConverterError("converter_corrupt_file", "Unclosed XML element.");
    }
    const roblox = root.children.find((child) => child.name.toLowerCase() === "roblox");
    if (!roblox) {
        throw new ConverterError("converter_invalid_magic", "XML root element is not <roblox>.");
    }
    return roblox;
}

function childByName(node, nameLower) {
    for (const child of node.children || []) {
        if (child.name.toLowerCase() === nameLower) return child;
    }
    return null;
}

function parseNumberText(node, fallback = 0) {
    if (!node) return fallback;
    const value = Number.parseFloat(String(node.text || "").trim());
    return Number.isFinite(value) ? value : fallback;
}

function parseVector3Node(node, fallback) {
    if (!node) return [...fallback];
    const x = parseNumberText(childByName(node, "x"), fallback[0]);
    const y = parseNumberText(childByName(node, "y"), fallback[1]);
    const z = parseNumberText(childByName(node, "z"), fallback[2]);
    return [x, y, z];
}

function parseCFrameNode(node) {
    if (!node) return { position: [0, 0, 0], matrix: [...DEFAULT_CFRAME.matrix] };
    const position = [
        parseNumberText(childByName(node, "x"), 0),
        parseNumberText(childByName(node, "y"), 0),
        parseNumberText(childByName(node, "z"), 0)
    ];
    const matrix = [];
    for (const key of ["r00", "r01", "r02", "r10", "r11", "r12", "r20", "r21", "r22"]) {
        const fallback = key === "r00" || key === "r11" || key === "r22" ? 1 : 0;
        matrix.push(parseNumberText(childByName(node, key), fallback));
    }
    return { position, matrix };
}

function parseColorNode(node) {
    if (!node) return [...DEFAULT_COLOR];
    const rNode = childByName(node, "r");
    const gNode = childByName(node, "g");
    const bNode = childByName(node, "b");
    if (rNode && gNode && bNode) {
        return [
            Math.max(0, Math.min(255, Math.round(parseNumberText(rNode, DEFAULT_COLOR[0])))),
            Math.max(0, Math.min(255, Math.round(parseNumberText(gNode, DEFAULT_COLOR[1])))),
            Math.max(0, Math.min(255, Math.round(parseNumberText(bNode, DEFAULT_COLOR[2]))))
        ];
    }
    const text = String(node.text || "").trim();
    const numeric = Number(text);
    if (Number.isFinite(numeric)) {
        const value = numeric >>> 0;
        return [(value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
    }
    return [...DEFAULT_COLOR];
}

function parseTokenNode(node) {
    if (!node) return null;
    const raw = String(node.text || "").trim();
    if (!raw) return null;
    if (/^-?\d+$/.test(raw)) return Number.parseInt(raw, 10);
    const named = {
        Ball: 0,
        Block: 1,
        Cylinder: 2,
        Wedge: 3,
        CornerWedge: 4
    };
    return Object.prototype.hasOwnProperty.call(named, raw) ? named[raw] : raw;
}

function parseXmlProperties(propertiesNode, instance) {
    if (!propertiesNode) return;
    for (const prop of propertiesNode.children) {
        const tag = prop.name.toLowerCase();
        const propName = String(prop.attrs.name || "").toLowerCase();
        if (propName === "name" && (tag === "string" || tag === "protectedstring" || tag === "content")) {
            instance.name = String(prop.text || "").trim() || instance.className;
        } else if (propName === "size" && tag === "vector3") {
            instance.size = parseVector3Node(prop, DEFAULT_SIZE);
        } else if (propName === "cframe" && (tag === "coordinateframe" || tag === "cframe")) {
            instance.cframe = parseCFrameNode(prop);
        } else if ((propName === "color3uint8" || propName === "color") && (tag === "color3uint8" || tag === "color3")) {
            instance.color = parseColorNode(prop);
        } else if (propName === "transparency" && tag === "float") {
            instance.transparency = parseNumberText(prop, 0);
        } else if (propName === "shape" && (tag === "token" || tag === "int")) {
            instance.shape = parseTokenNode(prop);
        } else if (propName === "material" && (tag === "token" || tag === "int" || tag === "string")) {
            instance.material = parseTokenNode(prop);
        }
    }
}

function parseRobloxXml(buffer, options = {}) {
    const limits = resolveLimits(options.limits);
    if (buffer.length > limits.maxDecompressedBytes) {
        throw new ConverterError("converter_decompression_bomb", "XML file exceeds the decompressed size cap.");
    }
    const text = buffer.toString("utf8");
    if (text.includes("\u0000")) {
        throw new ConverterError("converter_invalid_magic", "XML file contains NUL bytes.");
    }
    const roblox = parseXmlDocument(text, limits);
    const instances = [];
    const byId = new Map();
    let nextId = 1;

    const stack = [];
    const rootItems = roblox.children.filter((child) => child.name.toLowerCase() === "item");
    for (let idx = rootItems.length - 1; idx >= 0; idx--) {
        stack.push({ node: rootItems[idx], parentId: null });
    }

    while (stack.length) {
        const { node, parentId } = stack.pop();
        if (instances.length >= limits.maxInstances) {
            throw new ConverterError("converter_too_many_instances", "File contains too many instances.");
        }
        const className = String(node.attrs.class || "").trim();
        if (!className) {
            throw new ConverterError("converter_corrupt_file", "XML Item is missing its class attribute.");
        }
        const referent = node.attrs.referent ? String(node.attrs.referent) : null;
        let id = referent || `xml-${nextId++}`;
        if (byId.has(id)) id = `${id}-${nextId++}`;
        const instance = {
            id,
            referent,
            className,
            name: className,
            parentId,
            path: "",
            size: [...DEFAULT_SIZE],
            cframe: { position: [0, 0, 0], matrix: [...DEFAULT_CFRAME.matrix] },
            color: [...DEFAULT_COLOR],
            transparency: 0,
            shape: className === "Part" ? 1 : null,
            material: null
        };
        const props = node.children.find((child) => child.name.toLowerCase() === "properties");
        parseXmlProperties(props, instance);
        instances.push(instance);
        byId.set(id, instance);
        const itemChildren = node.children.filter((child) => child.name.toLowerCase() === "item");
        for (let idx = itemChildren.length - 1; idx >= 0; idx--) {
            stack.push({ node: itemChildren[idx], parentId: id });
        }
    }

    const metadata = {};
    const sharedStrings = [];
    return finalizeParsed({
        fileFormat: options.fileFormat || "rbxlx",
        containerFormat: "xml",
        instances,
        byId,
        metadata,
        sharedStrings
    });
}

// ---------------------------------------------------------------------------
// Binary parser (Roblox version 0)
// ---------------------------------------------------------------------------

function deinterleave(buffer, count, elementSize) {
    const out = Buffer.allocUnsafe(count * elementSize);
    for (let j = 0; j < elementSize; j++) {
        for (let k = 0; k < count; k++) {
            out[k * elementSize + j] = buffer[j * count + k];
        }
    }
    return out;
}

function rotatedFloatAt(buffer, offset) {
    const u = buffer.readUInt32BE(offset);
    const bits = ((u >>> 1) | ((u & 1) << 31)) >>> 0;
    const scratch = Buffer.allocUnsafe(4);
    scratch.writeUInt32BE(bits, 0);
    return scratch.readFloatBE(0);
}

function decodeRotatedFloats(payload, count, elementSize = 4) {
    const raw = deinterleave(payload, count, elementSize);
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
        out[i] = rotatedFloatAt(raw, i * elementSize);
    }
    return out;
}

function decodeReferences(payload, count) {
    const raw = deinterleave(payload, count, 4);
    const out = new Array(count);
    let prev = 0;
    for (let i = 0; i < count; i++) {
        const u = raw.readUInt32BE(i * 4);
        const zz = (u >>> 1) ^ -(u & 1);
        prev = (prev + zz) | 0;
        out[i] = prev;
    }
    return out;
}

function lz4DecompressBlock(src, expectedSize) {
    if (!Number.isFinite(expectedSize) || expectedSize < 0 || expectedSize > 256 * 1024 * 1024) {
        throw new ConverterError("converter_decompression_bomb", "Invalid LZ4 output size.");
    }
    const out = Buffer.allocUnsafe(expectedSize);
    let si = 0;
    let di = 0;
    while (si < src.length) {
        const token = src[si++];
        let literalLen = token >>> 4;
        if (literalLen === 15) {
            let b;
            do {
                if (si >= src.length) throw new ConverterError("converter_corrupt_file", "Truncated LZ4 literal length.");
                b = src[si++];
                literalLen += b;
                if (literalLen > expectedSize) throw new ConverterError("converter_corrupt_file", "LZ4 literal overflow.");
            } while (b === 255);
        }
        if (si + literalLen > src.length || di + literalLen > expectedSize) {
            throw new ConverterError("converter_corrupt_file", "Truncated LZ4 literals.");
        }
        src.copy(out, di, si, si + literalLen);
        si += literalLen;
        di += literalLen;
        if (si >= src.length) break;
        if (si + 2 > src.length) throw new ConverterError("converter_corrupt_file", "Truncated LZ4 match offset.");
        const offset = src[si] | (src[si + 1] << 8);
        si += 2;
        if (offset === 0 || offset > di) throw new ConverterError("converter_corrupt_file", "Invalid LZ4 match offset.");
        let matchLen = (token & 0x0f) + 4;
        if ((token & 0x0f) === 15) {
            let b;
            do {
                if (si >= src.length) throw new ConverterError("converter_corrupt_file", "Truncated LZ4 match length.");
                b = src[si++];
                matchLen += b;
                if (matchLen > expectedSize) throw new ConverterError("converter_corrupt_file", "LZ4 match overflow.");
            } while (b === 255);
        }
        if (di + matchLen > expectedSize) throw new ConverterError("converter_corrupt_file", "LZ4 match exceeds output.");
        for (let i = 0; i < matchLen; i++) {
            out[di] = out[di - offset];
            di += 1;
        }
    }
    if (di !== expectedSize) {
        throw new ConverterError("converter_corrupt_file", "LZ4 output length mismatch.");
    }
    return out;
}

function decompressChunk(payload, uncompressedLength, limits, budget) {
    if (uncompressedLength > limits.maxDecompressedBytes) {
        throw new ConverterError("converter_decompression_bomb", "Chunk exceeds the decompression size cap.");
    }
    budget.total += uncompressedLength;
    if (budget.total > limits.maxDecompressedBytes) {
        throw new ConverterError("converter_decompression_bomb", "File exceeds the decompression size cap.");
    }
    if (uncompressedLength === 0) return Buffer.alloc(0);
    if (payload.length >= 4 &&
        payload[0] === 0x28 && payload[1] === 0xb5 && payload[2] === 0x2f && payload[3] === 0xfd) {
        if (typeof zlib.zstdDecompressSync !== "function") {
            throw new ConverterError("converter_unsupported_chunk", "Zstd decompression is unavailable in this Node.js runtime.");
        }
        let out;
        try {
            out = zlib.zstdDecompressSync(payload, { maxOutputLength: limits.maxDecompressedBytes });
        } catch {
            throw new ConverterError("converter_corrupt_file", "Zstd chunk could not be decompressed.");
        }
        if (out.length !== uncompressedLength) {
            throw new ConverterError("converter_corrupt_file", "Zstd output length mismatch.");
        }
        return out;
    }
    return lz4DecompressBlock(payload, uncompressedLength);
}

class BufferCursor {
    constructor(buffer) {
        this.buffer = buffer;
        this.offset = 0;
    }
    ensure(n) {
        if (this.offset + n > this.buffer.length) {
            throw new ConverterError("converter_corrupt_file", "Unexpected end of chunk data.");
        }
    }
    u8() {
        this.ensure(1);
        const v = this.buffer.readUInt8(this.offset);
        this.offset += 1;
        return v;
    }
    i32() {
        this.ensure(4);
        const v = this.buffer.readInt32LE(this.offset);
        this.offset += 4;
        return v;
    }
    u32() {
        this.ensure(4);
        const v = this.buffer.readUInt32LE(this.offset);
        this.offset += 4;
        return v;
    }
    str(maxBytes = 4 * 1024 * 1024) {
        const len = this.u32();
        if (len > maxBytes) {
            throw new ConverterError("converter_corrupt_file", "String exceeds size cap.");
        }
        this.ensure(len);
        const value = this.buffer.toString("utf8", this.offset, this.offset + len);
        this.offset += len;
        return value;
    }
    rest() {
        const out = this.buffer.subarray(this.offset);
        this.offset = this.buffer.length;
        return out;
    }
}

function parseInstChunk(payload, state) {
    const cur = new BufferCursor(payload);
    const classId = cur.i32();
    const className = cur.str();
    const hasService = cur.u8() !== 0;
    const length = cur.u32();
    if (length > state.limits.maxInstances) {
        throw new ConverterError("converter_too_many_instances", "INST chunk exceeds the instance cap.");
    }
    const remaining = payload.length - cur.offset;
    const refsBytes = length * 4;
    if (refsBytes > remaining) throw new ConverterError("converter_corrupt_file", "Truncated INST references.");
    const refs = decodeReferences(payload.subarray(cur.offset, cur.offset + refsBytes), length);
    cur.offset += refsBytes;
    if (hasService) {
        cur.ensure(length);
        cur.offset += length;
    }
    const ids = [];
    for (const ref of refs) {
        if (state.instances.size >= state.limits.maxInstances) {
            throw new ConverterError("converter_too_many_instances", "File contains too many instances.");
        }
        const id = String(ref);
        const instance = {
            id,
            referent: ref,
            className,
            name: className,
            parentId: null,
            path: "",
            size: [...DEFAULT_SIZE],
            cframe: { position: [0, 0, 0], matrix: [...DEFAULT_CFRAME.matrix] },
            color: [...DEFAULT_COLOR],
            transparency: 0,
            shape: className === "Part" ? 1 : null,
            material: null
        };
        state.instances.set(id, instance);
        ids.push(id);
    }
    const existing = state.classMap.get(classId);
    if (existing && existing.className === className) {
        existing.ids.push(...ids);
    } else {
        state.classMap.set(classId, { className, ids });
    }
}

function decodeStringArray(payload, count) {
    const cur = new BufferCursor(payload);
    const values = [];
    for (let i = 0; i < count; i++) {
        values.push(cur.str());
    }
    if (cur.offset !== payload.length) throw new ConverterError("converter_corrupt_file", "Trailing string property bytes.");
    return values;
}

function decodeFloatArray(payload, count) {
    if (payload.length !== count * 4) throw new ConverterError("converter_corrupt_file", "Float property length mismatch.");
    return decodeRotatedFloats(payload, count, 4);
}

function decodeVector3Array(payload, count) {
    if (payload.length !== count * 12) throw new ConverterError("converter_corrupt_file", "Vector3 property length mismatch.");
    const raw = deinterleave(payload, count, 12);
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
        const off = i * 12;
        out[i] = [rotatedFloatAt(raw, off), rotatedFloatAt(raw, off + 4), rotatedFloatAt(raw, off + 8)];
    }
    return out;
}

function decodeTokenArray(payload, count) {
    if (payload.length !== count * 4) throw new ConverterError("converter_corrupt_file", "Token property length mismatch.");
    const raw = deinterleave(payload, count, 4);
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = raw.readUInt32BE(i * 4);
    return out;
}

function decodeColor3Uint8Array(payload, count) {
    if (payload.length !== count * 3) throw new ConverterError("converter_corrupt_file", "Color3uint8 property length mismatch.");
    const raw = deinterleave(payload, count, 3);
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = [raw[i * 3], raw[i * 3 + 1], raw[i * 3 + 2]];
    return out;
}

function decodeColor3Array(payload, count) {
    if (payload.length !== count * 12) throw new ConverterError("converter_corrupt_file", "Color3 property length mismatch.");
    const raw = deinterleave(payload, count, 12);
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
        const off = i * 12;
        out[i] = [
            Math.max(0, Math.min(255, Math.round(rotatedFloatAt(raw, off) * 255))),
            Math.max(0, Math.min(255, Math.round(rotatedFloatAt(raw, off + 4) * 255))),
            Math.max(0, Math.min(255, Math.round(rotatedFloatAt(raw, off + 8) * 255)))
        ];
    }
    return out;
}

function decodeCFrameArray(payload, count) {
    const cur = new BufferCursor(payload);
    const rotations = new Array(count);
    for (let i = 0; i < count; i++) {
        const id = cur.u8();
        if (id === 0) {
            cur.ensure(36);
            const matrix = new Array(9);
            for (let m = 0; m < 9; m++) {
                matrix[m] = cur.buffer.readFloatLE(cur.offset);
                cur.offset += 4;
            }
            rotations[i] = matrix;
        } else {
            const matrix = ROTATION_MATRICES[id];
            if (!matrix) {
                throw new ConverterError("converter_corrupt_file", `Unknown CFrame rotation ID ${id}.`);
            }
            rotations[i] = [...matrix];
        }
    }
    const posBytes = count * 12;
    cur.ensure(posBytes);
    const posRaw = deinterleave(payload.subarray(cur.offset, cur.offset + posBytes), count, 12);
    cur.offset += posBytes;
    if (cur.offset !== payload.length) throw new ConverterError("converter_corrupt_file", "Trailing CFrame property bytes.");
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
        const off = i * 12;
        out[i] = {
            position: [rotatedFloatAt(posRaw, off), rotatedFloatAt(posRaw, off + 4), rotatedFloatAt(posRaw, off + 8)],
            matrix: rotations[i]
        };
    }
    return out;
}

function parsePropChunk(payload, state) {
    const cur = new BufferCursor(payload);
    const classId = cur.i32();
    const propName = cur.str();
    const typeId = cur.u8();
    const classInfo = state.classMap.get(classId);
    if (!classInfo || !classInfo.ids.length) return;
    const ids = classInfo.ids;
    const count = ids.length;
    const rest = cur.rest();
    const lower = propName.toLowerCase();
    let values = null;
    let kind = null;

    if (lower === "name" && typeId === 0x01) {
        values = decodeStringArray(rest, count);
        kind = "name";
    } else if (lower === "size" && typeId === 0x0e) {
        values = decodeVector3Array(rest, count);
        kind = "size";
    } else if (lower === "cframe" && typeId === 0x10) {
        values = decodeCFrameArray(rest, count);
        kind = "cframe";
    } else if ((lower === "color3uint8" || lower === "color") && typeId === 0x1a) {
        values = decodeColor3Uint8Array(rest, count);
        kind = "color";
    } else if (lower === "color" && typeId === 0x0c) {
        values = decodeColor3Array(rest, count);
        kind = "color";
    } else if (lower === "transparency" && typeId === 0x04) {
        values = decodeFloatArray(rest, count);
        kind = "transparency";
    } else if (lower === "shape" && typeId === 0x12) {
        values = decodeTokenArray(rest, count);
        kind = "shape";
    } else if (lower === "material" && typeId === 0x12) {
        values = decodeTokenArray(rest, count);
        kind = "material";
    }
    if (!values) return;
    for (let i = 0; i < ids.length; i++) {
        const instance = state.instances.get(ids[i]);
        if (!instance) continue;
        if (kind === "name") {
            instance.name = String(values[i] || "").trim() || instance.className;
        } else if (kind === "size") {
            instance.size = values[i];
        } else if (kind === "cframe") {
            instance.cframe = values[i];
        } else if (kind === "color") {
            instance.color = values[i];
        } else if (kind === "transparency") {
            instance.transparency = values[i];
        } else if (kind === "shape") {
            instance.shape = values[i];
        } else if (kind === "material") {
            instance.material = values[i];
        }
    }
}

function parsePrntChunk(payload, state) {
    const cur = new BufferCursor(payload);
    cur.u8(); // reserved
    const length = cur.u32();
    if (length > state.limits.maxInstances) {
        throw new ConverterError("converter_too_many_instances", "PRNT chunk exceeds the instance cap.");
    }
    const bytes = length * 4;
    cur.ensure(bytes * 2);
    const children = decodeReferences(payload.subarray(cur.offset, cur.offset + bytes), length);
    cur.offset += bytes;
    const parents = decodeReferences(payload.subarray(cur.offset, cur.offset + bytes), length);
    cur.offset += bytes;
    if (cur.offset !== payload.length) throw new ConverterError("converter_corrupt_file", "Trailing PRNT bytes.");
    for (let i = 0; i < length; i++) {
        const instance = state.instances.get(String(children[i]));
        if (!instance) continue;
        const parentRef = parents[i];
        instance.parentId = parentRef === -1 ? null : String(parentRef);
    }
}

function parseMetaChunk(payload, state) {
    const cur = new BufferCursor(payload);
    const length = cur.u32();
    if (length > 10000) throw new ConverterError("converter_corrupt_file", "META chunk too large.");
    for (let i = 0; i < length; i++) {
        const key = cur.str();
        const value = cur.str();
        state.metadata[key] = value;
    }
    if (cur.offset !== payload.length) throw new ConverterError("converter_corrupt_file", "Trailing META bytes.");
}

function parseSstrChunk(payload, state) {
    const cur = new BufferCursor(payload);
    const version = cur.i32();
    if (version !== 0) throw new ConverterError("converter_corrupt_file", "Unsupported SSTR version.");
    const length = cur.u32();
    if (length > state.limits.maxInstances * 4 + 1000) {
        throw new ConverterError("converter_corrupt_file", "SSTR chunk too large.");
    }
    for (let i = 0; i < length; i++) {
        cur.ensure(16);
        cur.offset += 16;
        state.sharedStrings.push(cur.str());
    }
    if (cur.offset !== payload.length) throw new ConverterError("converter_corrupt_file", "Trailing SSTR bytes.");
}

function parseRobloxBinary(buffer, options = {}) {
    const limits = resolveLimits(options.limits);
    if (buffer.length < 32) {
        throw new ConverterError("converter_invalid_magic", "Binary Roblox file is too short.");
    }
    if (!buffer.subarray(0, BINARY_MAGIC.length).equals(BINARY_MAGIC)) {
        throw new ConverterError("converter_invalid_magic", "Binary Roblox signature is invalid.");
    }
    const version = buffer.readUInt16LE(14);
    if (version !== 0) {
        throw new ConverterError("converter_unsupported_chunk", `Unsupported binary format version ${version}.`);
    }
    const classCount = buffer.readUInt32LE(16);
    const instanceCount = buffer.readUInt32LE(20);
    if (classCount > limits.maxInstances * 2 || instanceCount > limits.maxInstances) {
        throw new ConverterError("converter_too_many_instances", "Header instance count exceeds the cap.");
    }
    const state = {
        limits,
        instances: new Map(),
        classMap: new Map(),
        metadata: {},
        sharedStrings: []
    };
    const budget = { total: 0 };
    let offset = 32;
    let ended = false;
    const known = new Set(["META", "SSTR", "INST", "PROP", "PRNT", "END."]);

    while (offset < buffer.length) {
        if (offset + 16 > buffer.length) {
            throw new ConverterError("converter_corrupt_file", "Truncated chunk header.");
        }
        const name = buffer.toString("latin1", offset, offset + 4);
        const compressedLength = buffer.readUInt32LE(offset + 4);
        const uncompressedLength = buffer.readUInt32LE(offset + 8);
        const reserved = buffer.readUInt32LE(offset + 12);
        offset += 16;
        if (name === "END.") {
            ended = true;
            break;
        }
        if (name === "ENCR") {
            throw new ConverterError("converter_encrypted_chunk", "Encrypted chunks are not supported.");
        }
        if (!known.has(name)) {
            throw new ConverterError("converter_unsupported_chunk", `Unsupported chunk ${name}.`);
        }
        if (reserved !== 0) {
            throw new ConverterError("converter_unsupported_chunk", "Chunk has non-zero reserved flags.");
        }
        const payloadLength = compressedLength === 0 ? uncompressedLength : compressedLength;
        if (offset + payloadLength > buffer.length) {
            throw new ConverterError("converter_corrupt_file", "Truncated chunk payload.");
        }
        const rawPayload = buffer.subarray(offset, offset + payloadLength);
        offset += payloadLength;
        let payload;
        if (compressedLength === 0) {
            if (uncompressedLength > limits.maxDecompressedBytes) {
                throw new ConverterError("converter_decompression_bomb", "Chunk exceeds the decompression size cap.");
            }
            budget.total += uncompressedLength;
            if (budget.total > limits.maxDecompressedBytes) {
                throw new ConverterError("converter_decompression_bomb", "File exceeds the decompression size cap.");
            }
            payload = rawPayload;
        } else {
            payload = decompressChunk(rawPayload, uncompressedLength, limits, budget);
        }
        if (name === "META") parseMetaChunk(payload, state);
        else if (name === "SSTR") parseSstrChunk(payload, state);
        else if (name === "INST") parseInstChunk(payload, state);
        else if (name === "PROP") parsePropChunk(payload, state);
        else if (name === "PRNT") parsePrntChunk(payload, state);
    }
    if (!ended) {
        throw new ConverterError("converter_corrupt_file", "Binary file is missing the END chunk.");
    }
    const instances = [...state.instances.values()];
    const byId = new Map(instances.map((instance) => [instance.id, instance]));
    return finalizeParsed({
        fileFormat: options.fileFormat || "rbxl",
        containerFormat: "binary",
        instances,
        byId,
        metadata: state.metadata,
        sharedStrings: state.sharedStrings
    });
}

function finalizeParsed({ fileFormat, containerFormat, instances, byId, metadata, sharedStrings }) {
    const childrenMap = new Map();
    for (const instance of instances) {
        instance.childrenIds = [];
    }
    for (const instance of instances) {
        if (instance.parentId !== null && instance.parentId !== undefined) {
            const parent = byId.get(instance.parentId);
            if (parent) {
                parent.childrenIds.push(instance.id);
            } else {
                instance.parentId = null;
            }
        }
    }
    for (const instance of instances) {
        childrenMap.set(instance.id, instance.childrenIds);
    }
    // Compute paths iteratively from roots, breaking any cycles defensively.
    const roots = instances.filter((instance) => instance.parentId === null);
    const stack = [];
    for (let i = roots.length - 1; i >= 0; i--) {
        stack.push({ instance: roots[i], parentPath: "" });
    }
    const seen = new Set();
    while (stack.length) {
        const { instance, parentPath } = stack.pop();
        if (seen.has(instance.id)) {
            instance.parentId = null;
            continue;
        }
        seen.add(instance.id);
        const safeName = String(instance.name || instance.className || "Instance").replace(/[\r\n\t]+/g, " ");
        instance.path = parentPath ? `${parentPath}.${safeName}` : safeName;
        for (let i = instance.childrenIds.length - 1; i >= 0; i--) {
            const child = byId.get(instance.childrenIds[i]);
            if (child && !seen.has(child.id)) {
                stack.push({ instance: child, parentPath: instance.path });
            }
        }
    }
    for (const instance of instances) {
        if (!instance.path) {
            instance.parentId = null;
            instance.path = String(instance.name || instance.className || "Instance");
        }
        delete instance.childrenIds;
    }
    return {
        fileFormat,
        containerFormat,
        instances,
        byId,
        metadata: metadata || {},
        sharedStrings: sharedStrings || [],
        childrenMap
    };
}

function parseRobloxFile(buffer, options = {}) {
    const fileName = String(options.fileName || "");
    const expectedFormat = fileFormatFromName(fileName);
    if (!expectedFormat) {
        throw new ConverterError("converter_invalid_type", "Unsupported file extension.");
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new ConverterError("converter_empty_file", "File is empty.");
    }
    const binary = isBinaryMagic(buffer);
    const xml = !binary && looksLikeXmlRoblox(buffer);
    if (!binary && !xml) {
        throw new ConverterError("converter_invalid_magic", "File contents are not a valid Roblox file.");
    }
    const extension = extensionOf(fileName);
    if (binary && (extension === ".rbxlx" || extension === ".rbxmx")) {
        throw new ConverterError("converter_extension_mismatch", "Binary content cannot use an XML extension.");
    }
    if (xml && (extension === ".rbxl" || extension === ".rbxm")) {
        throw new ConverterError("converter_extension_mismatch", "XML content cannot use a binary extension.");
    }
    const limits = resolveLimits(options.limits);
    if (binary) {
        return parseRobloxBinary(buffer, { fileFormat: expectedFormat, limits });
    }
    return parseRobloxXml(buffer, { fileFormat: expectedFormat, limits });
}

// ---------------------------------------------------------------------------
// Inspection summary / capped tree
// ---------------------------------------------------------------------------

function skippedReasonForClass(className) {
    if (SKIPPED_REASONS[className]) return SKIPPED_REASONS[className];
    if (GEOMETRY_CLASSES.includes(className)) return null;
    if (CONTAINER_CLASSES.has(className)) return null;
    return "unsupported_class";
}

function computeSkippedSummary(instances) {
    const byClass = {};
    const byReason = {};
    const items = [];
    for (const instance of instances) {
        const reason = skippedReasonForClass(instance.className);
        if (!reason) continue;
        byClass[instance.className] = (byClass[instance.className] || 0) + 1;
        byReason[reason] = (byReason[reason] || 0) + 1;
    }
    for (const className of Object.keys(byClass).sort()) {
        const reason = skippedReasonForClass(className);
        items.push({ className, reason, count: byClass[className] });
    }
    const total = items.reduce((sum, item) => sum + item.count, 0);
    return { total, byClass, byReason, items };
}

function buildInspectResponse(parsed, options = {}) {
    const limits = resolveLimits(options.limits);
    const instances = parsed.instances;
    const byId = parsed.byId;
    const childrenMap = parsed.childrenMap || new Map(instances.map((instance) => [instance.id, []]));
    const classCounts = {};
    for (const instance of instances) {
        classCounts[instance.className] = (classCounts[instance.className] || 0) + 1;
    }
    const isContainer = (instance) => CONTAINER_CLASSES.has(instance.className) || (childrenMap.get(instance.id) || []).length > 0;
    const descendantClassCounts = (id) => {
        const counts = {};
        const stack = [...(childrenMap.get(id) || [])];
        while (stack.length) {
            const childId = stack.pop();
            const child = byId.get(childId);
            if (!child) continue;
            counts[child.className] = (counts[child.className] || 0) + 1;
            const grand = childrenMap.get(childId) || [];
            for (const gid of grand) stack.push(gid);
        }
        return counts;
    };
    const descendantTotal = (id) => {
        let total = 0;
        const stack = [...(childrenMap.get(id) || [])];
        while (stack.length) {
            const childId = stack.pop();
            total += 1;
            const grand = childrenMap.get(childId) || [];
            for (const gid of grand) stack.push(gid);
        }
        return total;
    };
    const roots = instances.filter((instance) => instance.parentId === null);
    let nodeBudget = limits.maxTreeNodes;
    let anyTruncated = false;

    const buildNode = (instance, depth) => {
        if (nodeBudget <= 0) {
            anyTruncated = true;
            return null;
        }
        nodeBudget -= 1;
        const directChildren = childrenMap.get(instance.id) || [];
        const sampleChildren = directChildren
            .slice(0, 5)
            .map((cid) => {
                const child = byId.get(cid);
                return child ? child.name : null;
            })
            .filter(Boolean);
        const containerChildren = directChildren
            .map((cid) => byId.get(cid))
            .filter((child) => child && isContainer(child));
        const node = {
            id: instance.id,
            name: instance.name,
            className: instance.className,
            path: instance.path,
            isContainer: isContainer(instance),
            childCount: directChildren.length,
            totalInstances: descendantTotal(instance.id),
            classCounts: descendantClassCounts(instance.id),
            sampleChildren,
            truncated: false,
            children: []
        };
        if (depth >= limits.maxTreeDepth && containerChildren.length > 0) {
            node.truncated = true;
            anyTruncated = true;
            return node;
        }
        for (const child of containerChildren) {
            if (nodeBudget <= 0) {
                node.truncated = true;
                anyTruncated = true;
                break;
            }
            const childNode = buildNode(child, depth + 1);
            if (!childNode) {
                node.truncated = true;
                anyTruncated = true;
                break;
            }
            node.children.push(childNode);
        }
        return node;
    };

    const treeRoots = roots.filter((instance) => isContainer(instance) || childrenMap.get(instance.id)?.length === 0);
    const tree = [];
    for (const root of treeRoots) {
        const node = buildNode(root, 0);
        if (!node) {
            anyTruncated = true;
            break;
        }
        tree.push(node);
    }
    return {
        totalInstances: instances.length,
        classCounts,
        tree,
        skippedSummary: computeSkippedSummary(instances),
        treeTruncated: anyTruncated
    };
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

function boxMesh(sx, sy, sz) {
    const x = sx / 2, y = sy / 2, z = sz / 2;
    const vertices = [
        [-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z],
        [-x, y, -z], [x, y, -z], [x, y, z], [-x, y, z]
    ];
    const triangles = [
        [0, 1, 2], [0, 2, 3],
        [4, 6, 5], [4, 7, 6],
        [3, 2, 6], [3, 6, 7],
        [1, 0, 4], [1, 4, 5],
        [2, 1, 5], [2, 5, 6],
        [0, 3, 7], [0, 7, 4]
    ];
    return { vertices, triangles };
}

function wedgeMesh(sx, sy, sz) {
    const x = sx / 2, y = sy / 2, z = sz / 2;
    const vertices = [
        [-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z],
        [-x, y, -z], [x, y, -z]
    ];
    const triangles = [
        [0, 1, 2], [0, 2, 3],
        [1, 0, 4], [1, 4, 5],
        [0, 3, 4],
        [1, 5, 2],
        [3, 2, 5], [3, 5, 4]
    ];
    return { vertices, triangles };
}

function cornerWedgeMesh(sx, sy, sz) {
    const x = sx / 2, y = sy / 2, z = sz / 2;
    const vertices = [
        [-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z],
        [-x, y, -z]
    ];
    const triangles = [
        [0, 1, 2], [0, 2, 3],
        [1, 0, 4],
        [0, 3, 4],
        [2, 1, 4],
        [3, 2, 4]
    ];
    return { vertices, triangles };
}

function cylinderMesh(sx, sy, sz, segments = 24) {
    const halfX = sx / 2;
    const ry = sy / 2;
    const rz = sz / 2;
    const vertices = [];
    for (let i = 0; i < segments; i++) {
        const angle = (Math.PI * 2 * i) / segments;
        const y = Math.cos(angle) * ry;
        const z = Math.sin(angle) * rz;
        vertices.push([-halfX, y, z]);
    }
    for (let i = 0; i < segments; i++) {
        const angle = (Math.PI * 2 * i) / segments;
        const y = Math.cos(angle) * ry;
        const z = Math.sin(angle) * rz;
        vertices.push([halfX, y, z]);
    }
    const leftCenter = vertices.push([-halfX, 0, 0]) - 1;
    const rightCenter = vertices.push([halfX, 0, 0]) - 1;
    const triangles = [];
    for (let i = 0; i < segments; i++) {
        const next = (i + 1) % segments;
        const l0 = i, l1 = next;
        const r0 = segments + i, r1 = segments + next;
        triangles.push([l0, l1, r1], [l0, r1, r0]);
        triangles.push([leftCenter, l1, l0]);
        triangles.push([rightCenter, r0, r1]);
    }
    return { vertices, triangles };
}

function ballMesh(sx, sy, sz, latSegments = 8, lonSegments = 16) {
    const rx = sx / 2, ry = sy / 2, rz = sz / 2;
    const vertices = [];
    const triangles = [];
    const bottom = vertices.push([0, -ry, 0]) - 1;
    const ringStart = [];
    for (let lat = 1; lat < latSegments; lat++) {
        const phi = -Math.PI / 2 + (Math.PI * lat) / latSegments;
        const cy = Math.sin(phi);
        const cr = Math.cos(phi);
        ringStart.push(vertices.length);
        for (let lon = 0; lon < lonSegments; lon++) {
            const theta = (Math.PI * 2 * lon) / lonSegments;
            vertices.push([Math.cos(theta) * cr * rx, cy * ry, Math.sin(theta) * cr * rz]);
        }
    }
    const top = vertices.push([0, ry, 0]) - 1;
    const firstRing = ringStart[0];
    for (let lon = 0; lon < lonSegments; lon++) {
        const next = (lon + 1) % lonSegments;
        triangles.push([bottom, firstRing + next, firstRing + lon]);
    }
    for (let r = 0; r < ringStart.length - 1; r++) {
        const a0 = ringStart[r];
        const b0 = ringStart[r + 1];
        for (let lon = 0; lon < lonSegments; lon++) {
            const next = (lon + 1) % lonSegments;
            triangles.push([a0 + lon, a0 + next, b0 + next]);
            triangles.push([a0 + lon, b0 + next, b0 + lon]);
        }
    }
    const lastRing = ringStart[ringStart.length - 1];
    for (let lon = 0; lon < lonSegments; lon++) {
        const next = (lon + 1) % lonSegments;
        triangles.push([top, lastRing + lon, lastRing + next]);
    }
    return { vertices, triangles };
}

function appendMesh(target, mesh) {
    const offset = target.vertices.length;
    for (const v of mesh.vertices) target.vertices.push(v);
    for (const tri of mesh.triangles) {
        target.triangles.push([tri[0] + offset, tri[1] + offset, tri[2] + offset]);
    }
}

function beamMesh(p0, p1, thickness) {
    const dir = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    const length = Math.hypot(dir[0], dir[1], dir[2]);
    if (length < 1e-6) return { vertices: [], triangles: [] };
    const axis = [dir[0] / length, dir[1] / length, dir[2] / length];
    let up = [0, 1, 0];
    if (Math.abs(axis[1]) > 0.9) up = [1, 0, 0];
    const side = [
        axis[1] * up[2] - axis[2] * up[1],
        axis[2] * up[0] - axis[0] * up[2],
        axis[0] * up[1] - axis[1] * up[0]
    ];
    const sideLen = Math.hypot(side[0], side[1], side[2]) || 1;
    const ux = [side[0] / sideLen, side[1] / sideLen, side[2] / sideLen];
    const uy = [
        axis[1] * ux[2] - axis[2] * ux[1],
        axis[2] * ux[0] - axis[0] * ux[2],
        axis[0] * ux[1] - axis[1] * ux[0]
    ];
    const h = thickness / 2;
    const local = [];
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        local.push([
            p0[0] + ux[0] * h * sx + uy[0] * h * sy,
            p0[1] + ux[1] * h * sx + uy[1] * h * sy,
            p0[2] + ux[2] * h * sx + uy[2] * h * sy
        ]);
    }
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        local.push([
            p1[0] + ux[0] * h * sx + uy[0] * h * sy,
            p1[1] + ux[1] * h * sx + uy[1] * h * sy,
            p1[2] + ux[2] * h * sx + uy[2] * h * sy
        ]);
    }
    const box = boxMesh(thickness, length, thickness);
    const vertices = local;
    const triangles = [];
    const offset = 0;
    for (const tri of box.triangles) {
        triangles.push([tri[0] + offset, tri[1] + offset, tri[2] + offset]);
    }
    return { vertices, triangles };
}

function trussMesh(sx, sy, sz) {
    const x = sx / 2, y = sy / 2, z = sz / 2;
    const thickness = Math.max(0.02, Math.min(sx, sy, sz) * 0.1);
    const result = { vertices: [], triangles: [] };
    const corners = [
        [-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z],
        [-x, y, -z], [x, y, -z], [x, y, z], [-x, y, z]
    ];
    const edges = [
        [0, 1], [1, 2], [2, 3], [3, 0],
        [4, 5], [5, 6], [6, 7], [7, 4],
        [0, 4], [1, 5], [2, 6], [3, 7],
        [0, 6], [1, 7], [2, 4], [3, 5]
    ];
    for (const [a, b] of edges) {
        appendMesh(result, beamMesh(corners[a], corners[b], thickness));
    }
    return result;
}

function shapeForInstance(instance) {
    if (instance.className === "WedgePart") return "wedge";
    if (instance.className === "CornerWedgePart") return "cornerwedge";
    if (instance.className === "TrussPart") return "truss";
    if (instance.className === "MeshPart") return "meshpart";
    if (instance.className === "Part") {
        const shape = Number(instance.shape);
        if (shape === 0) return "ball";
        if (shape === 2) return "cylinder";
        if (shape === 3) return "wedge";
        if (shape === 4) return "cornerwedge";
        return "block";
    }
    return null;
}

function meshForInstance(instance, options = {}) {
    const size = Array.isArray(instance.size) ? instance.size : DEFAULT_SIZE;
    const sx = Math.abs(Number(size[0]) || 0) || 0.001;
    const sy = Math.abs(Number(size[1]) || 0) || 0.001;
    const sz = Math.abs(Number(size[2]) || 0) || 0.001;
    const shape = shapeForInstance(instance);
    if (shape === "meshpart") {
        if (!options.meshPartPlaceholders) return null;
        return { mesh: boxMesh(sx, sy, sz), placeholder: true, shape: "meshpart-placeholder" };
    }
    if (shape === "block") return { mesh: boxMesh(sx, sy, sz), placeholder: false, shape: "block" };
    if (shape === "ball") return { mesh: ballMesh(sx, sy, sz), placeholder: false, shape: "ball" };
    if (shape === "cylinder") return { mesh: cylinderMesh(sx, sy, sz), placeholder: false, shape: "cylinder" };
    if (shape === "wedge") return { mesh: wedgeMesh(sx, sy, sz), placeholder: false, shape: "wedge" };
    if (shape === "cornerwedge") return { mesh: cornerWedgeMesh(sx, sy, sz), placeholder: false, shape: "cornerwedge" };
    if (shape === "truss") return { mesh: trussMesh(sx, sy, sz), placeholder: false, shape: "truss" };
    return null;
}

function transformMesh(mesh, cframe) {
    const pos = cframe && Array.isArray(cframe.position) ? cframe.position : [0, 0, 0];
    const m = cframe && Array.isArray(cframe.matrix) ? cframe.matrix : DEFAULT_CFRAME.matrix;
    const px = Number(pos[0]) || 0, py = Number(pos[1]) || 0, pz = Number(pos[2]) || 0;
    const out = new Array(mesh.vertices.length);
    for (let i = 0; i < mesh.vertices.length; i++) {
        const v = mesh.vertices[i];
        const x = Number(v[0]) || 0, y = Number(v[1]) || 0, z = Number(v[2]) || 0;
        out[i] = [
            m[0] * x + m[1] * y + m[2] * z + px,
            m[3] * x + m[4] * y + m[5] * z + py,
            m[6] * x + m[7] * y + m[8] * z + pz
        ];
    }
    return out;
}

// ---------------------------------------------------------------------------
// Filters / options validation
// ---------------------------------------------------------------------------

function parsePatternTerms(value) {
    if (Array.isArray(value)) {
        return value.map((entry) => String(entry || "").trim().toLowerCase()).filter(Boolean).slice(0, 64);
    }
    if (typeof value !== "string") return [];
    return value.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean).slice(0, 64);
}

function normalizeFilters(rawFilters = {}) {
    const raw = rawFilters && typeof rawFilters === "object" ? rawFilters : {};
    const filters = {};
    const idList = (value) => {
        if (!Array.isArray(value)) return undefined;
        return value
            .filter((entry) => typeof entry === "string" || typeof entry === "number")
            .map((entry) => String(entry).slice(0, 128))
            .slice(0, 500);
    };
    if (Array.isArray(raw.selectedIds)) filters.selectedIds = idList(raw.selectedIds);
    if (Array.isArray(raw.includePaths)) filters.includePaths = idList(raw.includePaths);
    if (Array.isArray(raw.classes)) {
        const allowed = new Set(GEOMETRY_CLASSES);
        filters.classes = raw.classes
            .map((entry) => String(entry || "").trim())
            .filter((entry) => allowed.has(entry));
    }
    if (raw.skipTransparent !== undefined) filters.skipTransparent = Boolean(raw.skipTransparent);
    if (raw.excludeInvisible !== undefined) filters.excludeInvisible = Boolean(raw.excludeInvisible);
    if (raw.minTransparency !== undefined && raw.minTransparency !== null && raw.minTransparency !== "") {
        const n = Number(raw.minTransparency);
        if (!Number.isFinite(n) || n < 0 || n > 1) {
            throw new ConverterError("converter_invalid_filters", "minTransparency must be between 0 and 1.");
        }
        filters.minTransparency = n;
    }
    if (raw.includeNamePattern !== undefined) filters.includeNamePattern = raw.includeNamePattern;
    if (raw.excludeNamePattern !== undefined) filters.excludeNamePattern = raw.excludeNamePattern;
    if (raw.bounds !== undefined && raw.bounds !== null) {
        if (typeof raw.bounds !== "object") {
            throw new ConverterError("converter_invalid_filters", "bounds must be an object.");
        }
        const centerX = Number(raw.bounds.centerX);
        const centerY = Number(raw.bounds.centerY);
        const centerZ = Number(raw.bounds.centerZ);
        const radius = Number(raw.bounds.radius);
        if (![centerX, centerY, centerZ, radius].every(Number.isFinite) || radius <= 0) {
            throw new ConverterError("converter_invalid_filters", "bounds requires finite centerX/Y/Z and positive radius.");
        }
        filters.bounds = { centerX, centerY, centerZ, radius };
    }
    if (raw.meshPartPlaceholders !== undefined) filters.meshPartPlaceholders = Boolean(raw.meshPartPlaceholders);
    return filters;
}

function normalizeOptions(rawOptions = {}) {
    const raw = rawOptions && typeof rawOptions === "object" ? rawOptions : {};
    let scale = 1;
    if (raw.scale !== undefined && raw.scale !== null && raw.scale !== "") {
        scale = Number(raw.scale);
        if (!Number.isFinite(scale) || scale <= 0 || scale > 1000) {
            throw new ConverterError("converter_invalid_options", "scale must be a positive finite number.");
        }
    }
    let grouping = "by-model";
    if (raw.grouping !== undefined && raw.grouping !== null && raw.grouping !== "") {
        grouping = String(raw.grouping);
        if (!["by-model", "by-material", "merged"].includes(grouping)) {
            throw new ConverterError("converter_invalid_options", "grouping must be by-model, by-material, or merged.");
        }
    }
    let outputFormat = "zip";
    if (raw.outputFormat !== undefined && raw.outputFormat !== null && raw.outputFormat !== "") {
        outputFormat = String(raw.outputFormat);
        if (!["zip", "obj"].includes(outputFormat)) {
            throw new ConverterError("converter_invalid_options", "outputFormat must be zip or obj.");
        }
    }
    return {
        scale,
        centerOrigin: Boolean(raw.centerOrigin),
        grouping,
        includeMtl: raw.includeMtl === undefined ? true : Boolean(raw.includeMtl),
        outputFormat,
        meshPartPlaceholders: raw.meshPartPlaceholders === true,
        dryRun: raw.dryRun === true || raw.summaryOnly === true
    };
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function materialKeyFor(instance) {
    const color = Array.isArray(instance.color) ? instance.color : DEFAULT_COLOR;
    const r = Math.max(0, Math.min(255, Math.round(Number(color[0]) || 0)));
    const g = Math.max(0, Math.min(255, Math.round(Number(color[1]) || 0)));
    const b = Math.max(0, Math.min(255, Math.round(Number(color[2]) || 0)));
    const tRaw = Number(instance.transparency);
    const transparency = Number.isFinite(tRaw) ? Math.max(0, Math.min(1, tRaw)) : 0;
    const matRaw = instance.material === null || instance.material === undefined ? "default" : String(instance.material);
    const mat = matRaw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24) || "default";
    const hex = [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
    return {
        key: `${hex}_${transparency.toFixed(3)}_${mat}`,
        name: `mat_${hex}_${transparency.toFixed(3)}_${mat}`,
        r, g, b, transparency, material: matRaw,
        alpha: Math.max(0, Math.min(1, 1 - transparency))
    };
}

function sanitizeObjName(value, fallback = "object") {
    const cleaned = String(value || "")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/[^\w .-]+/g, "_")
        .trim()
        .slice(0, 80);
    return cleaned || fallback;
}

function safeDownloadStem(fileName) {
    const base = path.basename(String(fileName || "model").replace(/\\/g, "/")).replace(/\.[^.]+$/, "");
    const cleaned = base
        .replace(/[\\/:*?"<>|\r\n\x00-\x1f]/g, "_")
        .replace(/\s+/g, " ")
        .replace(/^\.+/, "")
        .replace(/\.+$/, "")
        .trim()
        .slice(0, 80);
    return cleaned || "model";
}

function exportParsed(parsed, rawFilters = {}, rawOptions = {}, limitsInput = {}) {
    const limits = resolveLimits(limitsInput);
    const filters = normalizeFilters(rawFilters);
    const options = normalizeOptions(rawOptions);
    if (filters.meshPartPlaceholders !== undefined) {
        options.meshPartPlaceholders = filters.meshPartPlaceholders || options.meshPartPlaceholders;
    }
    const instances = parsed.instances;
    const byId = parsed.byId;
    const childrenMap = parsed.childrenMap || new Map();
    const instanceById = byId;

    // Resolve selected subtrees.
    const selectedRoots = new Set();
    const addSubtree = (rootId) => {
        if (!instanceById.has(rootId)) return;
        selectedRoots.add(rootId);
    };
    const selectedIds = Array.isArray(filters.selectedIds) ? filters.selectedIds : null;
    const includePaths = Array.isArray(filters.includePaths) ? filters.includePaths : null;
    if ((selectedIds && selectedIds.length) || (includePaths && includePaths.length)) {
        for (const id of selectedIds || []) addSubtree(id);
        for (const p of includePaths || []) {
            const lower = p.toLowerCase();
            for (const inst of instances) {
                if (inst.path === p || inst.path.toLowerCase() === lower || inst.name.toLowerCase() === lower) {
                    addSubtree(inst.id);
                }
            }
        }
    } else {
        const workspaces = instances.filter((inst) => inst.className === "Workspace");
        if (workspaces.length) {
            for (const ws of workspaces) addSubtree(ws.id);
        } else {
            for (const root of instances.filter((inst) => inst.parentId === null)) addSubtree(root.id);
        }
    }
    const selectedSet = new Set();
    for (const rootId of selectedRoots) {
        const stack = [rootId];
        while (stack.length) {
            const id = stack.pop();
            if (selectedSet.has(id)) continue;
            selectedSet.add(id);
            for (const childId of childrenMap.get(id) || []) stack.push(childId);
        }
    }

    const classAllowlist = Array.isArray(filters.classes)
        ? new Set(filters.classes)
        : null;
    const skipTransparent = filters.skipTransparent !== undefined
        ? filters.skipTransparent
        : filters.excludeInvisible !== undefined
            ? filters.excludeInvisible
            : true;
    const minTransparency = filters.minTransparency;
    const includeTerms = parsePatternTerms(filters.includeNamePattern);
    const excludeTerms = parsePatternTerms(filters.excludeNamePattern);
    const bounds = filters.bounds || null;
    const skippedMap = new Map();
    const recordSkip = (className, reason) => {
        const key = `${className}\u0000${reason}`;
        const existing = skippedMap.get(key);
        if (existing) existing.count += 1;
        else skippedMap.set(key, { className, reason, count: 1 });
    };

    const includedParts = [];
    let totalTriangles = 0;
    const materials = new Map();
    const groupsByModel = new Map();

    const nearestModelPath = (instance) => {
        let current = instance;
        const visited = new Set();
        while (current) {
            if (current.className === "Model") return current.path;
            if (!current.parentId || visited.has(current.id)) break;
            visited.add(current.id);
            current = instanceById.get(current.parentId);
        }
        return "Workspace";
    };

    // Traverse in stable instance order.
    for (const instance of instances) {
        if (!selectedSet.has(instance.id)) continue;
        const className = instance.className;
        if (!GEOMETRY_CLASSES.includes(className)) {
            const reason = skippedReasonForClass(className);
            if (reason) recordSkip(className, reason);
            continue;
        }
        if (classAllowlist && !classAllowlist.has(className)) {
            recordSkip(className, "class_filtered");
            continue;
        }
        const transparencyRaw = Number(instance.transparency);
        const transparency = Number.isFinite(transparencyRaw) ? Math.max(0, Math.min(1, transparencyRaw)) : 0;
        if (skipTransparent && transparency >= 1) {
            recordSkip(className, "transparent");
            continue;
        }
        if (minTransparency !== undefined && transparency >= minTransparency) {
            recordSkip(className, "transparency_threshold");
            continue;
        }
        const nameLower = String(instance.name || "").toLowerCase();
        if (includeTerms.length && !includeTerms.some((term) => nameLower.includes(term))) {
            recordSkip(className, "name_not_included");
            continue;
        }
        if (excludeTerms.length && excludeTerms.some((term) => nameLower.includes(term))) {
            recordSkip(className, "name_excluded");
            continue;
        }
        if (bounds) {
            const pos = instance.cframe && instance.cframe.position ? instance.cframe.position : [0, 0, 0];
            const dx = (Number(pos[0]) || 0) - bounds.centerX;
            const dy = (Number(pos[1]) || 0) - bounds.centerY;
            const dz = (Number(pos[2]) || 0) - bounds.centerZ;
            if (Math.hypot(dx, dy, dz) > bounds.radius) {
                recordSkip(className, "out_of_bounds");
                continue;
            }
        }
        const built = meshForInstance(instance, options);
        if (!built) {
            recordSkip(className, SKIPPED_REASONS[className] || "unsupported_class");
            continue;
        }
        const worldVertices = transformMesh(built.mesh, instance.cframe);
        const triCount = built.mesh.triangles.length;
        if (totalTriangles + triCount > limits.maxOutputTriangles) {
            throw new ConverterError("converter_too_many_triangles", "Export exceeds the output triangle budget.");
        }
        totalTriangles += triCount;
        const mat = materialKeyFor(instance);
        materials.set(mat.key, mat);
        includedParts.push({
            instance,
            shape: built.shape,
            placeholder: built.placeholder,
            vertices: worldVertices,
            triangles: built.mesh.triangles,
            material: mat,
            trianglesCount: triCount
        });
    }

    // Center + scale.
    let boundsMin = [Infinity, Infinity, Infinity];
    let boundsMax = [-Infinity, -Infinity, -Infinity];
    for (const part of includedParts) {
        for (const v of part.vertices) {
            if (v[0] < boundsMin[0]) boundsMin[0] = v[0];
            if (v[1] < boundsMin[1]) boundsMin[1] = v[1];
            if (v[2] < boundsMin[2]) boundsMin[2] = v[2];
            if (v[0] > boundsMax[0]) boundsMax[0] = v[0];
            if (v[1] > boundsMax[1]) boundsMax[1] = v[1];
            if (v[2] > boundsMax[2]) boundsMax[2] = v[2];
        }
    }
    const hasBounds = includedParts.length > 0;
    if (!hasBounds) {
        boundsMin = [0, 0, 0];
        boundsMax = [0, 0, 0];
    }
    const center = [
        (boundsMin[0] + boundsMax[0]) / 2,
        (boundsMin[1] + boundsMax[1]) / 2,
        (boundsMin[2] + boundsMax[2]) / 2
    ];
    const scale = options.scale;
    for (const part of includedParts) {
        for (let i = 0; i < part.vertices.length; i++) {
            const v = part.vertices[i];
            const x = options.centerOrigin ? v[0] - center[0] : v[0];
            const y = options.centerOrigin ? v[1] - center[1] : v[1];
            const z = options.centerOrigin ? v[2] - center[2] : v[2];
            part.vertices[i] = [x * scale, y * scale, z * scale];
        }
    }
    const outMin = [
        (options.centerOrigin ? boundsMin[0] - center[0] : boundsMin[0]) * scale,
        (options.centerOrigin ? boundsMin[1] - center[1] : boundsMin[1]) * scale,
        (options.centerOrigin ? boundsMin[2] - center[2] : boundsMin[2]) * scale
    ];
    const outMax = [
        (options.centerOrigin ? boundsMax[0] - center[0] : boundsMax[0]) * scale,
        (options.centerOrigin ? boundsMax[1] - center[1] : boundsMax[1]) * scale,
        (options.centerOrigin ? boundsMax[2] - center[2] : boundsMax[2]) * scale
    ];

    // Group parts.
    const groups = [];
    if (options.grouping === "merged") {
        groups.push({ name: "model", parts: includedParts });
    } else if (options.grouping === "by-material") {
        const map = new Map();
        for (const part of includedParts) {
            let group = map.get(part.material.key);
            if (!group) {
                group = { name: sanitizeObjName(part.material.name, "material"), parts: [] };
                map.set(part.material.key, group);
                groups.push(group);
            }
            group.parts.push(part);
        }
    } else {
        const map = new Map();
        for (const part of includedParts) {
            const modelPath = nearestModelPath(part.instance);
            let group = map.get(modelPath);
            if (!group) {
                group = { name: sanitizeObjName(modelPath, "model"), parts: [] };
                map.set(modelPath, group);
                groups.push(group);
            }
            group.parts.push(part);
        }
    }
    // Ensure unique OBJ object names.
    const usedNames = new Map();
    for (const group of groups) {
        const base = group.name;
        const count = usedNames.get(base) || 0;
        usedNames.set(base, count + 1);
        group.name = count === 0 ? base : `${base}_${count + 1}`;
    }

    const objLines = [
        "# Avarixen Roblox Converter (Stage 1)",
        `# source: ${sanitizeObjName(parsed.fileName || "model")}`,
        `# units scale: ${scale}`
    ];
    if (options.includeMtl) objLines.push("mtllib model.mtl");
    let vertexOffset = 1;
    for (const group of groups) {
        objLines.push(`o ${group.name}`);
        for (const part of group.parts) {
            if (options.includeMtl) objLines.push(`usemtl ${part.material.name}`);
            for (const v of part.vertices) {
                objLines.push(`v ${v[0].toFixed(6)} ${v[1].toFixed(6)} ${v[2].toFixed(6)}`);
            }
            for (const tri of part.triangles) {
                objLines.push(`f ${tri[0] + vertexOffset} ${tri[1] + vertexOffset} ${tri[2] + vertexOffset}`);
            }
            vertexOffset += part.vertices.length;
        }
    }
    const obj = `${objLines.join("\n")}\n`;

    let mtl = "";
    if (options.includeMtl) {
        const mtlLines = ["# Avarixen Roblox Converter materials"];
        for (const mat of materials.values()) {
            mtlLines.push(`newmtl ${mat.name}`);
            mtlLines.push("Ka 0.000000 0.000000 0.000000");
            mtlLines.push(`Kd ${(mat.r / 255).toFixed(6)} ${(mat.g / 255).toFixed(6)} ${(mat.b / 255).toFixed(6)}`);
            mtlLines.push("Ks 0.000000 0.000000 0.000000");
            mtlLines.push(`d ${mat.alpha.toFixed(6)}`);
            mtlLines.push("illum 1");
            mtlLines.push("");
        }
        mtl = `${mtlLines.join("\n")}`;
    }

    const skipped = [...skippedMap.values()].sort((a, b) =>
        a.className.localeCompare(b.className) || a.reason.localeCompare(b.reason)
    );
    const skippedByClass = {};
    const skippedByReason = {};
    for (const entry of skipped) {
        skippedByClass[entry.className] = (skippedByClass[entry.className] || 0) + entry.count;
        skippedByReason[entry.reason] = (skippedByReason[entry.reason] || 0) + entry.count;
    }
    const skippedTotal = skipped.reduce((sum, entry) => sum + entry.count, 0);
    const partsReport = includedParts.map((part) => ({
        id: part.instance.id,
        name: part.instance.name,
        className: part.instance.className,
        path: part.instance.path,
        shape: part.shape,
        placeholder: part.placeholder,
        triangles: part.trianglesCount,
        material: part.material.name,
        color: [part.material.r, part.material.g, part.material.b],
        transparency: part.material.transparency,
        materialToken: part.material.material
    }));
    const summary = {
        includedParts: includedParts.length,
        triangles: totalTriangles,
        vertices: vertexOffset - 1,
        materials: materials.size,
        groups: groups.length,
        skippedTotal,
        skipped,
        skippedByClass,
        skippedByReason,
        bounds: {
            min: outMin,
            max: outMax,
            center: options.centerOrigin ? [0, 0, 0] : center.map((v) => v * scale),
            size: [
                (outMax[0] - outMin[0]),
                (outMax[1] - outMin[1]),
                (outMax[2] - outMin[2])
            ]
        }
    };
    const report = {
        generator: "Avarixen Roblox Converter",
        stage: "stage-1",
        file: {
            name: parsed.fileName,
            format: parsed.fileFormat,
            containerFormat: parsed.containerFormat,
            totalInstances: instances.length
        },
        filters: {
            selectedIds: filters.selectedIds || [],
            includePaths: filters.includePaths || [],
            classes: filters.classes || null,
            skipTransparent,
            minTransparency: minTransparency === undefined ? null : minTransparency,
            includeNamePattern: parsePatternTerms(filters.includeNamePattern),
            excludeNamePattern: parsePatternTerms(filters.excludeNamePattern),
            bounds: bounds || null,
            meshPartPlaceholders: options.meshPartPlaceholders
        },
        options: {
            scale,
            centerOrigin: options.centerOrigin,
            grouping: options.grouping,
            includeMtl: options.includeMtl,
            outputFormat: options.outputFormat
        },
        summary,
        skipped,
        parts: partsReport
    };

    return { obj, mtl, report, summary, options, filters };
}

// ---------------------------------------------------------------------------
// Worker job entry
// ---------------------------------------------------------------------------

async function runConverterJob(job) {
    if (!job || typeof job !== "object") {
        throw new ConverterError("converter_invalid_request", "Invalid converter job.");
    }
    if (job.action === "inspect") {
        const buffer = await fsp.readFile(job.inputPath);
        const parsed = parseRobloxFile(buffer, {
            fileName: job.fileName,
            limits: job.limits
        });
        const inspect = buildInspectResponse(parsed, { limits: job.limits });
        const session = {
            version: 1,
            fileName: job.fileName,
            fileFormat: parsed.fileFormat,
            containerFormat: parsed.containerFormat,
            expiresAt: job.expiresAt,
            metadata: parsed.metadata,
            instances: parsed.instances
        };
        await fsp.mkdir(job.jobDir, { recursive: true });
        await fsp.writeFile(path.join(job.jobDir, "session.json"), JSON.stringify(session));
        return {
            fileName: job.fileName,
            fileFormat: parsed.fileFormat,
            containerFormat: parsed.containerFormat,
            totalInstances: inspect.totalInstances,
            classCounts: inspect.classCounts,
            tree: inspect.tree,
            skippedSummary: inspect.skippedSummary,
            treeTruncated: inspect.treeTruncated
        };
    }
    if (job.action === "export") {
        const sessionPath = path.join(job.jobDir, "session.json");
        let session;
        try {
            session = JSON.parse(await fsp.readFile(sessionPath, "utf8"));
        } catch {
            throw new ConverterError("converter_job_not_found", "Conversion job was not found.", { status: 404 });
        }
        if (session.expiresAt && Date.now() > Number(session.expiresAt)) {
            throw new ConverterError("converter_job_expired", "Conversion job expired.", { status: 410 });
        }
        const parsed = finalizeParsed({
            fileFormat: session.fileFormat,
            containerFormat: session.containerFormat,
            instances: session.instances || [],
            byId: new Map((session.instances || []).map((instance) => [instance.id, instance])),
            metadata: session.metadata || {},
            sharedStrings: []
        });
        const result = exportParsed(parsed, job.filters, job.options, job.limits);
        if (result.options.dryRun) {
            return {
                dryRun: true,
                summary: result.summary,
                report: result.report
            };
        }
        const stem = safeDownloadStem(session.fileName);
        if (result.options.outputFormat === "zip") {
            const zip = new JSZip();
            zip.file("model.obj", result.obj);
            if (result.options.includeMtl && result.mtl) zip.file("model.mtl", result.mtl);
            zip.file("report.json", JSON.stringify(result.report, null, 2));
            const buffer = await zip.generateAsync({
                type: "nodebuffer",
                compression: "DEFLATE",
                compressionOptions: { level: 6 }
            });
            await fsp.writeFile(path.join(job.jobDir, "output.zip"), buffer);
            return {
                outputFile: "output.zip",
                size: buffer.length,
                contentType: "application/zip",
                downloadName: `${stem}_converted.zip`,
                summary: result.summary,
                report: result.report
            };
        }
        await fsp.writeFile(path.join(job.jobDir, "output.obj"), result.obj);
        return {
            outputFile: "output.obj",
            size: Buffer.byteLength(result.obj, "utf8"),
            contentType: "text/plain; charset=utf-8",
            downloadName: `${stem}_converted.obj`,
            summary: result.summary,
            report: result.report
        };
    }
    throw new ConverterError("converter_invalid_request", "Unknown converter job action.");
}

module.exports = {
    ALLOWED_EXTENSIONS,
    BINARY_MAGIC,
    GEOMETRY_CLASSES,
    DEFAULT_LIMITS,
    ConverterError,
    resolveLimits,
    extensionOf,
    fileFormatFromName,
    isBinaryMagic,
    looksLikeXmlRoblox,
    parseXmlDocument,
    parseRobloxXml,
    parseRobloxBinary,
    parseRobloxFile,
    lz4DecompressBlock,
    buildInspectResponse,
    computeSkippedSummary,
    normalizeFilters,
    normalizeOptions,
    parsePatternTerms,
    exportParsed,
    runConverterJob,
    safeDownloadStem
};
