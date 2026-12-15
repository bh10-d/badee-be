import { deflateRawSync } from 'zlib';

// Precomputed IEEE CRC32 table for zero-dependency PKZIP `.3mf` generation
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Zero-dependency PKZIP writer (DEFLATE compressed) for `.3mf` project files. */
export function buildZipArchive(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const compressed = deflateRawSync(raw, { level: 6 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function xmlEscape(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Parses a binary or ASCII STL Buffer into welded indexed vertices + triangles + bounding box.
 */
export function parseStlToIndexedMesh(buf) {
  const isBinary = buf.length >= 84 && 84 + buf.readUInt32LE(80) * 50 === buf.length;
  const vertices = [];
  const vertMap = new Map();
  const triangles = [];
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;

  const internVertex = (x, y, z) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
    const key = `${Math.round(x * 10000)},${Math.round(y * 10000)},${Math.round(z * 10000)}`;
    const found = vertMap.get(key);
    if (found !== undefined) return found;
    const idx = vertices.length / 3;
    vertices.push(x, y, z);
    vertMap.set(key, idx);
    return idx;
  };

  if (isBinary) {
    const triCount = buf.readUInt32LE(80);
    for (let i = 0; i < triCount; i++) {
      const base = 84 + i * 50 + 12;
      const v1 = internVertex(buf.readFloatLE(base), buf.readFloatLE(base + 4), buf.readFloatLE(base + 8));
      const v2 = internVertex(
        buf.readFloatLE(base + 12),
        buf.readFloatLE(base + 16),
        buf.readFloatLE(base + 20),
      );
      const v3 = internVertex(
        buf.readFloatLE(base + 24),
        buf.readFloatLE(base + 28),
        buf.readFloatLE(base + 32),
      );
      if (v1 !== v2 && v2 !== v3 && v3 !== v1) {
        triangles.push([v1, v2, v3, i]);
      }
    }
  } else {
    const text = buf.toString('utf8');
    const re =
      /vertex\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/gi;
    const pts = [];
    let triIdx = 0;
    for (const m of text.matchAll(re)) {
      pts.push([Number(m[1]), Number(m[2]), Number(m[3])]);
      if (pts.length === 3) {
        const v1 = internVertex(pts[0][0], pts[0][1], pts[0][2]);
        const v2 = internVertex(pts[1][0], pts[1][1], pts[1][2]);
        const v3 = internVertex(pts[2][0], pts[2][1], pts[2][2]);
        if (v1 !== v2 && v2 !== v3 && v3 !== v1) {
          triangles.push([v1, v2, v3, triIdx]);
        }
        pts.length = 0;
        triIdx++;
      }
    }
  }

  return {
    vertices,
    triangles,
    bounds: Number.isFinite(minX)
      ? { minX, maxX, minY, maxY, minZ, maxZ }
      : { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 },
  };
}

/**
 * Encodes a single solid-painted BambuStudio/OrcaSlicer TriangleSelector state nibble for a triangle
 * (`extruderIdx` 1-based -> state = extruderIdx):
 * Per BambuStudio `TriangleSelector.cpp`:
 *   state 0 = unpainted
 *   state 1 = 0x4 (1-bit nibble: `0100` -> "4")
 *   state 2 = 0x8 (`1000` -> "8")
 *   state 3..16 = 0xC + ((state-3) << 4) etc. (two-nibble encoding: low nibble 0xC, high nibble state-3)
 * For Bambu/Orca `paint_color` attribute:
 *   extruder 1 -> "4", extruder 2 -> "8", extruder 3 -> "C" (or "0C"), extruder 4 -> "1C", ...
 *   Actually let's use exact BambuStudio `TriangleSelector.cpp` table:
 *   state 1 -> "4", state 2 -> "8", state N (N >= 3) -> hex nibble `(N - 3)` followed by `"C"`!
 * For `paint_supports` / `paint_seam`:
 *   enforcer (1) -> "4", blocker (2) -> "8".
 */
export function encodeTrianglePaintHex(state) {
  const s = Math.max(0, Math.min(16, Math.round(Number(state) || 0)));
  if (s === 0) return '';
  if (s === 1) return '4';
  if (s === 2) return '8';
  return `${(s - 3).toString(16).toUpperCase()}C`;
}

/**
 * Builds a genuine BambuStudio / OrcaSlicer `.3mf` plate project file supporting:
 * - Multi-object & multi-part (`objectGroupId`) assemblies
 * - Exact user X/Y/Z bed placement (no forced center drift!)
 * - Per-object & per-part filament/extruder index (`1..16`)
 * - Per-object & per-part `overrides` (`top_surface_flow_ratio`, `sparse_infill_density`, etc.)
 * - Negative parts (`negative_part`) & Modifier parts (`modifier_part`)
 * - Height-range modifiers (`layerRanges: [{ minZ, maxZ, overrides }]`)
 * - Per-triangle `paintColor` (extruder id), `paintSupport` (1=enforcer, 2=blocker), `paintSeam` (1=enforcer, 2=blocker)
 */
export function buildPlate3mf({
  parts,
  buildVolumeMm = { x: 256, y: 256, z: 256 },
  preservePlacement = false,
  wipeTowerX = null,
  wipeTowerY = null,
  projectSettings = null,
}) {
  const volX = Number(buildVolumeMm?.x || 256);
  const volY = Number(buildVolumeMm?.y || 256);

  // Group parts into logical assembly Objects by `objectGroupId` (or unique per standalone part)
  const groupsMap = new Map();
  parts.forEach((p, idx) => {
    const gid = p.objectGroupId ? String(p.objectGroupId) : `__solo_${idx}`;
    if (!groupsMap.has(gid)) {
      groupsMap.set(gid, {
        groupId: gid,
        name: p.groupName || p.filename || `Object_${idx + 1}`,
        parts: [],
      });
    }
    groupsMap.get(gid).parts.push({ ...p, _inputIdx: idx });
  });

  const groups = Array.from(groupsMap.values());
  const objectXmlParts = [];
  const buildItemsXml = [];
  const modelSettingsObjectsXml = [];
  const layerConfigRangesObjectsXml = [];
  const plateInstancesXml = [];

  let nextId = 1;
  let nextIdentifyId = 101;

  for (let groupIdx = 0; groupIdx < groups.length; groupIdx++) {
    const grp = groups[groupIdx];
    const parsedParts = grp.parts.map((p) => {
      const mesh = parseStlToIndexedMesh(p.buffer);
      return { part: p, mesh };
    });

    // Compute combined bounding box of this assembly group in local mesh coordinates
    let gMinX = Infinity,
      gMaxX = -Infinity,
      gMinY = Infinity,
      gMaxY = -Infinity,
      gMinZ = Infinity;
    for (const { part, mesh } of parsedParts) {
      const ox = Number(part.localOffsetMm?.x || 0);
      const oy = Number(part.localOffsetMm?.y || 0);
      const oz = Number(part.localOffsetMm?.z || 0);
      if (mesh.bounds.minX + ox < gMinX) gMinX = mesh.bounds.minX + ox;
      if (mesh.bounds.maxX + ox > gMaxX) gMaxX = mesh.bounds.maxX + ox;
      if (mesh.bounds.minY + oy < gMinY) gMinY = mesh.bounds.minY + oy;
      if (mesh.bounds.maxY + oy > gMaxY) gMaxY = mesh.bounds.maxY + oy;
      if (mesh.bounds.minZ + oz < gMinZ) gMinZ = mesh.bounds.minZ + oz;
    }
    if (!Number.isFinite(gMinX)) {
      gMinX = gMaxX = gMinY = gMaxY = gMinZ = 0;
    }

    const gCx = (gMinX + gMaxX) / 2;
    const gCy = (gMinY + gMaxY) / 2;
    const gZ0 = gMinZ;

    // Target bed coordinates (0..volX, 0..volY).
    // User placement from SlicerViewport3D is centered at (0,0) -> bed center (volX/2, volY/2).
    const firstP = grp.parts[0];
    const hasExplicitPos =
      preservePlacement &&
      firstP.placement &&
      Number.isFinite(Number(firstP.placement.x)) &&
      Number.isFinite(Number(firstP.placement.y));

    const bedX = hasExplicitPos ? volX / 2 + Number(firstP.placement.x) : volX / 2;
    const bedY = hasExplicitPos ? volY / 2 + Number(firstP.placement.y) : volY / 2;
    const bedZ =
      hasExplicitPos && Number.isFinite(Number(firstP.placement.z))
        ? Math.max(0, Number(firstP.placement.z))
        : 0;

    // Emit each part geometry <object id="partId"> shifted so group center is (0,0,0) and bottom is Z=0
    const componentXml = [];
    const partSettingsXml = [];

    for (const { part, mesh } of parsedParts) {
      const partId = nextId++;
      const ox = Number(part.localOffsetMm?.x || 0) - gCx;
      const oy = Number(part.localOffsetMm?.y || 0) - gCy;
      const oz = Number(part.localOffsetMm?.z || 0) - gZ0;

      const vLines = [];
      for (let i = 0; i < mesh.vertices.length; i += 3) {
        const vx = (mesh.vertices[i] + ox).toFixed(4);
        const vy = (mesh.vertices[i + 1] + oy).toFixed(4);
        const vz = (mesh.vertices[i + 2] + oz).toFixed(4);
        vLines.push(`<vertex x="${vx}" y="${vy}" z="${vz}"/>`);
      }

      const paintColorMap = part.paintColor || null;
      const paintSupportMap = part.paintSupport || null;
      const paintSeamMap = part.paintSeam || null;

      const tLines = [];
      for (const [v1, v2, v3, origIdx] of mesh.triangles) {
        let attrs = '';
        if (paintColorMap?.[origIdx]) {
          const hex = encodeTrianglePaintHex(paintColorMap[origIdx]);
          if (hex) attrs += ` paint_color="${hex}"`;
        }
        if (paintSupportMap?.[origIdx]) {
          const hex = encodeTrianglePaintHex(paintSupportMap[origIdx]);
          if (hex) attrs += ` paint_supports="${hex}"`;
        }
        if (paintSeamMap?.[origIdx]) {
          const hex = encodeTrianglePaintHex(paintSeamMap[origIdx]);
          if (hex) attrs += ` paint_seam="${hex}"`;
        }
        tLines.push(`<triangle v1="${v1}" v2="${v2}" v3="${v3}"${attrs}/>`);
      }

      objectXmlParts.push(
        `  <object id="${partId}" type="model">\n` +
          `   <mesh>\n` +
          `    <vertices>\n${vLines.join('\n')}\n    </vertices>\n` +
          `    <triangles>\n${tLines.join('\n')}\n    </triangles>\n` +
          `   </mesh>\n` +
          `  </object>`,
      );

      componentXml.push(`    <component objectid="${partId}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>`);

      const subtype =
        part.role === 'negative'
          ? 'negative_part'
          : part.role === 'modifier'
            ? 'modifier_part'
            : 'normal_part';
      const extruderId = Math.max(1, Math.min(16, Math.round(Number(part.extruder || 1))));
      const metaLines = [
        `   <metadata key="name" value="${xmlEscape(part.filename || `Part_${partId}`)}"/>`,
        `   <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>`,
      ];
      if (subtype !== 'negative_part') {
        metaLines.push(`   <metadata key="extruder" value="${extruderId}"/>`);
      }
      if (part.overrides && typeof part.overrides === 'object') {
        for (const [k, v] of Object.entries(part.overrides)) {
          if (v === undefined || v === null || v === '') continue;
          const str = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
          metaLines.push(`   <metadata key="${xmlEscape(k)}" value="${xmlEscape(str)}"/>`);
        }
      }
      partSettingsXml.push(
        `  <part id="${partId}" subtype="${subtype}">\n${metaLines.join('\n')}\n  </part>`,
      );
    }

    // Optional per-object height-range modifiers:
    // 1. Emit a watertight `subtype="modifier_part"` Z-slab box inside `<object id="${parentId}">` for all
    //    per-part overrides (wall_loops, only_one_wall_top, precise_outer_wall, top_surface_pattern, infill, etc.).
    //    This guarantees OrcaSlicer applies overrides STRICTLY inside [minZ, maxZ] and NEVER leaks across the whole model!
    // 2. Emit `Metadata/layer_config_ranges.xml` ONLY for height-range settings (`layer_height`, `extruder`, etc.).
    // 3. NEVER nest `<layer_ranges><layer_range><metadata .../>` inside `Metadata/model_settings.config`, because
    //    OrcaSlicer's expat parser ignores unknown wrapper tags and applies inner `<metadata>` to the ENTIRE object!
    const ranges = Array.isArray(firstP.layerRanges) ? firstP.layerRanges : [];
    const validRanges = ranges.filter(
      (r) =>
        Number.isFinite(Number(r.minZ)) && Number.isFinite(Number(r.maxZ)) && Number(r.maxZ) > Number(r.minZ),
    );
    const halfX = Math.max(1, (gMaxX - gMinX) / 2) + 2;
    const halfY = Math.max(1, (gMaxY - gMinY) / 2) + 2;
    for (let rIdx = 0; rIdx < validRanges.length; rIdx++) {
      const r = validRanges[rIdx];
      const partOvEntries = Object.entries(r.overrides || {}).filter(
        ([k, v]) => k !== 'layer_height' && v !== undefined && v !== null && v !== '',
      );
      if (partOvEntries.length === 0 && !r.extruder) continue;

      const modId = nextId++;
      const z0 = Math.max(0, Number(r.minZ));
      const z1 = Number(r.maxZ);
      const x0 = (-halfX).toFixed(4);
      const x1 = halfX.toFixed(4);
      const y0 = (-halfY).toFixed(4);
      const y1 = halfY.toFixed(4);
      const bz0 = z0.toFixed(4);
      const bz1 = z1.toFixed(4);

      const boxVerts = [
        `<vertex x="${x0}" y="${y0}" z="${bz0}"/>`,
        `<vertex x="${x1}" y="${y0}" z="${bz0}"/>`,
        `<vertex x="${x1}" y="${y1}" z="${bz0}"/>`,
        `<vertex x="${x0}" y="${y1}" z="${bz0}"/>`,
        `<vertex x="${x0}" y="${y0}" z="${bz1}"/>`,
        `<vertex x="${x1}" y="${y0}" z="${bz1}"/>`,
        `<vertex x="${x1}" y="${y1}" z="${bz1}"/>`,
        `<vertex x="${x0}" y="${y1}" z="${bz1}"/>`,
      ];
      const boxTris = [
        '<triangle v1="0" v2="2" v3="1"/>',
        '<triangle v1="0" v2="3" v3="2"/>',
        '<triangle v1="4" v2="5" v3="6"/>',
        '<triangle v1="4" v2="6" v3="7"/>',
        '<triangle v1="0" v2="1" v3="5"/>',
        '<triangle v1="0" v2="5" v3="4"/>',
        '<triangle v1="3" v2="7" v3="6"/>',
        '<triangle v1="3" v2="6" v3="2"/>',
        '<triangle v1="0" v2="4" v3="7"/>',
        '<triangle v1="0" v2="7" v3="3"/>',
        '<triangle v1="1" v2="2" v3="6"/>',
        '<triangle v1="1" v2="6" v3="5"/>',
      ];
      objectXmlParts.push(
        `  <object id="${modId}" type="model">\n` +
          `   <mesh>\n` +
          `    <vertices>\n${boxVerts.join('\n')}\n    </vertices>\n` +
          `    <triangles>\n${boxTris.join('\n')}\n    </triangles>\n` +
          `   </mesh>\n` +
          `  </object>`,
      );
      componentXml.push(`    <component objectid="${modId}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>`);

      const modMeta = [
        `   <metadata key="name" value="${xmlEscape(`Z_Band_${z0.toFixed(1)}_${z1.toFixed(1)}mm_${rIdx + 1}`)}"/>`,
        `   <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>`,
      ];
      if (r.extruder) {
        modMeta.push(
          `   <metadata key="extruder" value="${Math.max(1, Math.min(16, Math.round(Number(r.extruder))))}"/>`,
        );
      }
      for (const [k, v] of partOvEntries) {
        const str = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
        modMeta.push(`   <metadata key="${xmlEscape(k)}" value="${xmlEscape(str)}"/>`);
      }
      partSettingsXml.push(
        `  <part id="${modId}" subtype="modifier_part">\n${modMeta.join('\n')}\n  </part>`,
      );
    }

    const parentId = nextId++;
    const identifyId = nextIdentifyId++;
    objectXmlParts.push(
      `  <object id="${parentId}" type="model">\n` +
        `   <components>\n${componentXml.join('\n')}\n   </components>\n` +
        `  </object>`,
    );

    buildItemsXml.push(
      `  <item objectid="${parentId}" transform="1 0 0 0 1 0 0 0 1 ${bedX.toFixed(3)} ${bedY.toFixed(3)} ${bedZ.toFixed(3)}" printable="1"/>`,
    );

    const parentExtruder = Math.max(1, Math.min(16, Math.round(Number(firstP.extruder || 1))));
    const objMetaLines = [
      `  <metadata key="name" value="${xmlEscape(grp.name)}"/>`,
      `  <metadata key="extruder" value="${parentExtruder}"/>`,
    ];

    if (validRanges.length > 0) {
      const xmlRanges = validRanges
        .map((r) => {
          const opts = [];
          if (r.overrides?.layer_height !== undefined && r.overrides.layer_height !== '') {
            opts.push(
              `   <option opt_key="layer_height">${xmlEscape(String(r.overrides.layer_height))}</option>`,
            );
          }
          if (r.extruder) {
            opts.push(
              `   <option opt_key="extruder">${Math.max(1, Math.min(16, Math.round(Number(r.extruder))))}</option>`,
            );
          }
          if (opts.length === 0) return null;
          return `  <range min_z="${Number(r.minZ).toFixed(3)}" max_z="${Number(r.maxZ).toFixed(3)}">\n${opts.join('\n')}\n  </range>`;
        })
        .filter(Boolean);
      if (xmlRanges.length > 0) {
        // OrcaSlicer / BambuStudio `_BBS_3MF_Importer::_extract_layer_config_ranges_from_archive`
        // indexes `<object id="N">` by 1-based ModelObject order (`groupIdx + 1`, i.e. 1, 2, 3...),
        // NOT the 3MF XML resource `parentId` (2) and NOT `identifyId` (101)!
        layerConfigRangesObjectsXml.push(
          ` <object id="${groupIdx + 1}">\n${xmlRanges.join('\n')}\n </object>`,
        );
      }
    }

    modelSettingsObjectsXml.push(
      ` <object id="${parentId}">\n${objMetaLines.join('\n')}\n${partSettingsXml.join('\n')}\n </object>`,
    );

    plateInstancesXml.push(
      `  <model_instance>\n` +
        `   <metadata key="object_id" value="${parentId}"/>\n` +
        `   <metadata key="instance_id" value="0"/>\n` +
        `   <metadata key="identify_id" value="${identifyId}"/>\n` +
        `  </model_instance>`,
    );
  }

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n` +
    ` <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n` +
    ` <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n` +
    ` <Default Extension="config" ContentType="text/xml"/>\n` +
    ` <Default Extension="xml" ContentType="text/xml"/>\n` +
    `</Types>\n`;

  const relsXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n` +
    ` <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n` +
    `</Relationships>\n`;

  const modelXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">\n` +
    ` <metadata name="Application">OrcaSlicer-01.10.01.50</metadata>\n` +
    ` <metadata name="BambuStudio:3mfVersion">1</metadata>\n` +
    ` <resources>\n${objectXmlParts.join('\n')}\n </resources>\n` +
    ` <build>\n${buildItemsXml.join('\n')}\n </build>\n` +
    `</model>\n`;

  const wipeTowerMetaLines =
    wipeTowerX !== null &&
    wipeTowerY !== null &&
    Number.isFinite(Number(wipeTowerX)) &&
    Number.isFinite(Number(wipeTowerY))
      ? `  <metadata key="wipe_tower_x" value="${Number(wipeTowerX).toFixed(2)}"/>\n` +
        `  <metadata key="wipe_tower_y" value="${Number(wipeTowerY).toFixed(2)}"/>\n`
      : '';

  const modelSettingsXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<config>\n${modelSettingsObjectsXml.join('\n')}\n` +
    ` <plate>\n` +
    `  <metadata key="plater_id" value="1"/>\n` +
    `  <metadata key="plater_name" value=""/>\n` +
    wipeTowerMetaLines +
    `${plateInstancesXml.join('\n')}\n` +
    ` </plate>\n` +
    `</config>\n`;

  const defaultProjectSettings = {
    version: '01.10.01.50',
    printer_settings_id: 'BadeePrinter',
    print_settings_id: 'BadeeProcess',
    printer_model: 'Bambu Lab A1',
    filament_settings_id: ['BadeeFilament_1'],
    filament_colour: ['#3B82F6'],
    filament_type: ['PLA'],
    filament_diameter: ['1.75'],
    filament_density: ['1.24'],
    filament_is_support: ['0'],
    filament_ids: ['GFL99'],
    filament_flow_ratio: ['0.98'],
    filament_max_volumetric_speed: ['20'],
    nozzle_diameter: ['0.4'],
    printable_area: [`0x0`, `${volX}x0`, `${volX}x${volY}`, `0x${volY}`],
    printable_height: String(Number(buildVolumeMm?.z || 256)),
    bed_exclude_area: [],
    layer_height: '0.2',
    different_settings_to_system: ['', '', ''],
    ...(projectSettings || {}),
  };

  const archiveEntries = [
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: relsXml },
    { name: '3D/3dmodel.model', data: modelXml },
    { name: 'Metadata/model_settings.config', data: modelSettingsXml },
    { name: 'Metadata/project_settings.config', data: JSON.stringify(defaultProjectSettings, null, 2) },
  ];
  if (layerConfigRangesObjectsXml.length > 0) {
    archiveEntries.push({
      name: 'Metadata/layer_config_ranges.xml',
      data:
        `<?xml version="1.0" encoding="utf-8"?>\n` +
        `<objects>\n${layerConfigRangesObjectsXml.join('\n')}\n</objects>\n`,
    });
  }
  return buildZipArchive(archiveEntries);
}
