import { createHash } from 'crypto';
import * as fs from 'fs';
import { setImmediate as yieldToEventLoop } from 'timers/promises';
import { DepositionReader, type DepositionSegment, type Point3, readGcodeLines } from './deposition-reader';

export const VPQE_VERSION = '0.1.1';
export interface VpqeOptions {
  /** Explicit STL -> G-code translation. Rotation/scaling must be baked into the supplied STL. */
  translationMm: Point3;
  resolutionMm?: number;
  toleranceMm?: number;
  filamentDiameterMm?: number;
  maxCells?: number;
  maxOperations?: number;
  /** Cancellation never returns a partial report that could be mistaken for completed evidence. */
  signal?: AbortSignal;
}
export interface VpqeReport {
  schemaVersion: '1.0.0';
  analyzerVersion: string;
  scope: 'sampled_upper_envelope';
  status: 'complete_for_scope' | 'incomplete';
  physicalQc: 'UNKNOWN';
  productionEligible: false;
  engineVersion: string | null;
  stlSha256: string;
  gcodeSha256: string;
  effectiveConfig: Record<string, string>;
  issues: string[];
  limitations: string[];
  geometry: {
    translationMm: Point3;
    resolutionMm: number;
    toleranceMm: number;
    targetSamples: number;
    coveredSamples: number;
    sampledProjectedAreaMm2: number;
    coveredSamplePercent: number | null;
    withinTolerancePercent: number | null;
    absoluteDeviationP50Mm: number | null;
    absoluteDeviationP95Mm: number | null;
    absoluteDeviationMaxMm: number | null;
    signedDeviationMeanMm: number | null;
    exposedInnerWallSamples: number;
    exposedInfillSamples: number;
  };
  deposition: { segments: number; nonPlanarSegments: number; modelVolumeMm3: number };
  findings: Array<{
    kind: 'missing_sample' | 'surface_deviation';
    xyzMm: Point3;
    deviationMm: number | null;
    gcodeLine: number | null;
    nominalLayer: number | null;
    role: string | null;
  }>;
  resources: { gridCells: number; gridBytes: number; operations: number; elapsedMs: number };
}

export function readStlTriangles(buffer: Buffer, maxTriangles = 200000): Float64Array {
  if (buffer.length > 64 * 1024 * 1024) throw new Error('VPQE_STL_BYTE_LIMIT');
  const count = buffer.length >= 84 ? buffer.readUInt32LE(80) : 0;
  let triangles: Float64Array;
  if (count > 0 && 84 + count * 50 === buffer.length) {
    if (count > maxTriangles) throw new Error('VPQE_TRIANGLE_LIMIT');
    triangles = new Float64Array(count * 9);
    for (let i = 0; i < count; i++)
      for (let j = 0; j < 9; j++) triangles[i * 9 + j] = buffer.readFloatLE(84 + i * 50 + 12 + j * 4);
  } else {
    const vertices: number[] = [];
    for (const match of buffer
      .toString('utf8')
      .matchAll(/\bvertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g)) {
      vertices.push(Number(match[1]), Number(match[2]), Number(match[3]));
      if (vertices.length > maxTriangles * 9) throw new Error('VPQE_TRIANGLE_LIMIT');
    }
    if (!vertices.length || vertices.length % 9 !== 0) throw new Error('VPQE_INVALID_STL');
    triangles = Float64Array.from(vertices);
  }
  if (triangles.some((n) => !Number.isFinite(n) || Math.abs(n) > 1e6))
    throw new Error('VPQE_INVALID_STL_COORDINATES');
  return triangles;
}

export function meshBounds(triangles: Float64Array): { min: Point3; max: Point3 } {
  const min: Point3 = [Infinity, Infinity, Infinity];
  const max: Point3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < triangles.length; i++) {
    const axis = i % 3;
    min[axis] = Math.min(min[axis], triangles[i]);
    max[axis] = Math.max(max[axis], triangles[i]);
  }
  return { min, max };
}

/** CPU-only, bounded upper-envelope sampling. Does NOT claim full solid/thermal reconstruction. */
export class VirtualPrintQualityService {
  async analyzeFiles(stlPath: string, gcodePath: string, options: VpqeOptions): Promise<VpqeReport> {
    if (fs.statSync(stlPath).size > 32 * 1024 * 1024) throw new Error('VPQE_STL_BYTE_LIMIT');
    const stl = fs.readFileSync(stlPath);
    return this.analyze(stl, readGcodeLines(gcodePath), options);
  }

