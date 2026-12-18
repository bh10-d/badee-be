import { BadRequestException, Logger } from '@nestjs/common';
import { EventEmitter } from 'events';
import type {
  DriverEvent,
  DriverInitConfig,
  IPrinterDriver,
  PrinterCapabilities,
  UnifiedPrinterState,
} from '../../core/printer-driver.interface';
import { type FlashForgeModelDefinition, getFlashForgeModelDef } from '../flashforge-catalog';
import {
  discoverFlashForgeSerialNumber,
  extractFlashForgeSerialFromJson,
} from '../protocol/flashforge-discovery.util';
import {
  buildFlashForgeControlBody,
  buildFlashForgeUploadHeaders,
  extractFlashForgeDetailPayload,
  parseFlashForgeDetailToPatch,
  parseFlashForgeGcodeList,
} from '../protocol/flashforge-http.util';

const POLL_ACTIVE_MS = 2_500;
const POLL_OFFLINE_MS = 6_000;
const REQUEST_TIMEOUT_MS = 4_000;
const OFFLINE_THRESHOLD = 3;
const SN_DISCOVERY_COOLDOWN_MS = 15_000;

/**
 * FlashForge Creator 5 / Creator 5 Pro HTTP-only LAN driver (`:8898` REST API + `:8080` MJPEG camera).
 * Creator 5 series does NOT use legacy TCP `:8899` — all telemetry, control, file listing, and
 * job uploads run over authenticated `:8898` HTTP endpoints with `serialNumber` + `checkCode`.
 */
export class FlashForgeHttpDriver extends EventEmitter implements IPrinterDriver {
  readonly printerId: string;
  readonly brand = 'flashforge' as const;
  readonly model: string;

  private readonly def: FlashForgeModelDefinition;
  private readonly logger: Logger;
  private readonly ip: string;
  private readonly checkCode: string;
  private readonly cameraOverride: string | null;

  private serialNumber: string;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private stopped = false;
  private consecutiveFailures = 0;
  private lastFaultCode = '';
  private lastRejectedReason = '';
  private loggedFirstDetail = false;
  private snDiscoveryInFlight: Promise<string | null> | null = null;
  private lastSnDiscoveryAt = 0;
  private state: UnifiedPrinterState;

  constructor(config: DriverInitConfig) {
    super();
    this.printerId = config.printerId;
    this.def = getFlashForgeModelDef(config.model);
    this.model = this.def.slug;
    this.ip = config.ip;
    this.serialNumber = String(
      config.serialNumber || config.credentials.serialNumber || config.credentials.sn || '',
    ).trim();
    this.checkCode = String(
      config.credentials.checkCode ||
        config.credentials.accessCode ||
        config.credentials.lanToken ||
        config.credentials.password ||
        '',
    ).trim();
    this.cameraOverride = config.cameraUrl ?? null;
    this.logger = new Logger(`FlashForgeDriver:${this.def.slug}:${this.printerId}`);

    const defaultCam = `http://${this.ip}:${this.def.defaultCameraPort}/?action=stream`;

    this.state = {
      printerId: this.printerId,
      brand: 'flashforge',
      model: this.model,
      ip: this.ip,
      serialNumber: this.serialNumber || null,
      connectionState: 'disconnected',
      workState: 'offline',
      statusText: 'Offline',
      temperatures: {
        nozzle: { actual: 0, target: 0 },
        bed: { actual: 0, target: 0 },
        chamber: { actual: null, target: null },
      },
      print: null,
      fans: { model: null, aux: null, case: null },
      lightOn: null,
      camera: {
        available: true,
        streamUrl: this.cameraOverride || defaultCam,
        protocol: 'mjpeg',
      },
      filamentSlots: Array.from({ length: this.def.extruderCount }, (_, idx) => ({
        slot: idx + 1,
        label: `T${idx + 1}`,
        boxId: 1,
        material: idx === 0 ? 'PLA' : 'Empty',
        colorHex: idx === 0 ? '#1677ff' : '#475569',
        status: idx === 0 ? ('active' as const) : ('empty' as const),
      })),
      filamentRack: {
        detectedBoxes: 1,
        totalSlots: this.def.extruderCount,
        supportsSlotEdit: true,
        source: 'unknown',
        note: '4 đầu in độc lập (Creator 5 Toolchanger)',
      },
      hmsAlerts: [],
      updatedAt: Date.now(),
    };
  }

