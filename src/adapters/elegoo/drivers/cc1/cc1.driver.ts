import { createHash, randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { type RawData, WebSocket } from 'ws';
import type {
  DriverInitConfig,
  IPrinterDriver,
  PrinterCapabilities,
  PrinterWorkState,
  UnifiedPrinterState,
} from '../../../core/printer-driver.interface';
import type { HardwareSpecsOverride } from '../../../core/printer-specs';

const MAX_NOZZLE_TEMP = 320;
const MAX_BED_TEMP = 110;

const SDCP_MACHINE_STATUS: Record<number, { work: PrinterWorkState; text: string }> = {
  0: { work: 'idle', text: 'Idle' },
  1: { work: 'printing', text: 'Printing' },
  2: { work: 'busy', text: 'Transferring' },
  3: { work: 'busy', text: 'Calibrating' },
  4: { work: 'busy', text: 'Self-Check' },
};

const SDCP_PRINT_STATUS: Record<number, { work: PrinterWorkState; text: string }> = {
  0: { work: 'idle', text: 'Idle' },
  1: { work: 'busy', text: 'Homing' },
  2: { work: 'busy', text: 'Preparing' },
  3: { work: 'printing', text: 'Printing' },
  5: { work: 'paused', text: 'Pausing' },
  6: { work: 'paused', text: 'Paused' },
  7: { work: 'busy', text: 'Stopping' },
  8: { work: 'idle', text: 'Stopped' },
  9: { work: 'idle', text: 'Complete' },
  10: { work: 'busy', text: 'File Checking' },
  13: { work: 'printing', text: 'Printing' },
  16: { work: 'busy', text: 'Heating' },
  18: { work: 'busy', text: 'Preparing' },
  19: { work: 'busy', text: 'Calibrating' },
  20: { work: 'busy', text: 'Bed Leveling' },
};

/**
 * Elegoo Centauri Carbon (CC1) driver — SDCP v3 over WebSocket (`ws://<ip>:3030/websocket`).
 * Distinct from CC2 (which uses MQTT `:1883`).
 */
export class ElegooCc1Driver extends EventEmitter implements IPrinterDriver {
  readonly printerId: string;
  readonly brand = 'elegoo' as const;
  readonly model = 'cc1';

  private readonly ip: string;
  private readonly cameraOverride: string | null;
  private sn: string;

  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private firmwareSpecs: HardwareSpecsOverride | null = null;

  private state: UnifiedPrinterState;

  constructor(config: DriverInitConfig) {
    super();
    this.printerId = config.printerId;
    this.ip = config.ip;
    this.sn = config.serialNumber ?? '';
    this.cameraOverride = config.cameraUrl ?? null;

    this.state = {
      printerId: this.printerId,
      brand: this.brand,
      model: this.model,
      ip: this.ip,
      serialNumber: this.sn || null,
      connectionState: 'disconnected',
      workState: 'offline',
      statusText: 'Offline',
      temperatures: {
        nozzle: { actual: 0, target: 0 },
        bed: { actual: 0, target: 0 },
        chamber: { actual: null },
      },
      print: null,
      fans: { model: null, aux: null, case: null },
      lightOn: null,
      camera: {
        available: true,
        streamUrl: this.cameraOverride || `http://${this.ip}:3031/video`,
        protocol: 'mjpeg',
      },
      filamentSlots: [{ slot: 1, label: 'Ext', material: 'External', colorHex: '#1677ff', status: 'active' }],
      filamentRack: {
        detectedBoxes: 0,
        totalSlots: 1,
        supportsSlotEdit: false,
        source: 'single',
        note: 'Single spool (Elegoo CC1 không hỗ trợ hộp đa màu)',
      },
      updatedAt: Date.now(),
    };
  }

  getState(): UnifiedPrinterState {
    return this.state;
  }

  getCapabilities(): PrinterCapabilities {
    return {
      pause: true,
      resume: true,
      stop: true,
      emergencyStop: true,
      setTemperature: true,
      home: true,
      light: true,
      camera: true,
      multiMaterial: false,
      filamentLoadUnload: false,
      calibration: false,
      speedMode: true,
      chamberSensor: true,
      auxFan: true,
      caseFan: true,
    };
  }

  getFirmwareSpecs(): HardwareSpecsOverride | null {
    return this.firmwareSpecs;
  }

  connect(): void {
    this.stopped = false;
    this.clearTimers();
    this.discardSocket();
    this.setConnectionState('connecting');

    const url = `ws://${this.ip}:3030/websocket`;
    const ws = new WebSocket(url, { handshakeTimeout: 5000 });
    this.ws = ws;

    ws.on('open', () => {
      if (this.stopped) {
        ws.close();
        return;
      }
      this.setConnectionState('connected');
      this.state.workState = 'idle';
      this.state.statusText = 'Idle';
      this.emitState();

      // Request initial status (Cmd: 0), attributes (Cmd: 1), and enable MJPEG camera stream (Cmd: 386)
      this.sendSdcp(0, {});
      this.sendSdcp(1, {});
      this.sendSdcp(386, { Enable: 1 });

      this.pingTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send('ping');
        }
      }, 15_000);

      this.statusTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.sendSdcp(0, {});
        }
      }, 5_000);
    });

    ws.on('message', (raw: RawData) => {
      const text = raw.toString('utf8').trim();
      if (!text || text === 'pong') return;
      this.handleMessage(text);
    });

    ws.on('error', (err: Error) => {
      this.emit('event', {
        level: 'warn',
        type: 'sdcp_ws_error',
        message: `SDCP WebSocket (${this.ip}:3030) error: ${err.message}`,
      });
    });

    ws.on('close', () => {
      this.clearTimers();
      if (!this.stopped) {
        this.state.workState = 'offline';
        this.state.statusText = 'Offline';
        this.setConnectionState('disconnected');
        this.scheduleReconnect();
      }
    });
  }

  disconnect(): void {
    this.stopped = true;
    this.clearTimers();
    this.discardSocket();
    this.state.workState = 'offline';
    this.state.statusText = 'Offline';
    this.setConnectionState('disconnected');
  }

  async pause(): Promise<void> {
    this.sendSdcp(129, {});
  }

  async resume(): Promise<void> {
    this.sendSdcp(131, {});
  }

  async stop(): Promise<void> {
    this.sendSdcp(130, {});
  }

  async emergencyStop(): Promise<void> {
    this.sendSdcp(130, {});
  }

  async setTemperature(opts: { nozzle?: number; bed?: number }): Promise<void> {
    const data: Record<string, number> = {};
    if (opts.nozzle !== undefined) {
      data.TempTargetNozzle = Math.max(0, Math.min(MAX_NOZZLE_TEMP, Math.round(opts.nozzle)));
    }
    if (opts.bed !== undefined) {
      data.TempTargetHotbed = Math.max(0, Math.min(MAX_BED_TEMP, Math.round(opts.bed)));
    }
    if (Object.keys(data).length > 0) {
      this.sendSdcp(403, data);
    }
  }

  async setLight(on: boolean): Promise<void> {
    this.sendSdcp(403, { LightStatus: { SecondLight: on, RgbLight: [0, 0, 0] } });
    this.state.lightOn = on;
    this.emitState();
  }

  async setSpeedMode(mode: 50 | 100 | 130 | 160): Promise<void> {
    this.sendSdcp(403, { PrintSpeedPct: mode });
  }

  async home(axes = 'all'): Promise<void> {
    const norm = String(axes || 'all').toLowerCase();
    const axis = norm === 'xy' ? 'XY' : norm === 'z' ? 'Z' : 'XYZ';
    this.sendSdcp(402, { Axis: axis });
  }

  async move(axis: 'x' | 'y' | 'z', deltaMm: number): Promise<void> {
    const clamped = Math.max(-100, Math.min(100, deltaMm));
    this.sendSdcp(401, { Axis: axis.toUpperCase(), Step: clamped });
  }

  async setFan(fan: 'model' | 'aux' | 'case', speedPercent: number): Promise<void> {
    const pct = Math.max(0, Math.min(100, Math.round(speedPercent)));
    const key = fan === 'model' ? 'ModelFan' : fan === 'aux' ? 'AuxiliaryFan' : 'BoxFan';
    this.sendSdcp(403, { TargetFanSpeed: { [key]: pct } });
  }

  async startPrint(
    filename: string,
    autoLevelOrOpts: boolean | { autoLevel?: boolean; timelapse?: boolean } = true,
  ): Promise<void> {
    const autoLevel =
      typeof autoLevelOrOpts === 'boolean' ? autoLevelOrOpts : autoLevelOrOpts?.autoLevel !== false;
    const timelapse =
      typeof autoLevelOrOpts === 'object' && autoLevelOrOpts ? Boolean(autoLevelOrOpts.timelapse) : false;
    this.sendSdcp(128, {
      Filename: filename,
      StartLayer: 0,
      Calibration_switch: autoLevel ? 1 : 0,
      PrintPlatformType: 0,
      Tlp_Switch: timelapse ? 1 : 0,
    });
  }

  async uploadAndPrint(opts: {
    filename: string;
    content: Buffer;
    startNow?: boolean;
    autoLevel?: boolean;
    timelapse?: boolean;
  }): Promise<{ uploaded: boolean; started: boolean; filename: string }> {
    const safeName = opts.filename.replace(/[^a-zA-Z0-9._\-() ]/g, '_');
    const md5 = createHash('md5').update(opts.content).digest('hex');
    const uuid = randomUUID();
    const totalSize = opts.content.byteLength;
    // Standard ElegooLink / SDCP 1MB chunked upload (matches ElegooLink.cpp MAX_UPLOAD_PACKAGE_LENGTH = 1048576)
    const CHUNK_SIZE = 1024 * 1024;
    for (let offset = 0; offset < totalSize; offset += CHUNK_SIZE) {
      const end = Math.min(totalSize, offset + CHUNK_SIZE);
      const chunk = opts.content.subarray(offset, end);
      const form = new FormData();
      form.append('S-File-MD5', md5);
      form.append('Check', '1');
      form.append('Offset', String(offset));
      form.append('Uuid', uuid);
      form.append('TotalSize', String(totalSize));
      form.append(
        'File',
        new Blob([new Uint8Array(chunk)], { type: 'application/octet-stream' }),
        safeName,
      );

      const res = await fetch(`http://${this.ip}:3030/uploadFile/upload`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Elegoo CC1 upload failed (${res.status}): ${text.slice(0, 120)}`);
      }
      const bodyText = await res.text().catch(() => '');
      if (bodyText.startsWith('{')) {
        try {
          const parsed = JSON.parse(bodyText) as { code?: string; message?: string };
          if (parsed.code && parsed.code !== '000000') {
            throw new Error(`Elegoo CC1 upload rejected (${parsed.code}): ${parsed.message ?? bodyText.slice(0, 120)}`);
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('Elegoo CC1 upload rejected')) throw err;
        }
      }
    }

    let started = false;
    if (opts.startNow !== false) {
      await this.startPrint(safeName, {
        autoLevel: opts.autoLevel !== false,
        timelapse: Boolean(opts.timelapse),
      });
      started = true;
    }

    return { uploaded: true, started, filename: safeName };
  }

  private sendSdcp(cmd: number, data: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`Elegoo CC1 (${this.ip}) is not connected`);
    }
    const payload = {
      Id: this.sn || '',
      Data: {
        Cmd: cmd,
        Data: data,
        RequestID: randomUUID().replace(/-/g, '').slice(0, 16),
        MainboardID: this.sn,
        TimeStamp: Math.floor(Date.now() / 1000),
        From: 0,
      },
      Topic: `sdcp/request/${this.sn}`,
    };
    this.ws.send(JSON.stringify(payload));
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const topicStr = typeof msg.Topic === 'string' ? msg.Topic : '';
    const topicId = topicStr.startsWith('sdcp/') ? (topicStr.split('/')[2] ?? '') : '';
    const mainboardId =
      (typeof msg.MainboardID === 'string' && msg.MainboardID) ||
      (typeof (msg.Attributes as Record<string, unknown> | undefined)?.MainboardID === 'string'
        ? String((msg.Attributes as Record<string, unknown>).MainboardID)
        : '') ||
      topicId;
    if (mainboardId && mainboardId !== this.sn) {
      this.sn = mainboardId;
      this.state.serialNumber = mainboardId;
      this.emit('sn', mainboardId);
    }

    // Note: Elegoo CC1 firmware sometimes reports a legacy resin template string in Attributes.XYZsize
    // (e.g. "219x129x220"); keep the verified 256×256×256mm FDM build volume from catalog/DB override.
    const status = msg.Status as Record<string, unknown> | undefined;
    if (!status || typeof status !== 'object') return;

    if (typeof status.TempOfNozzle === 'number') {
      this.state.temperatures.nozzle.actual = Math.round(status.TempOfNozzle * 10) / 10;
    }
    if (typeof status.TempTargetNozzle === 'number') {
      this.state.temperatures.nozzle.target = Math.round(status.TempTargetNozzle);
    }
    if (typeof status.TempOfHotbed === 'number') {
      this.state.temperatures.bed.actual = Math.round(status.TempOfHotbed * 10) / 10;
    }
    if (typeof status.TempTargetHotbed === 'number') {
      this.state.temperatures.bed.target = Math.round(status.TempTargetHotbed);
    }
    if (typeof status.TempOfBox === 'number') {
      this.state.temperatures.chamber.actual = Math.round(status.TempOfBox * 10) / 10;
    }

    const curStatusArr = Array.isArray(status.CurrentStatus) ? status.CurrentStatus : [];
    const primaryCode = typeof curStatusArr[0] === 'number' ? curStatusArr[0] : 0;
    const printInfo = status.PrintInfo as Record<string, unknown> | undefined;
    const printCode = typeof printInfo?.Status === 'number' ? printInfo.Status : 0;

    // On Elegoo Centauri Carbon (FDM), CurrentStatus[0] === 1 means active print task;
    // PrintInfo.Status provides the exact sub-phase (Homing, Heating, Bed Leveling, Printing, Paused).
    const mapped =
      primaryCode === 1 && printCode > 0
        ? (SDCP_PRINT_STATUS[printCode] ?? { work: 'printing', text: 'Printing' })
        : (SDCP_MACHINE_STATUS[primaryCode] ?? { work: 'idle', text: `Status ${primaryCode}` });
    this.state.workState = mapped.work;
    this.state.statusText = mapped.text;

    const lightObj = status.LightStatus as Record<string, unknown> | undefined;
    if (lightObj) {
      if (typeof lightObj.SecondLight === 'boolean') {
        this.state.lightOn = lightObj.SecondLight;
      } else if (typeof lightObj.SecondLight === 'number') {
        this.state.lightOn = lightObj.SecondLight > 0;
      }
    }

    const fanObj = status.CurrentFanSpeed as Record<string, unknown> | undefined;
    if (fanObj) {
      if (typeof fanObj.ModelFan === 'number') this.state.fans.model = fanObj.ModelFan;
      if (typeof fanObj.AuxiliaryFan === 'number') this.state.fans.aux = fanObj.AuxiliaryFan;
      if (typeof fanObj.BoxFan === 'number') this.state.fans.case = fanObj.BoxFan;
    }

    const printFilename =
      typeof printInfo?.Filename === 'string' && printInfo.Filename.length > 0
        ? printInfo.Filename
        : typeof printInfo?.FileName === 'string' && printInfo.FileName.length > 0
          ? printInfo.FileName
          : '';

    if (printInfo && (printFilename || primaryCode === 1)) {
      const curTicks = typeof printInfo.CurrentTicks === 'number' ? printInfo.CurrentTicks : null;
      const totTicks = typeof printInfo.TotalTicks === 'number' ? printInfo.TotalTicks : null;
      // CC1 firmware reports CurrentTicks/TotalTicks in seconds (unlike resin ms ticks)
      const isMs = totTicks !== null && totTicks > 86400 * 10;
      const toSec = (v: number) => Math.round(isMs ? v / 1000 : v);
      const curLayer = typeof printInfo.CurrentLayer === 'number' ? printInfo.CurrentLayer : null;
      const totLayer = typeof printInfo.TotalLayer === 'number' ? printInfo.TotalLayer : null;
      const rawProgress = typeof printInfo.Progress === 'number' ? printInfo.Progress : 0;
      const progress =
        rawProgress > 0
          ? rawProgress
          : curLayer != null && totLayer && totLayer > 0
            ? Math.round((curLayer / totLayer) * 100)
            : 0;

      const elapsedSec = curTicks !== null && curTicks > 0 ? toSec(curTicks) : null;
      let remainingSec: number | null =
        curTicks !== null && totTicks !== null && totTicks > curTicks ? toSec(totTicks - curTicks) : null;
      if (remainingSec === null && elapsedSec !== null && progress > 0 && progress < 100) {
        remainingSec = Math.round((elapsedSec * (100 - progress)) / progress);
      }

      this.state.print = {
        filename: printFilename || this.state.print?.filename || 'Active Print',
        progress,
        currentLayer: curLayer,
        totalLayers: totLayer,
        elapsedSec,
        remainingSec,
      };
    } else if (mapped.work === 'idle') {
      this.state.print = null;
    }

    this.emitState();
  }

  private setConnectionState(next: UnifiedPrinterState['connectionState']): void {
    this.state.connectionState = next;
    this.emitState();
  }

  private emitState(): void {
    this.state.updatedAt = Date.now();
    this.emit('state', { ...this.state });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this.connect();
    }, 5_000);
  }

  private clearTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private discardSocket(): void {
    if (!this.ws) return;
    this.ws.removeAllListeners();
    try {
      this.ws.terminate();
    } catch {
      /* ignore */
    }
    this.ws = null;
  }
}
