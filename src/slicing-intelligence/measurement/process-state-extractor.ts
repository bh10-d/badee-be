import { createHash } from 'crypto';

/**
 * Streaming Commanded Process-State Extractor & Identity Separator
 * (Phase 13 — Intelligence Engine V4, §7).
 *
 * Operates inside CanonicalGcodeMeasurementService's single O(1)-memory streaming pass:
 *  - Extracts actual commanded thermal (`M104/M109/M140/M190`), cooling (`M106/M107`),
 *    pressure advance (`M572/M900/SET_PRESSURE_ADVANCE`), retraction lengths/speeds,
 *    and per-layer cooling intervals.
 *  - Separates 4 distinct toolpath identities so two candidates with identical XYZ extrusion
 *    but different thermal, cooling, or pressure/retraction commands are NEVER conflated:
 *      1. nominalDepositionGeometryHash
 *      2. fullExecutableToolpathHash (= normalizedToolpathHash)
 *      3. thermalAndCoolingHash
 *      4. extrusionPressureRetractionHash
 */

export interface SeparatedToolpathIdentities {
  nominalDepositionGeometryHash: string;
  fullExecutableToolpathHash: string;
  thermalAndCoolingHash: string;
  extrusionPressureRetractionHash: string;
}

export interface CommandedProcessStateSummary {
  nozzleTempCommands: {
    count: number;
    initialC: number | null;
    minC: number | null;
    maxC: number | null;
    weightedTargetC: number | null;
    uniqueValuesC: number[];
    /** Target G-code commands never equal physical melt-pool sensor measurements. */
    commandedOnlyDisclaimer: true;
  };
  bedTempCommands: {
    count: number;
    initialC: number | null;
    minC: number | null;
    maxC: number | null;
  };
  fanCommands: {
    partCoolingP0Count: number;
    auxFanP2Count: number;
    exhaustFanP3Count: number;
    partCoolingDutyPct: {
      min: number | null;
      weightedMean: number | null;
      max: number | null;
      overhangFeatureDutyPct: number | null;
    };
    auxFanDutyPct: {
      min: number | null;
      max: number | null;
    };
    pwmIsNotCalibratedAirflow: true;
  };
  pressureAdvance: {
    commandsCount: number;
    values: number[];
    active: boolean;
  };
  retractionProfile: {
    eventsCount: number;
    minDistanceMm: number | null;
    medianDistanceMm: number | null;
    maxDistanceMm: number | null;
    retractSpeedMmS: { min: number | null; median: number | null; max: number | null };
    deretractSpeedMmS: { min: number | null; median: number | null; max: number | null };
  };
  coolingIntervals: {
    objectLayersObserved: number;
    minLayerCoolingSec: number | null;
    p10LayerCoolingSec: number | null;
    medianLayerCoolingSec: number | null;
    overhangTimeFractionPct: number;
    shortLayerUnder6SecRatio: number;
  };
  nonPlanarDepositionMoves: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function medianOf(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return round2(sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5);
}

export class ProcessStateStreamingAccumulator {
  private readonly geomHasher = createHash('sha256');
  private readonly thermalCoolingHasher = createHash('sha256');
  private readonly pressureRetractHasher = createHash('sha256');

  private readonly nozzleTemps: number[] = [];
  private nozzleTempTimeWeightSum = 0;
  private nozzleTempTimeSum = 0;
  private currentNozzleTempC: number | null = null;
  private readonly uniqueNozzleTemps = new Set<number>();

  private readonly bedTemps: number[] = [];

  private p0FanCount = 0;
  private p2FanCount = 0;
  private p3FanCount = 0;
  private curFanP0Pct: number | null = null;
  private fanP0Min = Infinity;
  private fanP0Max = -Infinity;
  private fanP0TimeWeightSum = 0;
  private fanP0TimeSum = 0;
  private fanP0OverhangWeightSum = 0;
  private fanP0OverhangTimeSum = 0;
  private fanP2Min = Infinity;
  private fanP2Max = -Infinity;