  getState(): UnifiedPrinterState {
    return this.state;
  }

  getCapabilities(): PrinterCapabilities {
    return {
      ...this.def.capabilities,
      camera: Boolean(this.state.camera.streamUrl),
    };
  }

  connect(): void {
    this.stopped = false;
    this.clearPollTimer();
    this.consecutiveFailures = 0;
    this.state.connectionState = 'connecting';
    this.emitState();

    void (async () => {
      if (!this.serialNumber) {
        await this.discoverSerialNumber(true);
      }
      await this.verifyCheckCode();
      await this.probeProduct();
    })().finally(() => {
      if (!this.stopped) {
        void this.pollLoop();
      }
    });
  }

  disconnect(): void {
    this.stopped = true;
    this.clearPollTimer();
    this.state.connectionState = 'disconnected';
    this.state.workState = 'offline';
    this.state.statusText = 'Offline';
    this.emitState();
  }

  private clearPollTimer(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.stopped) return;
    this.clearPollTimer();
    this.pollTimer = setTimeout(() => {
      void this.pollLoop();
    }, delayMs);
  }

  private applyDiscoveredSn(sn: string, source: string): void {
    const trimmed = sn.trim();
    if (!trimmed || trimmed === this.serialNumber) return;
    this.serialNumber = trimmed;
    this.state.serialNumber = trimmed;
    this.logger.log(`Auto-discovered FlashForge SN "${trimmed}" for ${this.ip} via ${source}`);
    this.emit('sn', trimmed);
    this.emitState();
  }

  private async discoverSerialNumber(force = false): Promise<string | null> {
    if (this.snDiscoveryInFlight) {
      return this.snDiscoveryInFlight;
    }
    if (!force && this.serialNumber) {
      return this.serialNumber;
    }
    if (!force && Date.now() - this.lastSnDiscoveryAt < SN_DISCOVERY_COOLDOWN_MS) {
      return this.serialNumber || null;
    }

    this.lastSnDiscoveryAt = Date.now();
    this.snDiscoveryInFlight = (async () => {
      try {
        const res = await discoverFlashForgeSerialNumber(this.ip, { timeoutMs: 1_500 });
        if (res.serialNumber) {
          this.applyDiscoveredSn(res.serialNumber, res.source ?? 'discovery');
          return this.serialNumber;
        }
      } catch {
        /* best-effort UDP/TCP SN discovery */
      }
      await this.probeProduct();
      return this.serialNumber || null;
    })().finally(() => {
      this.snDiscoveryInFlight = null;
    });

    return this.snDiscoveryInFlight;
  }

  private async verifyCheckCode(): Promise<void> {
    if (!this.checkCode || !this.serialNumber) return;
    try {
      const json = await this.postJson('/checkCode', {
        serialNumber: this.serialNumber,
        checkCode: this.checkCode,
      });
      const parsed = extractFlashForgeDetailPayload(json);
      if (!parsed.ok) {
        this.logger.warn(
          `FlashForge /checkCode returned code=${parsed.errorCode ?? 'err'} for ${this.ip}: ${parsed.errorMessage}`,
        );
      }
    } catch {
      /* /checkCode is best-effort pre-auth handshake */
    }
  }

  private async probeProduct(): Promise<void> {
    const bodies: Record<string, unknown>[] = [
      {
        serialNumber: this.serialNumber,
        checkCode: this.checkCode,
      },
    ];
    if (!this.serialNumber) {
      bodies.push({ checkCode: this.checkCode });
    }

    for (const body of bodies) {
      try {
        const json = await this.postJson('/product', body);
        const sn = extractFlashForgeSerialFromJson(json);
        if (sn) {
          this.applyDiscoveredSn(sn, 'http-product');
          return;
        }
        const unwrapped = extractFlashForgeDetailPayload(json);
        if (unwrapped.ok && unwrapped.detail) {
          const nestedSn = extractFlashForgeSerialFromJson(unwrapped.detail);
          if (nestedSn) {
            this.applyDiscoveredSn(nestedSn, 'http-product');
            return;
          }
        }
      } catch {
        /* /product is best-effort metadata probe */
      }
    }
  }

  private async pollLoop(): Promise<void> {
    if (this.stopped || this.polling) return;
    this.polling = true;
    let nextDelay = POLL_ACTIVE_MS;

    try {
      if (!this.serialNumber) {
        await this.discoverSerialNumber(false);
      }

      let json = await this.postJson('/detail', {
        serialNumber: this.serialNumber,
        checkCode: this.checkCode,
      });
      let extracted = extractFlashForgeDetailPayload(json);

      if (!extracted.ok && extracted.snMismatch) {
        const prevSn = this.serialNumber;
        const recovered = await this.discoverSerialNumber(false);
        if (recovered && recovered !== prevSn) {
          json = await this.postJson('/detail', {
            serialNumber: this.serialNumber,
            checkCode: this.checkCode,
          });
          extracted = extractFlashForgeDetailPayload(json);
        }
      }

      if (!extracted.ok || !extracted.detail) {
        if (extracted.authRejected) {
          this.consecutiveFailures = 0;
          const statusText = extracted.lanModeDisabled
            ? 'LAN Mode Off'
            : extracted.snMismatch
              ? 'SN Mismatch'
              : 'CheckCode Rejected';
          const reasonKey = `${statusText}:${extracted.errorMessage ?? ''}`;
          const message = extracted.lanModeDisabled
            ? `FlashForge LAN Mode is disabled on ${this.ip} (${extracted.errorMessage || 'Lan mode error'}). Enable Settings → Network → LAN Mode on the printer screen.`
            : extracted.errorMessage || 'FlashForge CheckCode/Serial rejected';

          this.state.connectionState = 'rejected';
          this.state.workState = 'error';
          this.state.statusText = statusText;
          if (this.lastRejectedReason !== reasonKey) {
            this.lastRejectedReason = reasonKey;
            this.logger.warn(message);
            this.emitEvent({
              level: 'error',
              type: extracted.lanModeDisabled ? 'lan_mode_disabled' : 'auth_rejected',
              message,
            });
          }
          this.emitState();
          nextDelay = POLL_OFFLINE_MS;
          return;
        }
        throw new Error(extracted.errorMessage || 'Invalid FlashForge /detail response');
      }

      const wasConnected = this.state.connectionState === 'connected';
      this.consecutiveFailures = 0;
      this.lastRejectedReason = '';

      const rootSn = extractFlashForgeSerialFromJson(json);
      if (rootSn) {
        this.applyDiscoveredSn(rootSn, 'http-detail');
      }

      const { nextState, discoveredSn } = parseFlashForgeDetailToPatch(
        extracted.detail,
        this.ip,
        this.def,
        this.state,
        this.cameraOverride,
      );

      if (discoveredSn && discoveredSn !== this.serialNumber) {
        this.applyDiscoveredSn(discoveredSn, 'http-detail');
      }

      if (!this.loggedFirstDetail) {
        this.loggedFirstDetail = true;
        this.logger.log(
          `Telemetry OK from ${this.ip} (status="${nextState.statusText}", nozzle=${nextState.temperatures.nozzle.actual}/${nextState.temperatures.nozzle.target}°C, bed=${nextState.temperatures.bed.actual}/${nextState.temperatures.bed.target}°C, chamber=${nextState.temperatures.chamber.actual ?? 'n/a'}°C, rackSource=${nextState.filamentRack?.source ?? 'none'})`,
        );
      }

      this.state = nextState;
      this.emit('state', { ...this.state });

      if (!this.serialNumber) {
        void this.discoverSerialNumber(false);
      }

      if (!wasConnected) {
        this.emitEvent({
          level: 'info',
          type: 'connected',
          message: `Connected to ${this.def.displayName} (${this.ip}:${this.def.defaultApiPort})`,
        });
      }

      const firstFault = this.state.hmsAlerts?.[0];
      const faultCode = firstFault ? `${firstFault.code}:${firstFault.message}` : '';
      if (firstFault && faultCode && faultCode !== this.lastFaultCode) {
        this.lastFaultCode = faultCode;
        this.emitEvent({
          level: firstFault.severity === 'error' ? 'error' : 'warn',
          type: 'printer_fault',
          message: firstFault.message,
          payload: { code: firstFault.code },
        });
      } else if (!faultCode) {
        this.lastFaultCode = '';
      }
    } catch (err) {
      this.consecutiveFailures++;
      nextDelay = POLL_OFFLINE_MS;
      const errMsg = (err as Error).message;
      if (this.consecutiveFailures === 1) {
        this.logger.warn(`Poll error on ${this.ip}:${this.def.defaultApiPort}: ${errMsg}`);
      }
      if (this.consecutiveFailures === OFFLINE_THRESHOLD) {
        this.state.connectionState = 'disconnected';
        this.state.workState = 'offline';
        this.state.statusText = 'Offline';
        this.emitState();
        this.emitEvent({
          level: 'warn',
          type: 'offline',
          message: `FlashForge ${this.ip}:${this.def.defaultApiPort} unreachable: ${errMsg}`,
        });
      }
    } finally {
      this.polling = false;
      this.scheduleNextPoll(nextDelay);
    }
  }

  private ensureAuthConfigured(): void {
    if (!this.checkCode) {
      throw new Error(
        `FlashForge ${this.ip} requires a LAN CheckCode (Settings → Network → LAN Mode on printer screen).`,
      );
    }
  }

  private async postJson(
    endpoint: string,
    body: Record<string, unknown>,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.checkCode) headers.CheckCode = this.checkCode;
    if (this.serialNumber) headers.SerialNumber = this.serialNumber;

    const res = await fetch(`http://${this.ip}:${this.def.defaultApiPort}${endpoint}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 || res.status === 403) {
      return { code: res.status, msg: 'CheckCode unauthorized' };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} on ${endpoint}: ${text.slice(0, 120)}`);
    }
    return res.json();
  }

  private async executeWithSnHeal<T>(
    opLabel: string,
    runner: () => Promise<{
      ok: boolean;
      snMismatch: boolean;
      errorMessage?: string;
      value?: T;
    }>,
  ): Promise<T> {
    this.ensureAuthConfigured();
    if (!this.serialNumber) {
      await this.discoverSerialNumber(true);
    }

    let res = await runner();
    if (!res.ok && res.snMismatch) {
      const prevSn = this.serialNumber;
      const freshSn = await this.discoverSerialNumber(true);
      if (freshSn && freshSn !== prevSn) {
        res = await runner();
      }
    }

    if (!res.ok) {
      if (res.snMismatch) {
        throw new Error(
          `FlashForge SN mismatch (${res.errorMessage || 'SN is different'}). Không thể tự đọc Serial Number từ ${this.ip} — vui lòng nhập đúng SN trên màn hình máy (Settings → About/Network) trong mục Quản trị Thiết bị.`,
        );
      }
      throw new Error(res.errorMessage || `FlashForge ${opLabel} failed`);
    }

    return res.value as T;
  }

  private async sendControl(cmd: string, args: Record<string, unknown>): Promise<void> {
    await this.executeWithSnHeal(`command ${cmd}`, async () => {
      const body = buildFlashForgeControlBody(this.serialNumber, this.checkCode, cmd, args);
      const json = await this.postJson('/control', body, 8_000);
      const parsed = extractFlashForgeDetailPayload(json);
      return {
        ok: parsed.ok,
        snMismatch: parsed.snMismatch,
        errorMessage: parsed.errorMessage,
      };
    });
  }

  async pause(): Promise<void> {
    await this.sendControl('jobCtl_cmd', { jobID: '', action: 'pause' });
  }

  async resume(): Promise<void> {
    await this.sendControl('jobCtl_cmd', { jobID: '', action: 'continue' });
  }

  async stop(): Promise<void> {
    await this.sendControl('jobCtl_cmd', { jobID: '', action: 'cancel' });
  }

  async emergencyStop(): Promise<void> {
    await this.sendControl('jobCtl_cmd', { jobID: '', action: 'cancel' });
    this.emitEvent({
      level: 'warn',
      type: 'estop',
      message: 'Sent immediate job cancel / emergency stop to FlashForge Creator 5',
    });
  }

  async home(_axes = 'all'): Promise<void> {
    throw new BadRequestException(
      'FlashForge Creator 5 HTTP API (:8898) does not support remote homing; use the printer touchscreen.',
    );
  }

  async setLight(on: boolean): Promise<void> {
    await this.sendControl('lightControl_cmd', { status: on ? 'open' : 'close' });
    this.state.lightOn = on;
    this.emitState();
  }

  async setTemperature(target: { nozzle?: number; bed?: number; chamber?: number }): Promise<void> {
    const limits = this.def.specs.thermalLimits;
    const activeIdx = Math.max(
      0,
      this.state.filamentSlots?.findIndex((s) => s.status === 'active') ?? 0,
    );
    const nozzles = [-200, -200, -200, -200];
    let hasChange = false;

    let nozzleTarget: number | undefined;
    if (target.nozzle !== undefined) {
      nozzleTarget = Math.max(0, Math.min(limits.maxNozzleTemp, Math.round(target.nozzle)));
      if (nozzleTarget === 0) {
        nozzles.fill(0);
      } else {
        nozzles[activeIdx] = nozzleTarget;
      }
      hasChange = true;
    }

    let bedTarget: number | undefined;
    let platformArg = -200;
    if (target.bed !== undefined) {
      bedTarget = Math.max(0, Math.min(limits.maxBedTemp, Math.round(target.bed)));
      platformArg = bedTarget;
      hasChange = true;
    }

    let chamberTarget: number | undefined;
    let chamberArg = -200;
    if (target.chamber !== undefined && this.def.capabilities.chamberSensor) {
      chamberTarget = Math.max(0, Math.min(limits.maxChamberTemp, Math.round(target.chamber)));
      chamberArg = chamberTarget;
      hasChange = true;
    }

    if (!hasChange) return;

    await this.sendControl('temperatureCtl_cmd', {
      nozzles,
      platform: platformArg,
      chamber: chamberArg,
    });
    if (nozzleTarget !== undefined) this.state.temperatures.nozzle.target = nozzleTarget;
    if (bedTarget !== undefined) this.state.temperatures.bed.target = bedTarget;
    if (chamberTarget !== undefined) this.state.temperatures.chamber.target = chamberTarget;
    this.emitState();
  }

  async setFan(fan: 'model' | 'aux' | 'case', speedPercent: number): Promise<void> {
    const pct = Math.max(0, Math.min(100, Math.round(speedPercent)));
    const scaled255 = Math.round((pct / 100) * 255);
    if (fan === 'case') {
      await this.sendControl('circulateCtl_cmd', {
        internal: pct > 0 ? 'open' : 'close',
        external: pct > 0 ? 'open' : 'close',
      });
      this.state.fans.case = pct;
    } else if (fan === 'aux') {
      await this.sendControl('printerCtl_cmd', {
        speed: -200,
        zAxisCompensation: -200,
        coolingFan: -200,
        chamberFan: scaled255,
      });
      this.state.fans.aux = pct;
    } else {
      await this.sendControl('printerCtl_cmd', {
        speed: -200,
        zAxisCompensation: -200,
        coolingFan: scaled255,
        chamberFan: -200,
      });
      this.state.fans.model = pct;
    }
    this.emitState();
  }

  async setSpeedMode(mode: 50 | 100 | 130 | 160): Promise<void> {
    await this.sendControl('printerCtl_cmd', {
      speed: mode,
      coolingFan: -200,
      chamberFan: -200,
      zAxisCompensation: -200,
    });
  }

  async setFilamentSlot(slot: number, material: string, colorHex: string): Promise<void> {
    const idx = Math.max(1, Math.min(this.def.extruderCount, Math.round(slot)));
    const mat = material.trim().toUpperCase();
    const rgb = colorHex.trim().toUpperCase();
    const slots = [...(this.state.filamentSlots ?? [])];
    const i = idx - 1;
    slots[i] = {
      slot: idx,
      label: `T${idx}`,
      boxId: 1,
      material: mat,
      colorHex: rgb,
      status: slots[i]?.status === 'active' ? 'active' : 'loaded',
    };
    this.state.filamentSlots = slots;
    this.emitState();

    if (this.state.connectionState === 'connected' && this.checkCode && this.serialNumber) {
      try {
        await this.sendControl('msConfig_cmd', { slot: idx, mt: mat, rgb });
      } catch (err) {
        this.logger.warn(`msConfig_cmd failed for slot ${idx}: ${(err as Error).message}`);
      }
    }
  }

  async listFiles(): Promise<
    Array<{
      name: string;
      path: string;
      sizeBytes: number;
      kind: 'model' | 'timelapse' | 'other';
    }>
  > {
    return this.executeWithSnHeal('gcodeList', async () => {
      const json = await this.postJson(
        '/gcodeList',
        {
          serialNumber: this.serialNumber,
          checkCode: this.checkCode,
        },
        8_000,
      );
      const parsed = extractFlashForgeDetailPayload(json);
      if (!parsed.ok) {
        return {
          ok: false,
          snMismatch: parsed.snMismatch,
          errorMessage: parsed.errorMessage,
        };
      }
      return {
        ok: true,
        snMismatch: false,
        value: parseFlashForgeGcodeList(json),
      };
    });
  }

  async startPrint(
    filename: string,
    autoLevelOrOpts: boolean | { autoLevel?: boolean; flowCali?: boolean; timelapse?: boolean } = true,
  ): Promise<void> {
    const autoLevel =
      typeof autoLevelOrOpts === 'boolean' ? autoLevelOrOpts : autoLevelOrOpts?.autoLevel !== false;
    const flowCalibration =
      typeof autoLevelOrOpts === 'object' && autoLevelOrOpts ? Boolean(autoLevelOrOpts.flowCali) : false;
    const timeLapseVideo =
      typeof autoLevelOrOpts === 'object' && autoLevelOrOpts ? Boolean(autoLevelOrOpts.timelapse) : false;
    await this.executeWithSnHeal(`print "${filename}"`, async () => {
      const json = await this.postJson(
        '/printGcode',
        {
          serialNumber: this.serialNumber,
          checkCode: this.checkCode,
          fileName: filename,
          levelingBeforePrint: autoLevel,
          flowCalibration,
          timeLapseVideo,
        },
        10_000,
      );
      const parsed = extractFlashForgeDetailPayload(json);
      return {
        ok: parsed.ok,
        snMismatch: parsed.snMismatch,
        errorMessage: parsed.errorMessage,
      };
    });
  }

  async uploadAndPrint(opts: {
    filename: string;
    content: Buffer;
    startNow?: boolean;
    autoLevel?: boolean;
    slotIndex?: number;
    amsMapping?: number[];
    flowCali?: boolean;
    timelapse?: boolean;
  }): Promise<{ uploaded: boolean; started: boolean; filename: string }> {
    const safeName = opts.filename.replace(/[^a-zA-Z0-9._\-() ]/g, '_');
    const startNow = opts.startNow !== false;
    const autoLevel = opts.autoLevel !== false;
    const amsMapping =
      opts.amsMapping && opts.amsMapping.length > 0
        ? opts.amsMapping
        : typeof opts.slotIndex === 'number' && opts.slotIndex >= 0
          ? [opts.slotIndex]
          : undefined;

    await this.executeWithSnHeal(`upload "${safeName}"`, async () => {
      const headers = buildFlashForgeUploadHeaders({
        serialNumber: this.serialNumber,
        checkCode: this.checkCode,
        filename: safeName,
        fileSize: opts.content.byteLength,
        printNow: startNow,
        levelingBeforePrint: autoLevel,
        flowCalibration: Boolean(opts.flowCali),
        timeLapseVideo: Boolean(opts.timelapse),
        amsMapping,
        slotDetails: this.state.filamentSlots,
      });

      const form = new FormData();
      form.append(
        'gcodeFile',
        new Blob([new Uint8Array(opts.content)], { type: 'application/octet-stream' }),
        safeName,
      );

      const res = await fetch(`http://${this.ip}:${this.def.defaultApiPort}/uploadGcode`, {
        method: 'POST',
        headers,
        body: form,
        signal: AbortSignal.timeout(45_000),
      });

      const text = await res.text().catch(() => '');
      if (!res.ok) {
        return {
          ok: false,
          snMismatch: /\bsn\b|serial/i.test(text),
          errorMessage: `FlashForge upload failed (HTTP ${res.status}): ${text.slice(0, 140)}`,
        };
      }

      if (text) {
        try {
          const json = JSON.parse(text) as unknown;
          const parsed = extractFlashForgeDetailPayload(json);
          if (!parsed.ok) {
            return {
              ok: false,
              snMismatch: parsed.snMismatch,
              errorMessage: parsed.errorMessage || 'FlashForge upload rejected by printer',
            };
          }
        } catch {
          /* non-JSON 2xx response */
        }
      }

      return { ok: true, snMismatch: false };
    });

    this.logger.log(
      `Uploaded "${safeName}" (${opts.content.byteLength}B) to ${this.ip} (printNow=${startNow})`,
    );
    return { uploaded: true, started: startNow, filename: safeName };
  }

  private emitState(): void {
    this.state.updatedAt = Date.now();
    this.emit('state', { ...this.state });
  }

  private emitEvent(ev: DriverEvent): void {
    this.emit('event', ev);
  }
}