  async analyze(
    stl: Buffer,
    lines: AsyncIterable<string> | Iterable<string>,
    options: VpqeOptions,
  ): Promise<VpqeReport> {
    options.signal?.throwIfAborted();
    const started = performance.now();
    const resolution = options.resolutionMm ?? 0.2;
    const tolerance = options.toleranceMm ?? 0.1;
    const maxCells = options.maxCells ?? 250000;
    const maxOperations = options.maxOperations ?? 50000000;
    if (
      !Number.isFinite(resolution) ||
      resolution < 0.02 ||
      resolution > 2 ||
      !Number.isFinite(tolerance) ||
      tolerance <= 0 ||
      tolerance > 2 ||
      !Number.isInteger(maxCells) ||
      maxCells < 1 ||
      maxCells > 1000000 ||
      !Number.isInteger(maxOperations) ||
      maxOperations < 1 ||
      maxOperations > 100000000
    )
      throw new Error('VPQE_INVALID_BUDGET');
    if (options.translationMm.length !== 3 || options.translationMm.some((n) => !Number.isFinite(n)))
      throw new Error('VPQE_EXPLICIT_TRANSLATION_REQUIRED');
    const mesh = readStlTriangles(stl);
    for (let i = 0; i < mesh.length; i++) mesh[i] += options.translationMm[i % 3];
    const bounds = meshBounds(mesh);
    const nx = Math.max(1, Math.ceil((bounds.max[0] - bounds.min[0]) / resolution));
    const ny = Math.max(1, Math.ceil((bounds.max[1] - bounds.min[1]) / resolution));
    const cells = nx * ny;
    if (cells > maxCells)
      throw new Error(`VPQE_GRID_LIMIT:${cells}>${maxCells}; choose an explicit coarser resolution`);
    const target = new Float64Array(cells).fill(-Infinity);
    const roof = new Float64Array(cells).fill(-Infinity);
    const sourceLine = new Uint32Array(cells);
    const layer = new Int32Array(cells).fill(-1);
    const roles = new Uint8Array(cells);
    const roleNames = ['unknown'];
    const reader = new DepositionReader(options.filamentDiameterMm);
    let operations = 0;
    let exhausted = false;
    const reserve = (n: number) => {
      operations += n;
      if (operations > maxOperations) throw new Error('VPQE_OPERATION_LIMIT');
    };
    const cellRange = (x0: number, y0: number, x1: number, y1: number) => [
      Math.max(0, Math.ceil((x0 - bounds.min[0]) / resolution - 0.5)),
      Math.max(0, Math.ceil((y0 - bounds.min[1]) / resolution - 0.5)),
      Math.min(nx - 1, Math.floor((x1 - bounds.min[0]) / resolution - 0.5)),
      Math.min(ny - 1, Math.floor((y1 - bounds.min[1]) / resolution - 0.5)),
    ];
    try {
      for (let i = 0; i < mesh.length; i += 9) {
        if (i % 9000 === 0) {
          await yieldToEventLoop();
          options.signal?.throwIfAborted();
        }
        const [ax, ay, az, bx, by, bz, cx, cy, cz] = mesh.subarray(i, i + 9);
        const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
        if (Math.abs(den) < 1e-12) continue; // Vertical surfaces outside upper-envelope scope.
        const [x0, y0, x1, y1] = cellRange(
          Math.min(ax, bx, cx),
          Math.min(ay, by, cy),
          Math.max(ax, bx, cx),
          Math.max(ay, by, cy),
        );
        reserve(Math.max(0, x1 - x0 + 1) * Math.max(0, y1 - y0 + 1));
        for (let iy = y0; iy <= y1; iy++)
          for (let ix = x0; ix <= x1; ix++) {
            const x = bounds.min[0] + (ix + 0.5) * resolution,
              y = bounds.min[1] + (iy + 0.5) * resolution;
            const u = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / den;
            const v = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / den;
            if (u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9) {
              const index = iy * nx + ix;
              target[index] = Math.max(target[index], u * az + v * bz + (1 - u - v) * cz);
            }
          }
      }
    } catch (e) {
      if ((e as Error).message !== 'VPQE_OPERATION_LIMIT') throw e;
      exhausted = true;
    }
    const consume = (s: DepositionSegment) => {
      const [ax, ay, az] = s.start,
        [bx, by, bz] = s.end;
      const dx = bx - ax,
        dy = by - ay,
        len2 = dx * dx + dy * dy;
      if (len2 < 1e-12) {
        reader.issues.add('VERTICAL_EXTRUSION_NOT_RECONSTRUCTED');
        return;
      }
      const radius = s.widthMm / 2;
      const [x0, y0, x1, y1] = cellRange(
        Math.min(ax, bx) - radius,
        Math.min(ay, by) - radius,
        Math.max(ax, bx) + radius,
        Math.max(ay, by) + radius,
      );
      reserve(Math.max(0, x1 - x0 + 1) * Math.max(0, y1 - y0 + 1));
      let roleId = roleNames.indexOf(s.role);
      if (roleId < 0) {
        roleId = roleNames.length;
        roleNames.push(s.role);
      }
      for (let iy = y0; iy <= y1; iy++)
        for (let ix = x0; ix <= x1; ix++) {
          const index = iy * nx + ix;
          if (!Number.isFinite(target[index])) continue;
          const x = bounds.min[0] + (ix + 0.5) * resolution,
            y = bounds.min[1] + (iy + 0.5) * resolution;
          const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2));
          const d = Math.hypot(x - ax - t * dx, y - ay - t * dy);
          if (d > radius) continue;
          // Nominal capsule footprint, flat roof at interpolated nozzle Z. No melt-flow simulation.
          const z = az + (bz - az) * t;
          if (z >= roof[index]) {
            roof[index] = z;
            sourceLine[index] = s.line;
            layer[index] = s.layer;
            roles[index] = roleId;
          }
        }
    };
    const hash = createHash('sha256');
    let inputLines = 0;
    for await (const line of lines) {
      if (++inputLines % 2048 === 0) await yieldToEventLoop();
      options.signal?.throwIfAborted();
      hash.update(line);
      hash.update('\n'); // Canonical LF line hash, including comments.
      if (exhausted) continue;
      try {
        reader.feedLine(line, consume);
      } catch (e) {
        if ((e as Error).message !== 'VPQE_OPERATION_LIMIT') throw e;
        exhausted = true;
      }
    }
    if (exhausted) reader.issues.add('VPQE_OPERATION_LIMIT');
    if (!reader.segmentCount) reader.issues.add('NO_MODEL_DEPOSITION');
    const errors: number[] = [];
    let samples = 0,
      covered = 0,
      within = 0,
      signed = 0,
      inner = 0,
      infill = 0;
    const findings: VpqeReport['findings'] = [];
    for (let i = 0; i < cells; i++) {
      if (!Number.isFinite(target[i])) continue;
      samples++;
      const hit = Number.isFinite(roof[i]);
      const delta = hit ? roof[i] - target[i] : null;
      if (delta !== null) {
        covered++;
        errors.push(Math.abs(delta));
        signed += delta;
        if (Math.abs(delta) <= tolerance) within++;
        if (/inner wall|^perimeter$/i.test(roleNames[roles[i]])) inner++;
        if (/^(sparse infill|internal solid infill|solid infill)$/i.test(roleNames[roles[i]])) infill++;
      }
      if (findings.length < 128 && (delta === null || Math.abs(delta) > tolerance))
        findings.push({
          kind: delta === null ? 'missing_sample' : 'surface_deviation',
          xyzMm: [
            bounds.min[0] + ((i % nx) + 0.5) * resolution,
            bounds.min[1] + (Math.floor(i / nx) + 0.5) * resolution,
            target[i],
          ],
          deviationMm: delta,
          gcodeLine: hit ? sourceLine[i] : null,
          nominalLayer: hit ? layer[i] : null,
          role: hit ? roleNames[roles[i]] : null,
        });
    }
    if (!samples) reader.issues.add('NO_TARGET_SAMPLES');
    errors.sort((a, b) => a - b);
    const percentile = (p: number) =>
      errors.length ? errors[Math.min(errors.length - 1, Math.floor(p * (errors.length - 1)))] : null;
    return {
      schemaVersion: '1.0.0',
      analyzerVersion: VPQE_VERSION,
      scope: 'sampled_upper_envelope',
      status: reader.issues.size ? 'incomplete' : 'complete_for_scope',
      physicalQc: 'UNKNOWN',
      productionEligible: false,
      engineVersion: reader.engineVersion,
      stlSha256: createHash('sha256').update(stl).digest('hex'),
      gcodeSha256: hash.digest('hex'),
      effectiveConfig: reader.effectiveConfig,
      issues: [...reader.issues].sort(),
      limitations: [
        'Sampled upper envelope only: undersides, vertical walls, cavities, bridges and support adequacy are not assessed.',
        'Nominal flat-roof capsule bead approximation; no thermal/mechanical prediction or printhead collision certification.',
        'Width/height come from slicer comments; deposited E volume is reported independently, not used to assert physical bead shape.',
        'Exposed inner/infill role counts are observations, not automatic defects.',
        'Grid resolution can miss sub-grid features; tolerances are explicit, not calibrated quality thresholds.',
        'Findings are capped to the first 128 in spatial order; aggregate metrics use every target sample.',
        'G-code SHA-256 normalizes line endings to LF.',
      ],
      geometry: {
        translationMm: options.translationMm,
        resolutionMm: resolution,
        toleranceMm: tolerance,
        targetSamples: samples,
        coveredSamples: covered,
        sampledProjectedAreaMm2: samples * resolution * resolution,
        coveredSamplePercent: samples ? (100 * covered) / samples : null,
        withinTolerancePercent: samples ? (100 * within) / samples : null,
        absoluteDeviationP50Mm: percentile(0.5),
        absoluteDeviationP95Mm: percentile(0.95),
        absoluteDeviationMaxMm: percentile(1),
        signedDeviationMeanMm: covered ? signed / covered : null,
        exposedInnerWallSamples: inner,
        exposedInfillSamples: infill,
      },
      deposition: {
        segments: reader.segmentCount,
        nonPlanarSegments: reader.nonPlanarSegments,
        modelVolumeMm3: reader.depositedVolumeMm3,
      },
      findings,
      resources: {
        gridCells: cells,
        gridBytes:
          target.byteLength + roof.byteLength + sourceLine.byteLength + layer.byteLength + roles.byteLength,
        operations,
        elapsedMs: performance.now() - started,
      },
    };
  }
}