  private paCommandsCount = 0;
  private readonly paValues = new Set<number>();

  private readonly retractDistances: number[] = [];
  private readonly retractSpeeds: number[] = [];
  private readonly deretractSpeeds: number[] = [];

  private overhangExtrusionSec = 0;
  private totalExtrusionSec = 0;
  private nonPlanarMoves = 0;

  observeNonMotionCommand(rawUpper: string): void {
    // Nozzle temperature: M104 / M109
    if (rawUpper.startsWith('M104') || rawUpper.startsWith('M109')) {
      const mS = /\bS(\d+(?:\.\d+)?)/.exec(rawUpper);
      if (mS) {
        const temp = Number(mS[1]);
        if (Number.isFinite(temp) && temp > 0) {
          this.nozzleTemps.push(temp);
          this.uniqueNozzleTemps.add(round2(temp));
          this.currentNozzleTempC = temp;
          this.thermalCoolingHasher.update(`${rawUpper}\n`);
        }
      }
      return;
    }

    // Bed temperature: M140 / M190
    if (rawUpper.startsWith('M140') || rawUpper.startsWith('M190')) {
      const mS = /\bS(\d+(?:\.\d+)?)/.exec(rawUpper);
      if (mS) {
        const temp = Number(mS[1]);
        if (Number.isFinite(temp) && temp >= 0) {
          this.bedTemps.push(temp);
          this.thermalCoolingHasher.update(`${rawUpper}\n`);
        }
      }
      return;
    }

    // Chamber temperature: M141 / M191 or Klipper SET_HEATER_TEMPERATURE
    if (
      rawUpper.startsWith('M141') ||
      rawUpper.startsWith('M191') ||
      rawUpper.startsWith('SET_HEATER_TEMPERATURE')
    ) {
      this.thermalCoolingHasher.update(`${rawUpper}\n`);
      return;
    }

    // Fan control: M106 [P<idx>] S<0..255> / M107 [P<idx>]
    if (rawUpper.startsWith('M106') || rawUpper.startsWith('M107')) {
      const mP = /\bP(\d+)/.exec(rawUpper);
      const fanIdx = mP ? Number(mP[1]) : 0;
      const mS = /\bS(\d+(?:\.\d+)?)/.exec(rawUpper);
      const rawS = rawUpper.startsWith('M107') ? 0 : mS ? Number(mS[1]) : 255;
      // OrcaSlicer emits M106 S0..S255 (or Klipper P0 S255); convert cleanly to 0..100%
      const dutyPct = round2(Math.max(0, Math.min(100, (rawS / 255) * 100)));
      if (fanIdx === 0) {
        this.p0FanCount++;
        this.curFanP0Pct = dutyPct;
        if (dutyPct < this.fanP0Min) this.fanP0Min = dutyPct;
        if (dutyPct > this.fanP0Max) this.fanP0Max = dutyPct;
      } else if (fanIdx === 2) {
        this.p2FanCount++;
        if (dutyPct < this.fanP2Min) this.fanP2Min = dutyPct;
        if (dutyPct > this.fanP2Max) this.fanP2Max = dutyPct;
      } else if (fanIdx === 3) {
        this.p3FanCount++;
      }
      this.thermalCoolingHasher.update(`FAN:P${fanIdx}:S${Math.round(rawS)}\n`);
      return;
    }

    // Pressure advance: M900 (Marlin/Bambu K), M572 (RepRap), SET_PRESSURE_ADVANCE (Klipper)
    if (
      rawUpper.startsWith('M900') ||
      rawUpper.startsWith('M572') ||
      rawUpper.startsWith('SET_PRESSURE_ADVANCE')
    ) {
      this.paCommandsCount++;
      const mK = /\b(?:K|S|ADVANCE=)(\d+(?:\.\d+)?)/.exec(rawUpper);
      if (mK) {
        const k = Number(mK[1]);
        if (Number.isFinite(k)) this.paValues.add(Math.round(k * 10000) / 10000);
      }
      this.pressureRetractHasher.update(`${rawUpper}\n`);
      return;
    }

    if (rawUpper.startsWith('G10') || rawUpper.startsWith('G11')) {
      this.pressureRetractHasher.update(`${rawUpper}\n`);
    }
  }

