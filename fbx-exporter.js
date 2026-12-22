"use strict";

// Binary FBX 7.4 exporter. Builds a Three.js scene from the avatar OBJ/MTL and
// serializes it with @comfyorg/fbx-exporter-three. The output is a genuine
// binary .fbx ("Kaydara FBX Binary") that Blender, Unity, Unreal, F3D and other
// importers accept, unlike ASCII FBX which many tools reject.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { PNG } = require("pngjs");
const { isBodyGroup } = require("./obj-utils");
const {
    computeRig,
    parseObjString,
    readCachedAvatarMeta,
    assertObjTextLimits
} = require("./auto-rig");
const { deriveHasLayeredClothing, countAccessoryAssets } = require("./avatar-assets");
const { effectiveSubdivisionLevel, MAX_OUTPUT_FACES_FBX } = require("./conversion-budget");
const { parsePositiveNumber } = require("./config");
const profile = require("./profiler");

const DEFAULT_MAX_TEXTURE_PIXELS = 4096 * 4096;
const DEFAULT_MAX_JOB_TEXTURE_PIXELS = 64 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let THREE = null;
let FBXExporter = null;
let modulesPromise = null;

async function loadDefaultModules() {
    const [threeMod, fbxMod] = await Promise.all([
        import("three"),
        import("@comfyorg/fbx-exporter-three")
    ]);
    return { THREE: threeMod, FBXExporter: fbxMod.FBXExporter };
}

async function ensureModules(loader = loadDefaultModules) {
    if (THREE && FBXExporter) {
        return { THREE, FBXExporter };
    }

    if (!modulesPromise) {
        modulesPromise = Promise.resolve()
            .then(() => loader())
            .then((modules) => {
                if (!modules || !modules.THREE || !modules.FBXExporter) {
                    throw new Error("FBX conversion modules are unavailable");
                }
                THREE = modules.THREE;
                FBXExporter = modules.FBXExporter;
                return { THREE, FBXExporter };
            })
            .catch((error) => {
                THREE = null;
                FBXExporter = null;
                modulesPromise = null;
                throw error;
            });
    }

    return modulesPromise;
}

function __resetModulesForTests() {
    THREE = null;
    FBXExporter = null;
    modulesPromise = null;
}

function parsePngDimensions(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 24) {
        return null;
    }
    if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
        return null;
    }
    const ihdrLength = buf.readUInt32BE(8);
    const ihdrType = buf.toString("ascii", 12, 16);
    if (ihdrLength !== 13 || ihdrType !== "IHDR") {
        return null;
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (!width || !height) {
        return null;
    }
    return { width, height };
}

function pixelsWithinLimit(width, height, limit) {
    if (!Number.isFinite(limit) || limit <= 0 || width <= 0 || height <= 0) {
        return false;
    }
    return width <= Math.floor(limit / height);
}

function parseObj(text) {
    const positions = [];
    const normals = [];
    const uvs = [];
    const colors = [];
    const polygons = [];
    let currentMaterial = null;
    let currentGroup = null;
    let currentObject = null;

    const finite = (value, label) => {
        const number = Number(value);
        if (!Number.isFinite(number)) {
            throw new Error(`FBX conversion failed: invalid ${label} in the OBJ.`);
        }
        return number;
    };

    const resolveIndex = (raw, count) => {
        if (raw === undefined || raw === "") {
            return null;
        }
        const index = Number(raw);
        if (!Number.isInteger(index) || index === 0) {
            return null;
        }
        return index > 0 ? index - 1 : count + index;
    };

    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();

        if (!line || line.startsWith("#")) {
            continue;
        }

        const parts = line.split(/\s+/);
        const tag = parts[0];

        if (tag === "v") {
            positions.push([
                finite(parts[1], "vertex"),
                finite(parts[2], "vertex"),
                finite(parts[3], "vertex")
            ]);
            colors.push(parts.length >= 7
                ? [
                    finite(parts[4], "vertex color"),
                    finite(parts[5], "vertex color"),
                    finite(parts[6], "vertex color"),
                    parts.length >= 8 ? finite(parts[7], "vertex color") : 1
                ]
                : [1, 1, 1, 1]);
        } else if (tag === "vn") {
            normals.push([
                finite(parts[1], "normal"),
                finite(parts[2], "normal"),
                finite(parts[3], "normal")
            ]);
        } else if (tag === "vt") {
            uvs.push([
                finite(parts[1], "UV"),
                parts[2] === undefined ? 0 : finite(parts[2], "UV")
            ]);
        } else if (tag === "usemtl") {
            currentMaterial = parts.slice(1).join(" ") || null;
        } else if (tag === "g") {
            currentGroup = parts.slice(1).join(" ") || null;
        } else if (tag === "o") {
            currentObject = parts.slice(1).join(" ") || null;
            currentGroup = null;
        } else if (tag === "f") {
            if (parts.length < 4) {
                throw new Error("FBX conversion failed: an OBJ face has fewer than three vertices.");
            }

            const corners = [];

            for (let i = 1; i < parts.length; i++) {
                const [vp, vt, vn] = parts[i].split("/");
                const p = resolveIndex(vp, positions.length);
                const t = resolveIndex(vt, uvs.length);
                const n = resolveIndex(vn, normals.length);

                if (p === null || p < 0 || p >= positions.length) {
                    throw new Error("FBX conversion failed: an OBJ face references an invalid vertex index.");
                }
                if (vt !== undefined && vt !== "" && (t === null || t < 0 || t >= uvs.length)) {
                    throw new Error("FBX conversion failed: an OBJ face references an invalid UV index.");
                }
                if (vn !== undefined && vn !== "" && (n === null || n < 0 || n >= normals.length)) {
                    throw new Error("FBX conversion failed: an OBJ face references an invalid normal index.");
                }

                corners.push({ p, t, n });
            }

            polygons.push({
                corners,
                material: currentMaterial,
                group: currentGroup || currentObject || "Avatar"
            });
        }
    }

    return { positions, normals, uvs, colors, polygons };
}