  observeMotion(ev: {
    extruding: boolean;
    hasE: boolean;
    dE: number;
    depositedE: number;
    hasPathMotion: boolean;
    nx: number;
    ny: number;
    nz: number;
    dZ: number;
    feedMmS: number;
    roleId: number;
    inWipe: boolean;
    dtSec: number;
  }): void {
    if (ev.extruding) {
      if (Math.abs(ev.dZ) > 1e-4) this.nonPlanarMoves++;
      this.geomHasher.update(
        `${ev.roleId}:${Math.round(ev.nx * 100)}:${Math.round(ev.ny * 100)}:${Math.round(ev.nz * 100)}:${Math.round(ev.depositedE * 10000)}\n`,
      );
      const dt = Math.max(0.0001, ev.dtSec);
      this.totalExtrusionSec += dt;
      if (ev.roleId === 2 || ev.roleId === 7 || ev.roleId === 8) {
        this.overhangExtrusionSec += dt;
      }
      if (this.currentNozzleTempC !== null) {
        this.nozzleTempTimeWeightSum += this.currentNozzleTempC * dt;
        this.nozzleTempTimeSum += dt;
      }
      if (this.curFanP0Pct !== null) {
        this.fanP0TimeWeightSum += this.curFanP0Pct * dt;
        this.fanP0TimeSum += dt;
        if (ev.roleId === 2 || ev.roleId === 7 || ev.roleId === 8) {
          this.fanP0OverhangWeightSum += this.curFanP0Pct * dt;
          this.fanP0OverhangTimeSum += dt;
        }
      }
    }

    if (ev.hasE && ev.dE < -0.05 && !ev.hasPathMotion) {
      const dist = Math.abs(ev.dE);
      if (this.retractDistances.length < 20000) this.retractDistances.push(dist);
      if (this.retractSpeeds.length < 20000) this.retractSpeeds.push(ev.feedMmS);
      this.pressureRetractHasher.update(`R:${Math.round(dist * 1000)}:${Math.round(ev.feedMmS)}\n`);
    } else if (ev.hasE && ev.dE > 0.05 && !ev.hasPathMotion) {
      if (this.deretractSpeeds.length < 20000) this.deretractSpeeds.push(ev.feedMmS);
      this.pressureRetractHasher.update(`U:${Math.round(ev.dE * 1000)}:${Math.round(ev.feedMmS)}\n`);
    } else if (ev.inWipe && ev.hasPathMotion) {
      this.pressureRetractHasher.update(`W:${Math.round(ev.feedMmS)}\n`);
    }
  }

  finalize(
    fullExecutableToolpathHash: string,
    perObjectLayerSec: number[],
    shortLayerStreak6Ratio: number,
  ): {
    identities: SeparatedToolpathIdentities;
    processState: CommandedProcessStateSummary;
  } {
    const sortedRetDist = [...this.retractDistances].sort((a, b) => a - b);
    const sortedRetSpd = [...this.retractSpeeds].sort((a, b) => a - b);
    const sortedDeretSpd = [...this.deretractSpeeds].sort((a, b) => a - b);
    const sortedLayerSec = [...perObjectLayerSec].sort((a, b) => a - b);

    return {
      identities: {
        nominalDepositionGeometryHash: this.geomHasher.digest('hex'),
        fullExecutableToolpathHash,
        thermalAndCoolingHash: this.thermalCoolingHasher.digest('hex'),
        extrusionPressureRetractionHash: this.pressureRetractHasher.digest('hex'),
      },
      processState: {
        nozzleTempCommands: {
          count: this.nozzleTemps.length,
          initialC: this.nozzleTemps[0] ?? null,
          minC: this.nozzleTemps.length > 0 ? Math.min(...this.nozzleTemps) : null,
          maxC: this.nozzleTemps.length > 0 ? Math.max(...this.nozzleTemps) : null,
          weightedTargetC:
            this.nozzleTempTimeSum > 0 ? round2(this.nozzleTempTimeWeightSum / this.nozzleTempTimeSum) : null,
          uniqueValuesC: [...this.uniqueNozzleTemps].sort((a, b) => a - b),
          commandedOnlyDisclaimer: true,
        },
        bedTempCommands: {
          count: this.bedTemps.length,
          initialC: this.bedTemps[0] ?? null,
          minC: this.bedTemps.length > 0 ? Math.min(...this.bedTemps) : null,
          maxC: this.bedTemps.length > 0 ? Math.max(...this.bedTemps) : null,
        },
        fanCommands: {
          partCoolingP0Count: this.p0FanCount,
          auxFanP2Count: this.p2FanCount,
          exhaustFanP3Count: this.p3FanCount,
          partCoolingDutyPct: {
            min: Number.isFinite(this.fanP0Min) ? round2(this.fanP0Min) : null,
            weightedMean:
              this.fanP0TimeSum > 0 ? round2(this.fanP0TimeWeightSum / this.fanP0TimeSum) : null,
            max: Number.isFinite(this.fanP0Max) ? round2(this.fanP0Max) : null,
            overhangFeatureDutyPct:
              this.fanP0OverhangTimeSum > 0
                ? round2(this.fanP0OverhangWeightSum / this.fanP0OverhangTimeSum)
                : null,
          },
          auxFanDutyPct: {
            min: Number.isFinite(this.fanP2Min) ? round2(this.fanP2Min) : null,
            max: Number.isFinite(this.fanP2Max) ? round2(this.fanP2Max) : null,
          },
          pwmIsNotCalibratedAirflow: true,
        },
        pressureAdvance: {
          commandsCount: this.paCommandsCount,
          values: [...this.paValues],
          active: this.paValues.size > 0 && [...this.paValues].some((v) => v > 0),
        },
        retractionProfile: {
          eventsCount: this.retractDistances.length,
          minDistanceMm: sortedRetDist[0] !== undefined ? round2(sortedRetDist[0]) : null,
          medianDistanceMm: medianOf(sortedRetDist),
          maxDistanceMm:
            sortedRetDist.length > 0 ? round2(sortedRetDist[sortedRetDist.length - 1]) : null,
          retractSpeedMmS: {
            min: sortedRetSpd[0] !== undefined ? round2(sortedRetSpd[0]) : null,
            median: medianOf(sortedRetSpd),
            max: sortedRetSpd.length > 0 ? round2(sortedRetSpd[sortedRetSpd.length - 1]) : null,
          },
          deretractSpeedMmS: {
            min: sortedDeretSpd[0] !== undefined ? round2(sortedDeretSpd[0]) : null,
            median: medianOf(sortedDeretSpd),
            max: sortedDeretSpd.length > 0 ? round2(sortedDeretSpd[sortedDeretSpd.length - 1]) : null,
          },
        },
        coolingIntervals: {
          objectLayersObserved: sortedLayerSec.length,
          minLayerCoolingSec: sortedLayerSec[0] ?? null,
          p10LayerCoolingSec:
            sortedLayerSec.length > 0 ? sortedLayerSec[Math.floor(sortedLayerSec.length * 0.1)] : null,
          medianLayerCoolingSec:
            sortedLayerSec.length > 0 ? sortedLayerSec[Math.floor(sortedLayerSec.length * 0.5)] : null,
          overhangTimeFractionPct:
            this.totalExtrusionSec > 0
              ? round2((this.overhangExtrusionSec / this.totalExtrusionSec) * 100)
              : 0,
          shortLayerUnder6SecRatio: shortLayerStreak6Ratio,
        },
        nonPlanarDepositionMoves: this.nonPlanarMoves,
      },
    };
  }
}