function parseMtl(text) {
    const materials = new Map();
    let current = null;

    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();

        if (!line || line.startsWith("#")) {
            continue;
        }

        const parts = line.split(/\s+/);
        const tag = parts[0];

        if (tag === "newmtl") {
            current = {
                name: parts.slice(1).join(" ") || "material",
                Kd: [0.8, 0.8, 0.8],
                map_Kd: null,
                opacity: 1
            };
            materials.set(current.name, current);
        } else if (current && tag === "Kd") {
            const kd = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
            if (kd.every(Number.isFinite)) {
                current.Kd = kd;
            }
        } else if (current && (tag === "map_Kd" || tag === "map_kd")) {
            current.map_Kd = parts.slice(1).join(" ") || null;
        } else if (current && (tag === "d" || tag === "Tr")) {
            const value = Number(parts[parts.length - 1]);
            if (Number.isFinite(value)) {
                const clamped = Math.max(0, Math.min(1, value));
                current.opacity = tag === "Tr" ? 1 - clamped : clamped;
            }
        }
    }

    return materials;
}

function resolveTexture(assetDir, filename) {
    if (!filename) {
        return null;
    }

    const resolved = path.resolve(assetDir, filename);
    const root = path.resolve(assetDir);

    // Never read outside the downloaded avatar folder.
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
        return null;
    }

    return resolved;
}

async function loadTexture(assetDir, filename, cache = null, options = {}) {
    const resolved = resolveTexture(assetDir, filename);

    if (!resolved) {
        return null;
    }

    const maxTexturePixels = Number.isFinite(options.maxTexturePixels) && options.maxTexturePixels > 0
        ? options.maxTexturePixels
        : DEFAULT_MAX_TEXTURE_PIXELS;
    const pixelBudget = options.pixelBudget || null;
    let reservedPixels = 0;

    try {
        const buf = fs.readFileSync(resolved);
        const hash = crypto.createHash("sha1").update(buf).digest("hex");

        // Reuse an already-decoded texture when another material references
        // identical image bytes. The FBX collector keys textures by object
        // identity, so a shared texture is written once and connected to every
        // material that uses it.
        if (cache && cache.has(hash)) {
            return cache.get(hash);
        }

        // Validate PNG dimensions from IHDR before pngjs allocates a buffer
        // sized by attacker-controlled width/height values.
        const dimensions = parsePngDimensions(buf);
        if (!dimensions) {
            return null;
        }
        const pixels = dimensions.width * dimensions.height;
        if (!pixelsWithinLimit(dimensions.width, dimensions.height, maxTexturePixels)) {
            return null;
        }
        if (pixelBudget) {
            const remaining = pixelBudget.max - pixelBudget.used;
            if (!pixelsWithinLimit(dimensions.width, dimensions.height, remaining)) {
                return null;
            }
            pixelBudget.used += pixels;
            reservedPixels = pixels;
        }

        const png = PNG.sync.read(buf);
        if (!pixelsWithinLimit(png.width, png.height, maxTexturePixels)) {
            if (pixelBudget && reservedPixels > 0) {
                pixelBudget.used -= reservedPixels;
            }
            return null;
        }

        const texture = new THREE.DataTexture(
            new Uint8ClampedArray(png.data),
            png.width,
            png.height,
            THREE.RGBAFormat
        );
        // The FBX exporter uses the texture name as the external file name
        // when embedTextures is false.
        texture.name = path.basename(filename).replace(/\.[^.]+$/, "");

        if (cache) {
            cache.set(hash, texture);
        }
        reservedPixels = 0;

        return texture;
    } catch {
        if (pixelBudget && reservedPixels > 0) {
            pixelBudget.used -= reservedPixels;
        }
        return null;
    }
}

function createBounds() {
    return {
        minX: Infinity,
        maxX: -Infinity,
        minY: Infinity,
        minZ: Infinity,
        maxZ: -Infinity,
        found: false
    };
}

function extendBounds(bounds, x, y, z) {
    bounds.found = true;
    if (x < bounds.minX) bounds.minX = x;
    if (x > bounds.maxX) bounds.maxX = x;
    if (y < bounds.minY) bounds.minY = y;
    if (z < bounds.minZ) bounds.minZ = z;
    if (z > bounds.maxZ) bounds.maxZ = z;
}

function buildPartGeometry({
    T,
    obj,
    offsetX,
    offsetY,
    offsetZ,
    polys,
    fixedGroupName = null,
    recenter = null,
    rigData = null,
    skinFn = null,
    excludeSubdivisionSet,
    safeSubdivision
}) {
    const usedNames = [...new Set(polys.map((poly) => poly.material || "default"))];
    const nameToIndex = new Map(usedNames.map((name, i) => [name, i]));

    const groupCounts = {};
    const skinned = Boolean(rigData && !recenter);

    // Deduplicate by (position, normal, uv, color[, group]) so shared mesh
    // corners emit once while UV seams, hard normals, vertex colors, and
    // per-group skinning stay distinct.
    const vertexMap = new Map();
    const uniqueVertices = [];
    const cornerCache = new Map();
    const midpointCache = new Map();
    let midpointSeq = 0;

    const vertexKey = (c, groupName) => {
        const key =
            `${c.p[0]},${c.p[1]},${c.p[2]}|` +
            `${c.n[0]},${c.n[1]},${c.n[2]}|` +
            `${c.t[0]},${c.t[1]}|` +
            `${c.c[0]},${c.c[1]},${c.c[2]}`;
        return skinned ? `${key}|${groupName}` : key;
    };

    const addVertex = (c, groupName) => {
        const key = vertexKey(c, groupName);
        const existing = vertexMap.get(key);
        if (existing !== undefined) {
            return existing;
        }

        const index = uniqueVertices.length;
        vertexMap.set(key, index);
        const skin = skinned
            ? (skinFn || rigData.skinFor)(groupName, c.raw[0], c.raw[1], c.raw[2])
            : null;
        uniqueVertices.push({
            p: c.p,
            n: c.n,
            t: c.t,
            c: c.c,
            skin
        });
        return index;
    };

    // Pre-count emitted triangles so the index buffer can be allocated once.
    let triangleCount = 0;
    for (const poly of polys) {
        const level =
            isBodyGroup(poly.group || "") &&
            !excludeSubdivisionSet.has(poly.group)
                ? safeSubdivision
                : 0;
        const baseTriangles = Math.max(0, poly.corners.length - 2);
        triangleCount += baseTriangles * Math.pow(4, level);
    }
    const indices = new Uint32Array(triangleCount * 3);
    let indexOffset = 0;

    const cornerData = (poly, cornerIndex) => {
        const idx = poly.corners[cornerIndex];
        const cacheKey = `${idx.p}/${idx.t}/${idx.n}`;
        const cached = cornerCache.get(cacheKey);
        if (cached) {
            return cached;
        }

        const pos = obj.positions[idx.p];

        let n = [0, 1, 0];
        if (idx.n !== null && obj.normals[idx.n]) {
            n = obj.normals[idx.n];
        }

        let uv = [0, 0];
        if (idx.t !== null && obj.uvs[idx.t]) {
            uv = [obj.uvs[idx.t][0], 1 - obj.uvs[idx.t][1]];
        }

        const corner = {
            id: cacheKey,
            p: [
                -(pos[0] - offsetX),
                pos[1] - offsetY,
                -(pos[2] - offsetZ)
            ],
            n: [-n[0], n[1], -n[2]],
            t: uv,
            c: obj.colors[idx.p] || [1, 1, 1, 1],
            // Raw OBJ position, used for skin-weight evaluation.
            raw: [pos[0], pos[1], pos[2]]
        };
        cornerCache.set(cacheKey, corner);
        return corner;
    };

    const midpoint = (c1, c2) => {
        const [first, second] = c1.id < c2.id ? [c1, c2] : [c2, c1];
        const cacheKey = `${first.id}|${second.id}`;
        const cached = midpointCache.get(cacheKey);
        if (cached) {
            return cached;
        }

        const n = [
            (c1.n[0] + c2.n[0]) / 2,
            (c1.n[1] + c2.n[1]) / 2,
            (c1.n[2] + c2.n[2]) / 2
        ];
        const length = Math.hypot(n[0], n[1], n[2]);

        const mid = {
            id: `m${++midpointSeq}`,
            p: [
                (c1.p[0] + c2.p[0]) / 2,
                (c1.p[1] + c2.p[1]) / 2,
                (c1.p[2] + c2.p[2]) / 2
            ],
            n: length > 0
                ? [n[0] / length, n[1] / length, n[2] / length]
                : [0, 1, 0],
            t: [
                (c1.t[0] + c2.t[0]) / 2,
                (c1.t[1] + c2.t[1]) / 2
            ],
            c: [
                (c1.c[0] + c2.c[0]) / 2,
                (c1.c[1] + c2.c[1]) / 2,
                (c1.c[2] + c2.c[2]) / 2,
                (c1.c[3] + c2.c[3]) / 2
            ],
            raw: [
                (c1.raw[0] + c2.raw[0]) / 2,
                (c1.raw[1] + c2.raw[1]) / 2,
                (c1.raw[2] + c2.raw[2]) / 2
            ]
        };
        midpointCache.set(cacheKey, mid);
        return mid;
    };

    const emitTriangle = (c1, c2, c3, mi, level, groupName) => {
        if (level === 0) {
            groupCounts[mi] = (groupCounts[mi] || 0) + 3;
            indices[indexOffset++] = addVertex(c1, groupName);
            indices[indexOffset++] = addVertex(c2, groupName);
            indices[indexOffset++] = addVertex(c3, groupName);
            return;
        }

        const ab = midpoint(c1, c2);
        const bc = midpoint(c2, c3);
        const ca = midpoint(c3, c1);

        emitTriangle(c1, ab, ca, mi, level - 1, groupName);
        emitTriangle(c2, bc, ab, mi, level - 1, groupName);
        emitTriangle(c3, ca, bc, mi, level - 1, groupName);
        emitTriangle(ab, bc, ca, mi, level - 1, groupName);
    };

    for (const poly of polys) {
        const mi = nameToIndex.get(poly.material || "default");
        const c0 = cornerData(poly, 0);
        const groupName = fixedGroupName || poly.group || "Avatar";

        // Mesh quality refines anatomy only; accessories (Handle* groups)
        // and any explicitly excluded groups (e.g. the head) keep their
        // original density.
        const level =
            isBodyGroup(poly.group || "") &&
            !excludeSubdivisionSet.has(poly.group)
                ? safeSubdivision
                : 0;

        // Triangle fan, subdivided when a mesh-quality level is selected.
        for (let i = 1; i < poly.corners.length - 1; i++) {
            emitTriangle(
                c0,
                cornerData(poly, i),
                cornerData(poly, i + 1),
                mi,
                level,
                groupName
            );
        }
    }

    const vertexCount = uniqueVertices.length;
    const positions = new Float32Array(vertexCount * 3);
    const normals = new Float32Array(vertexCount * 3);
    const uvs = new Float32Array(vertexCount * 2);
    const colors = new Float32Array(vertexCount * 3);
    const skinIndices = skinned ? new Uint16Array(vertexCount * 4) : null;
    const skinWeights = skinned ? new Float32Array(vertexCount * 4) : null;

    const recenterX = recenter ? recenter.x : 0;
    const recenterY = recenter ? recenter.y : 0;
    const recenterZ = recenter ? recenter.z : 0;

    for (let i = 0; i < vertexCount; i++) {
        const vertex = uniqueVertices[i];
        const p3 = i * 3;
        positions[p3] = vertex.p[0] - recenterX;
        positions[p3 + 1] = vertex.p[1] - recenterY;
        positions[p3 + 2] = vertex.p[2] - recenterZ;
        normals[p3] = vertex.n[0];
        normals[p3 + 1] = vertex.n[1];
        normals[p3 + 2] = vertex.n[2];
        colors[p3] = vertex.c[0];
        colors[p3 + 1] = vertex.c[1];
        colors[p3 + 2] = vertex.c[2];

        const p2 = i * 2;
        uvs[p2] = vertex.t[0];
        uvs[p2 + 1] = vertex.t[1];

        if (skinned && vertex.skin) {
            const s4 = i * 4;
            skinIndices[s4] = vertex.skin.indices[0];
            skinIndices[s4 + 1] = vertex.skin.indices[1];
            skinIndices[s4 + 2] = vertex.skin.indices[2];
            skinIndices[s4 + 3] = vertex.skin.indices[3];
            skinWeights[s4] = vertex.skin.weights[0];
            skinWeights[s4 + 1] = vertex.skin.weights[1];
            skinWeights[s4 + 2] = vertex.skin.weights[2];
            skinWeights[s4 + 3] = vertex.skin.weights[3];
        }
    }

    const finalIndices = vertexCount <= 65535
        ? new Uint16Array(indices)
        : indices;

    const geometry = new T.BufferGeometry();
    geometry.setAttribute("position", new T.BufferAttribute(positions, 3));
    geometry.setAttribute("normal", new T.BufferAttribute(normals, 3));
    geometry.setAttribute("uv", new T.BufferAttribute(uvs, 2));
    geometry.setAttribute("color", new T.BufferAttribute(colors, 3));

    if (skinned) {
        geometry.setAttribute("skinIndex", new T.BufferAttribute(skinIndices, 4));
        geometry.setAttribute("skinWeight", new T.BufferAttribute(skinWeights, 4));
    }

    geometry.setIndex(new T.BufferAttribute(finalIndices, 1));

    let offset = 0;
    for (let mi = 0; mi < usedNames.length; mi++) {
        const count = groupCounts[mi] || 0;
        if (count > 0) {
            geometry.addGroup(offset, count, mi);
        }
        offset += count;
    }

    return { geometry, usedNames };
};

async function buildFbx({
    objText,
    mtlText,
    assetDir,
    splitParts = false,
    groupName = "Avatar",
    embedTextures = true,
    subdivision = 0,
    excludeSubdivision = [],
    rig = false,
    moreJoints = false,
    bendAccessories = false,
    rigVersion = "classic",
    maxTexturePixels: maxTexturePixelsOption,
    maxJobTexturePixels: maxJobTexturePixelsOption
}) {
    assertObjTextLimits(objText);

    const maxTexturePixels = maxTexturePixelsOption !== undefined
        ? maxTexturePixelsOption
        : parsePositiveNumber(process.env.MAX_TEXTURE_PIXELS, DEFAULT_MAX_TEXTURE_PIXELS);
    const maxJobTexturePixels = maxJobTexturePixelsOption !== undefined
        ? maxJobTexturePixelsOption
        : parsePositiveNumber(process.env.MAX_JOB_TEXTURE_PIXELS, DEFAULT_MAX_JOB_TEXTURE_PIXELS);

    const { THREE: T, FBXExporter } = await ensureModules();

    const obj = await profile.run("fbx_parse", () => parseObj(objText));
    const mtl = mtlText ? parseMtl(mtlText) : new Map();
    const excludeSubdivisionSet = new Set(excludeSubdivision || []);

    // Read cached Roblox metadata once and derive the same layered-clothing
    // gate the GLB/glTF path uses. Missing metadata => "unknown" => fallback.
    const cachedMeta = readCachedAvatarMeta(assetDir);
    const hint =
        cachedMeta &&
        (cachedMeta.playerAvatarType === "R6" || cachedMeta.playerAvatarType === "R15")
            ? cachedMeta.playerAvatarType
            : null;
    const hasLayeredClothing = deriveHasLayeredClothing(
        cachedMeta ? cachedMeta.assets : undefined
    );

    if (hasLayeredClothing !== "unknown") {
        const counts = countAccessoryAssets(cachedMeta.assets);
        const handleCount = new Set(
            obj.polygons
                .map((poly) => poly.group)
                .filter((name) => typeof name === "string" && /^handle/i.test(name))
        ).size;

        if (counts.geometric > 0 && handleCount !== counts.geometric) {
            console.warn(
                `[accessory] hasLayeredClothing=${hasLayeredClothing} ` +
                `recognized=${counts.recognized} layered=${counts.layered} ` +
                `handles=${handleCount} geometricAssets=${counts.geometric} (count mismatch)`
            );
        }
    }

    if (obj.polygons.length === 0) {
        throw new Error("FBX conversion failed: the OBJ has no faces.");
    }

    // Build the same R6/R15 skeleton the GLB exporter uses. `skinFor` returns
    // bone indices/weights from raw OBJ positions, so it is independent of the
    // axis/offset conversion applied below.
    const rigData = rig
        ? await profile.run("fbx_rig", () => computeRig(parseObjString(objText), {
            moreJoints,
            hint,
            bendAccessories,
            hasLayeredClothing,
            rigVersion
        }))
        : null;

    // Even an unrigged FBX should keep split accessory components separate.
    let splitData = rigData;
    if (!splitData) {
        try {
            splitData = await profile.run("fbx_rig", () => computeRig(parseObjString(objText), {
                moreJoints,
                hint,
                bendAccessories,
                hasLayeredClothing,
                rigVersion
            }));
        } catch {
            splitData = null;
        }
    }

    // Match the GLB export: center the body on X/Z and put the feet at y = 0.
    // Only body groups (excluding the head and any excluded groups) are
    // subdivided, so the output-face budget applies to those triangles.
    const baseTriangleCount = obj.polygons.reduce(
        (sum, poly) =>
            sum +
            (isBodyGroup(poly.group || "") &&
            !excludeSubdivisionSet.has(poly.group)
                ? Math.max(1, poly.corners.length - 2)
                : 0),
        0
    );

    // Reduce the level to the (lower) FBX output-face budget before building
    // geometry. The 3.5M hard cap remains the outer bound.
    const safeSubdivision = effectiveSubdivisionLevel(
        baseTriangleCount,
        subdivision,
        MAX_OUTPUT_FACES_FBX
    );

    const { src, offsetX, offsetY, offsetZ } = await profile.run("fbx_bounds", async () => {
        const all = createBounds();
        const body = createBounds();

        for (const poly of obj.polygons) {
            const isBody = isBodyGroup(poly.group || "");

            for (const corner of poly.corners) {
                const pos = obj.positions[corner.p];

                if (!pos) {
                    continue;
                }

                extendBounds(all, pos[0], pos[1], pos[2]);
                if (isBody) {
                    extendBounds(body, pos[0], pos[1], pos[2]);
                }
            }
        }

        const src = body.found ? body : all;
        const offsetX = (src.minX + src.maxX) / 2;
        const offsetY = src.minY;
        const offsetZ = (src.minZ + src.maxZ) / 2;

        return { src, offsetX, offsetY, offsetZ };
    });

    const { matNames, texMap, materialCache, materialFor } = await profile.run("fbx_materials", async () => {
        const matNames = [...new Set(obj.polygons.map((poly) => poly.material || "default"))];

        const texMap = new Map();
        const textureCache = new Map();
        const pixelBudget = { used: 0, max: maxJobTexturePixels };
        for (const name of matNames) {
            const material = mtl.get(name);

            if (material?.map_Kd) {
                const texture = await loadTexture(
                    assetDir,
                    material.map_Kd,
                    textureCache,
                    { maxTexturePixels, pixelBudget }
                );

                if (texture) {
                    texMap.set(name, texture);
                }
            }
        }

        const materialCache = new Map();
        const materialFor = (name) => {
            if (!materialCache.has(name)) {
                const material = mtl.get(name) || { Kd: [0.8, 0.8, 0.8], opacity: 1 };
                const texture = texMap.get(name);
                const opacity = Number.isFinite(material.opacity) ? material.opacity : 1;
                const color = texture
                    ? new T.Color(1, 1, 1)
                    : new T.Color(material.Kd[0], material.Kd[1], material.Kd[2]);

                materialCache.set(name, new T.MeshPhongMaterial({
                    color,
                    map: texture || undefined,
                    vertexColors: true,
                    transparent: opacity < 1,
                    opacity,
                    side: T.DoubleSide
                }));
            }

            return materialCache.get(name);
        };

        return { matNames, texMap, materialCache, materialFor };
    });

    const buildPart = (polys, fixedGroupName = null, recenter = null, skinFn = null) => {
        const { geometry, usedNames } = buildPartGeometry({
            T,
            obj,
            offsetX,
            offsetY,
            offsetZ,
            polys,
            fixedGroupName,
            recenter,
            rigData,
            skinFn,
            excludeSubdivisionSet,
            safeSubdivision
        });
        return { geometry, materials: usedNames.map(materialFor) };
    };

    // Bounding-box centre (FBX space) of a part's polygons.
    const partCenter = (polys) => {
        const box = new T.Box3();
        const v = new T.Vector3();

        for (const poly of polys) {
            for (const idx of poly.corners) {
                const pos = obj.positions[idx.p];
                v.set(
                    -(pos[0] - offsetX),
                    pos[1] - offsetY,
                    -(pos[2] - offsetZ)
                );
                box.expandByPoint(v);
            }
        }

        const center = new T.Vector3();
        box.getCenter(center);
        return center;
    };

    const scene = new T.Scene();

    // Collect the parts to build (one entry per OBJ group in split mode, or a
    // single merged part otherwise).
    const partList = await profile.run("fbx_parts", async () => {
        const partList = [];

        if (splitParts) {
            const splitMaps = new Map();
            const handleSplits = (splitData && splitData.handleSplits) || {};

            for (const [originalName, groups] of Object.entries(handleSplits)) {
                const vertexToSplit = new Map();
                for (const group of groups) {
                    for (const vertex of group.vertexIndices) {
                        vertexToSplit.set(vertex, group.name);
                    }
                }
                splitMaps.set(originalName, vertexToSplit);
            }

            const byGroup = new Map();

            for (const poly of obj.polygons) {
                const originalName = poly.group || "Avatar";
                const splitMap = splitMaps.get(originalName);
                const splitName = splitMap && poly.corners.length
                    ? splitMap.get(poly.corners[0].p)
                    : null;
                const key = splitName || originalName;

                if (!byGroup.has(key)) {
                    byGroup.set(key, []);
                }

                byGroup.get(key).push(poly);
            }

            for (const [name, polys] of byGroup) {
                partList.push({ name, polys });
            }
        } else {
            partList.push({ name: "character_mesh", polys: obj.polygons });
        }

        return partList;
    });

    // A container holds the armature and the (skinned) meshes.
    const container = new T.Group();
    container.name = groupName || "Avatar";
    scene.add(container);

    let skeleton = null;
    const boneByName = {};

    if (rigData) {
        await profile.run("fbx_skeleton", async () => {
            const boneNames = Object.keys(rigData.joints);
            const bones = [];

            for (const name of boneNames) {
                const bone = new T.Bone();
                bone.name = name;
                boneByName[name] = bone;
                bones.push(bone);
            }

            // World head positions in the same space as the geometry (Y-up,
            // 180° around Y, body-centred, feet at 0).
            const head = {};
            for (const name of boneNames) {
                const p = rigData.joints[name];
                head[name] = new T.Vector3(
                    -(p[0] - offsetX),
                    p[1] - offsetY,
                    -(p[2] - offsetZ)
                );
            }

            const childrenOf = {};
            let rootName = null;

            for (const name of boneNames) {
                const parentName = rigData.parentOf[name];

                if (parentName && boneByName[parentName]) {
                    boneByName[parentName].add(boneByName[name]);
                    (childrenOf[parentName] = childrenOf[parentName] || []).push(name);
                } else {
                    rootName = name;
                }
            }

            // Orient each bone's local +Y (head→tail) toward its first child so
            // Blender draws the bones along the limbs instead of pointing them all
            // up. Leaf bones continue the parent's direction. Parents are processed
            // before children, and each child's local position is recomputed in the
            // parent's rotated frame so the joint positions never move.
            const yAxis = new T.Vector3(0, 1, 0);
            const worldQuat = {};
            const dir = new T.Vector3();
            const desired = new T.Quaternion();
            const invParent = new T.Quaternion();

            const parentWorldQuat = (name) =>
                worldQuat[rigData.parentOf[name]] || new T.Quaternion();

            const orient = (name) => {
                const bone = boneByName[name];
                const kids = childrenOf[name] || [];

                if (kids.length) {
                    dir.copy(head[kids[0]]).sub(head[name]);

                    if (dir.lengthSq() < 1e-8) {
                        dir.copy(yAxis).applyQuaternion(parentWorldQuat(name));
                    } else {
                        dir.normalize();
                    }
                } else {
                    // Leaf: keep pointing the way the parent points.
                    dir.copy(yAxis).applyQuaternion(parentWorldQuat(name)).normalize();
                }

                desired.setFromUnitVectors(yAxis, dir);
                worldQuat[name] = desired.clone();

                const parentName = rigData.parentOf[name];

                if (parentName && boneByName[parentName]) {
                    const pq = parentWorldQuat(name);

                    bone.quaternion.copy(pq).invert().multiply(desired);

                    invParent.copy(pq).invert();
                    bone.position
                        .copy(head[name])
                        .sub(head[parentName])
                        .applyQuaternion(invParent);
                } else {
                    bone.position.copy(head[name]);
                    bone.quaternion.copy(desired);
                }

                for (const child of kids) {
                    orient(child);
                }
            };

            if (rootName) {
                orient(rootName);
            }

            container.add(boneByName[rootName]);

            // Bone inverses are captured from the rest pose (after orientation).
            scene.updateMatrixWorld(true);
            skeleton = new T.Skeleton(bones);
        });
    }

    // Scene assembly wraps the per-part geometry spans (fbx_geometry); when
    // nested, stage durations are innermost-first and must not be summed across
    // nesting levels.
    await profile.run("fbx_scene", async () => {
        for (const part of partList) {
            const isHandle = splitParts && rigData && /^handle/i.test(part.name);
            // Layered clothing (R15) spans several body parts and must deform with
            // the skeleton; other handles stay rigid children of one bone.
            const isClothing = !!(isHandle && rigData.isClothingGroup(part.name));

            if (isClothing) {
                // Skinned clothing: generate skin attributes and bind to the
                // skeleton instead of rigidly parenting to a single bone.
                const built = await profile.run("fbx_geometry", () =>
                    buildPart(
                        part.polys,
                        splitParts ? part.name : null,
                        null,
                        (groupName, x, y, z) => rigData.skinClothingFor(x, y, z)
                    )
                );
                const mesh = new T.SkinnedMesh(built.geometry, built.materials);
                mesh.name = part.name;
                mesh.bind(skeleton, new T.Matrix4());
                mesh.frustumCulled = false;
                container.add(mesh);
                continue;
            }

            const handleBone = isHandle ? rigData.handleBoneMap[part.name] : null;
            const recenter = isHandle ? partCenter(part.polys) : null;

            const built = await profile.run("fbx_geometry", () =>
                buildPart(part.polys, splitParts ? part.name : null, recenter)
            );

            let mesh;

            if (rigData && !isHandle) {
                mesh = new T.SkinnedMesh(built.geometry, built.materials);
                mesh.name = part.name;
                // Identity bind matrix: geometry and bones already share the same
                // (FBX) space.
                mesh.bind(skeleton, new T.Matrix4());
                mesh.frustumCulled = false;
                container.add(mesh);
            } else if (isHandle) {
                // Rigid child of the parent bone (not skinned); node transform keeps
                // the centered geometry at its original world position.
                mesh = new T.Mesh(built.geometry, built.materials);
                mesh.name = part.name;
                mesh.frustumCulled = false;

                const bone = handleBone ? boneByName[handleBone] : null;

                if (bone) {
                    mesh.position.copy(bone.worldToLocal(recenter.clone()));
                    mesh.quaternion.copy(
                        bone.getWorldQuaternion(new T.Quaternion()).invert()
                    );
                    bone.add(mesh);
                } else {
                    mesh.position.copy(recenter);
                    container.add(mesh);
                }
            } else {
                mesh = new T.Mesh(built.geometry, built.materials);
                mesh.name = part.name;
                container.add(mesh);
            }
        }
    });

    const exporter = new FBXExporter();
    const fbxBytes = await profile.run("fbx_export", () => exporter.parseSync(scene, {
        binary: true,
        embedTextures,
        // Y-up, Z-forward, unit scale 100: Blender imports metres at the
        // right size instead of treating the model as centimetres.
        preset: "blender"
    }));

    // Return a Buffer view over the exporter's exact ArrayBuffer without
    // copying, so worker_threads can transfer the underlying buffer directly.
    if (fbxBytes instanceof ArrayBuffer) {
        return Buffer.from(fbxBytes);
    }
    return Buffer.from(fbxBytes.buffer, fbxBytes.byteOffset, fbxBytes.byteLength);
}

module.exports = {
    buildFbx,
    buildPartGeometry,
    ensureModules,
    parsePngDimensions,
    __resetModulesForTests
};
