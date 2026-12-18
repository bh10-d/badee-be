import { Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { EventEmitter } from 'events';
import mqtt, { type MqttClient } from 'mqtt';
import type {
  DriverEvent,
  DriverInitConfig,
  IPrinterDriver,
  PrinterCapabilities,
  UnifiedPrinterState,
} from '../../core/printer-driver.interface';
import { type BambuModelDefinition, getBambuModelDef } from '../bambu-catalog';
import { packageGcodeIntoBambu3mf } from '../protocol/bambu-3mf.util';
import {
  deleteBambuFtpsFile,
  downloadBambuFtpsFile,
  listBambuFtpsFiles,
  uploadFileToBambuFtps,
} from '../protocol/bambu-ftps.util';
import {
  type BambuPrintReportPayload,
  mapSpeedModeToBambuLevel,
  mergeBambuTelemetry,
} from '../protocol/bambu-telemetry.util';

/**
 * Universal Bambu Lab LAN-Mode Driver supporting all 16 BambuStudio FDM models:
 * - A Series: A1 (`N2S`), A1 mini (`N1`), A2L (`N9`) + AMS Lite 4-slot
 * - P Series: P1P (`C11`), P1S (`C12`), P2S (`N7`), P3C (`N11`) + AMS
 * - X Series: X1 (`BL-P002`), X1C (`BL-P001`), X1E (`C13`), X2D (`N6`) + AMS + Chamber
 * - H Series: H2S (`O1S`), H2D (`O1D`), H2D Pro (`O1E`), H2C (`O1C`), H3C (`N10`)
 *
 * Protocols:
 * - Telemetry & Commands: MQTT over TLS (`:8883`, username `bblp` + 8-char LAN Access Code)
 * - Print Upload: Auto-packages `.gcode` into `.gcode.3mf` (with MD5 + thumbnail) → Implicit FTPS (`:990`)
 * - Live Camera: Native TLS `:6000` 720p stream on A1 / A1 mini / A2L / P1P / P1S (or custom URL override)
 */
export class BambuLanDriver extends EventEmitter implements IPrinterDriver {
  readonly printerId: string;
  readonly brand = 'bambu' as const;
  readonly model: string;

  private readonly def: BambuModelDefinition;
  private readonly logger: Logger;
  private readonly ip: string;
  private readonly serialNumber: string;
  private readonly accessCode: string;

  private client: MqttClient | null = null;
  private pushAllTimer: ReturnType<typeof setInterval> | null = null;
  private seqId = 1;
  private state: UnifiedPrinterState;

  constructor(config: DriverInitConfig) {
    super();
    this.printerId = config.printerId;
    this.def = getBambuModelDef(config.model);
    this.model = this.def.slug;
    this.ip = config.ip;
    this.serialNumber = String(
      config.serialNumber || config.credentials.serialNumber || config.credentials.sn || '',
    ).trim();
    this.accessCode = String(
      config.credentials.accessCode || config.credentials.lanToken || config.credentials.password || '',
    ).trim();

    this.logger = new Logger(`BambuDriver:${this.def.slug}:${this.printerId}`);

    const hasCustomCam = Boolean(config.cameraUrl);
    const supportsLocalTlsCam = this.def.localCameraProtocol === 'tls6000' && Boolean(this.accessCode);
    const supportsLocalRtspsCam = this.def.localCameraProtocol === 'rtsps322' && Boolean(this.accessCode);
    const streamUrl = hasCustomCam
      ? config.cameraUrl!
      : supportsLocalTlsCam
        ? `bambu-local://${this.ip}:6000`
        : supportsLocalRtspsCam
          ? `bambu-rtsps://${this.ip}:322`
          : null;

    const rackLabel = this.def.amsType === 'ams_lite' ? 'AMS Lite (4 slots)' : 'AMS (4 slots)';

    this.state = {
      printerId: this.printerId,
      brand: 'bambu',
      model: this.model,
      ip: this.ip,
      serialNumber: this.serialNumber || null,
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
        available: Boolean(streamUrl),
        streamUrl,
        protocol: streamUrl ? (supportsLocalRtspsCam && !hasCustomCam ? 'webrtc' : 'mjpeg') : 'none',
      },
      filamentSlots: [1, 2, 3, 4].map((slot) => ({
        slot,
        label: `A${slot}`,
        boxId: 1,
        material: 'Empty',
        colorHex: '#475569',
        status: 'empty',
      })),
      filamentRack: {
        detectedBoxes: 1,
        totalSlots: 4,
        supportsSlotEdit: true,
        source: 'unknown',
        note: `${rackLabel} — awaiting telemetry`,
      },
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
    this.disconnect();

    if (!this.serialNumber || !this.accessCode) {
      this.state = {
        ...this.state,
        connectionState: 'awaiting_sn',
        workState: 'offline',
        statusText: !this.serialNumber ? 'Missing Serial Number' : 'Need 8-digit LAN Access Code',
        updatedAt: Date.now(),
      };
      this.emitState();
      this.emitEvent(
        'warn',
        'bambu_credentials_missing',
        !this.serialNumber
          ? 'Missing Bambu Serial Number — use LAN Scan to auto-detect it.'
          : 'Enter the 8-digit LAN Access Code shown on your Bambu printer screen (Settings → LAN Only Mode) in Devices.',
      );
      return;
    }

    this.state = {
      ...this.state,
      connectionState: 'connecting',
      statusText: 'Connecting (MQTT TLS)...',
      updatedAt: Date.now(),
    };
    this.emitState();

    const reportTopic = `device/${this.serialNumber}/report`;
    const client = mqtt.connect(`mqtts://${this.ip}:8883`, {
      username: 'bblp',
      password: this.accessCode,
      rejectUnauthorized: false,
      reconnectPeriod: 5_000,
      connectTimeout: 10_000,
      keepalive: 30,
      clientId: `badee-${this.def.slug}-${this.printerId.slice(-6)}-${Math.random().toString(36).slice(2, 6)}`,
    });
    this.client = client;

    client.on('connect', () => {
      this.logger.log(`Connected to ${this.def.displayName} (${this.ip}, SN=${this.serialNumber})`);
      this.state = {
        ...this.state,
        connectionState: 'connected',
        workState: this.state.workState === 'offline' ? 'idle' : this.state.workState,
        statusText: this.state.statusText === 'Offline' ? 'Connected' : this.state.statusText,
        updatedAt: Date.now(),
      };
      this.emitState();
      this.emitEvent('info', 'connected', `Connected to ${this.def.displayName} at ${this.ip}`);

      client.subscribe(reportTopic, { qos: 0 }, (err) => {
        if (err) {
          this.logger.warn(`Failed to subscribe to ${reportTopic}: ${err.message}`);
          return;
        }
        void this.requestPushAll();
      });

      if (this.pushAllTimer) clearInterval(this.pushAllTimer);
      this.pushAllTimer = setInterval(() => {
        if (this.client?.connected) {
          void this.requestPushAll();
        }
      }, 45_000);
    });

    client.on('message', (_topic: string, payload: Buffer) => {
      try {
        const msg = JSON.parse(payload.toString('utf8')) as {
          print?: BambuPrintReportPayload;
        };
        if (msg.print && typeof msg.print === 'object') {
          this.state = mergeBambuTelemetry(this.state, msg.print);
          this.emitState();
        }
      } catch {
        /* ignore malformed packets */
      }
    });

    client.on('error', (err: Error) => {
      this.logger.warn(`Bambu MQTT error (${this.ip}): ${err.message}`);
      const isAuth = /not authorized|bad user|connack/i.test(err.message);
      this.state = {
        ...this.state,
        connectionState: isAuth ? 'rejected' : 'disconnected',
        workState: 'offline',
        statusText: isAuth ? 'Invalid LAN Access Code' : 'MQTT Error',
        updatedAt: Date.now(),
      };
      this.emitState();
    });

    client.on('offline', () => {
      this.state = {
        ...this.state,
        connectionState: 'disconnected',
        workState: 'offline',
        statusText: 'Offline',
        updatedAt: Date.now(),
      };
      this.emitState();
    });
  }

  disconnect(): void {
    if (this.pushAllTimer) {
      clearInterval(this.pushAllTimer);
      this.pushAllTimer = null;
    }
    if (this.client) {
      try {
        this.client.end(true);
      } catch {
        /* ignore */
      }
      this.client = null;
    }
  }

  private nextSeq(): string {
    this.seqId = (this.seqId % 999_999) + 1;
    return String(this.seqId);
  }

  private publishRequest(payload: Record<string, unknown>): Promise<void> {
    if (!this.client?.connected) {
      return Promise.reject(new Error(`${this.def.displayName} (${this.ip}) is not connected`));
    }
    const topic = `device/${this.serialNumber}/request`;
    const body = JSON.stringify(payload);
    return new Promise((resolve, reject) => {
      this.client!.publish(topic, body, { qos: 0 }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private async requestPushAll(): Promise<void> {
    try {
      await this.publishRequest({
        pushing: {
          sequence_id: this.nextSeq(),
          command: 'pushall',
          version: 1,
          push_target: 1,
        },
      });
    } catch {
      /* ignore transient pushall errors */
    }
  }

  private sendGcodeLine(gcode: string): Promise<void> {
    return this.publishRequest({
      print: {
        sequence_id: this.nextSeq(),
        command: 'gcode_line',
        param: gcode.endsWith('\n') ? gcode : `${gcode}\n`,
      },
    });
  }

  async startPrint(
    filename: string,
    opts?: {
      autoLevel?: boolean;
      amsMapping?: number[];
      timelapse?: boolean;
      flowCali?: boolean;
      vibrationCali?: boolean;
      useAms?: boolean;
    },
  ): Promise<void> {
    const clean = filename.replace(/^\/+/, '');
    const is3mf = /\.3mf$/i.test(clean);
    const mapping =
      Array.isArray(opts?.amsMapping) && opts.amsMapping.length > 0
        ? opts.amsMapping.map((s) => Math.max(-1, Math.min(15, Math.round(s))))
        : [0];
    if (is3mf) {
      await this.publishRequest({
        print: {
          sequence_id: this.nextSeq(),
          command: 'project_file',
          param: 'Metadata/plate_1.gcode',
          project_id: '0',
          profile_id: '0',
          task_id: '0',
          subtask_id: '0',
          subtask_name: clean.replace(/\.gcode\.3mf$|\.3mf$/i, ''),
          file: '',
          url: `ftp:///${clean}`,
          md5: '',
          timelapse: Boolean(opts?.timelapse),
          bed_type: 'auto',
          bed_leveling: opts?.autoLevel !== false,
          flow_cali: Boolean(opts?.flowCali),
          vibration_cali: Boolean(opts?.vibrationCali),
          layer_inspect: false,
          use_ams: opts?.useAms !== false,
          ams_mapping: mapping,
        },
      });
    } else {
      await this.publishRequest({
        print: {
          sequence_id: this.nextSeq(),
          command: 'gcode_file',
          param: `/${clean}`,
        },
      });
    }
    this.emitEvent('info', 'print_started', `Started print "${clean}" on ${this.def.displayName}`);
  }

  async uploadAndPrint(opts: {
    filename: string;
    content: Buffer;
    startNow?: boolean;
    autoLevel?: boolean;
    slotIndex?: number;
    amsMapping?: number[];
    timelapse?: boolean;
    flowCali?: boolean;
    vibrationCali?: boolean;
    useAms?: boolean;
  }): Promise<{ uploaded: boolean; started: boolean; filename: string }> {
    if (!this.accessCode || !this.serialNumber) {
      throw new Error('Bambu Serial Number and 8-digit LAN Access Code are required for FTPS upload.');
    }

    const baseSafe = opts.filename.replace(/^\/+/, '').replace(/[/\\]/g, '_');
    const already3mf = /\.3mf$/i.test(baseSafe);
    // Auto-wrap raw .gcode into genuine Bambu .gcode.3mf (with MD5 + PNG thumbnail) so project_file + AMS mapping work!
    const remoteFilename = already3mf ? baseSafe : `${baseSafe.replace(/\.(gcode|gco)$/i, '')}.gcode.3mf`;
    const payloadBuffer = already3mf ? opts.content : packageGcodeIntoBambu3mf(opts.content);
    const payloadMd5 = createHash('md5').update(payloadBuffer).digest('hex');

    await uploadFileToBambuFtps({
      host: this.ip,
      port: 990,
      username: 'bblp',
      password: this.accessCode,
      remoteFilename,
      content: payloadBuffer,
    });

    const startNow = opts.startNow !== false;
    const mapping =
      Array.isArray(opts.amsMapping) && opts.amsMapping.length > 0
        ? opts.amsMapping.map((s) => Math.max(-1, Math.min(15, Math.round(s))))
        : [Math.max(0, Math.min(15, opts.slotIndex ?? 0))];

    if (startNow) {
      await this.publishRequest({
        print: {
          sequence_id: this.nextSeq(),
          command: 'project_file',
          param: 'Metadata/plate_1.gcode',
          project_id: '0',
          profile_id: '0',
          task_id: '0',
          subtask_id: '0',
          subtask_name: remoteFilename.replace(/\.gcode\.3mf$|\.3mf$/i, ''),
          file: '',
          url: `ftp:///${remoteFilename}`,
          md5: payloadMd5,
          timelapse: Boolean(opts.timelapse),
          bed_type: 'auto',
          bed_leveling: opts.autoLevel !== false,
          flow_cali: Boolean(opts.flowCali),
          vibration_cali: Boolean(opts.vibrationCali),
          layer_inspect: false,
          use_ams: opts.useAms !== false,
          ams_mapping: mapping,
        },
      });
    }

    const slotDesc = mapping.map((s) => (s >= 0 ? `A${s + 1}` : 'Ext')).join(', ');
    this.emitEvent(
      'info',
      'upload_print',
      `Uploaded "${remoteFilename}" via FTPS${startNow ? ` and started print (AMS ${slotDesc})` : ''}.`,
    );
    return { uploaded: true, started: startNow, filename: remoteFilename };
  }

  async pause(): Promise<void> {
    await this.publishRequest({
      print: { sequence_id: this.nextSeq(), command: 'pause' },
    });
  }

  async resume(): Promise<void> {
    await this.publishRequest({
      print: { sequence_id: this.nextSeq(), command: 'resume' },
    });
  }

  async stop(): Promise<void> {
    await this.publishRequest({
      print: { sequence_id: this.nextSeq(), command: 'stop' },
    });
  }

  async emergencyStop(): Promise<void> {
    await this.publishRequest({
      print: { sequence_id: this.nextSeq(), command: 'stop' },
    });
    await this.sendGcodeLine('M410').catch(() => {});
  }

  async setTemperature(target: { nozzle?: number; bed?: number; chamber?: number }): Promise<void> {
    const maxNoz = this.def.specs.thermalLimits.maxNozzleTemp;
    const maxBed = this.def.specs.thermalLimits.maxBedTemp;
    const maxChamber = this.def.specs.thermalLimits.maxChamberTemp;
    const lines: string[] = [];
    if (typeof target.nozzle === 'number') {
      lines.push(`M104 S${Math.max(0, Math.min(maxNoz, Math.round(target.nozzle)))}`);
    }
    if (typeof target.bed === 'number') {
      lines.push(`M140 S${Math.max(0, Math.min(maxBed, Math.round(target.bed)))}`);
    }
    if (typeof target.chamber === 'number' && maxChamber > 0) {
      lines.push(`M141 S${Math.max(0, Math.min(maxChamber, Math.round(target.chamber)))}`);
    }
    if (lines.length > 0) {
      await this.sendGcodeLine(lines.join('\n'));
    }
  }

  async skipObjects(objectIds: number[]): Promise<void> {
    const cleanIds = Array.from(new Set(objectIds.filter((n) => Number.isInteger(n) && n >= 0)));
    if (cleanIds.length === 0) return;
    await this.publishRequest({
      print: {
        sequence_id: this.nextSeq(),
        command: 'skip_objects',
        obj_list: cleanIds,
      },
    });
    this.emitEvent(
      'warn',
      'skip_objects',
      `Skipped object IDs [${cleanIds.join(', ')}] on ${this.def.displayName}`,
    );
  }

  async sendRawGcode(gcode: string): Promise<void> {
    await this.sendGcodeLine(gcode);
  }

  async listFiles(): Promise<
    Array<{
      name: string;
      path: string;
      sizeBytes: number;
      kind: 'model' | 'timelapse' | 'other';
      modifiedAt?: string;
    }>
  > {
    if (!this.accessCode) {
      throw new Error('Bambu LAN Access Code is required to browse SD card files');
    }
    return listBambuFtpsFiles({
      host: this.ip,
      port: 990,
      username: 'bblp',
      password: this.accessCode,
    });
  }

  async deleteFile(remotePath: string): Promise<void> {
    if (!this.accessCode) {
      throw new Error('Bambu LAN Access Code is required to delete SD card files');
    }
    await deleteBambuFtpsFile({
      host: this.ip,
      port: 990,
      username: 'bblp',
      password: this.accessCode,
      remotePath,
    });
  }

  async downloadFile(remotePath: string): Promise<Buffer> {
    if (!this.accessCode) {
      throw new Error('Bambu LAN Access Code is required to download SD card files');
    }
    return downloadBambuFtpsFile({
      host: this.ip,
      port: 990,
      username: 'bblp',
      password: this.accessCode,
      remotePath,
    });
  }

  async home(axes?: string): Promise<void> {
    const a = (axes || '').toUpperCase().replace(/[^XYZ]/g, '');
    await this.sendGcodeLine(a ? `G28 ${a.split('').join(' ')}` : 'G28');
  }

  async move(axis: 'x' | 'y' | 'z', deltaMm: number): Promise<void> {
    const feed = axis === 'z' ? 600 : 3000;
    const clamped = Math.max(-50, Math.min(50, deltaMm));
    await this.sendGcodeLine(`G91\nG0 ${axis.toUpperCase()}${clamped.toFixed(2)} F${feed}\nG90`);
  }

  async setLight(on: boolean): Promise<void> {
    await this.publishRequest({
      system: {
        sequence_id: this.nextSeq(),
        command: 'ledctrl',
        led_node: 'chamber_light',
        led_mode: on ? 'on' : 'off',
        led_on_time: 500,
        led_off_time: 500,
        loop_times: 1,
        interval_time: 1000,
      },
    });
  }

  async setFan(fan: 'model' | 'aux' | 'case', speedPercent: number): Promise<void> {
    const p = fan === 'model' ? 1 : fan === 'aux' ? 2 : 3;
    const pwm = Math.round((Math.max(0, Math.min(100, speedPercent)) / 100) * 255);
    await this.sendGcodeLine(`M106 P${p} S${pwm}`);
  }

  async setSpeedMode(mode: 50 | 100 | 130 | 160): Promise<void> {
    await this.publishRequest({
      print: {
        sequence_id: this.nextSeq(),
        command: 'print_speed',
        param: mapSpeedModeToBambuLevel(mode),
      },
    });
  }

  async runMaintenance(task: 'self_check' | 'auto_level' | 'vibration' | 'pid'): Promise<void> {
    if (task === 'auto_level') {
      await this.publishRequest({
        print: {
          sequence_id: this.nextSeq(),
          command: 'calibration',
          option: 1, // Bed leveling
        },
      });
    } else if (task === 'vibration') {
      await this.publishRequest({
        print: {
          sequence_id: this.nextSeq(),
          command: 'calibration',
          option: 2, // Vibration compensation
        },
      });
    } else {
      await this.publishRequest({
        print: {
          sequence_id: this.nextSeq(),
          command: 'calibration',
          option: this.def.series === 'a' ? 7 : 3, // Bed + Vibration (+ Motor Noise on A-series)
        },
      });
    }
  }

  async filamentOp(op: 'load' | 'unload', slot?: number): Promise<void> {
    const targetTray = op === 'unload' ? 255 : Math.max(0, Math.min(15, (slot ?? 1) - 1));
    await this.publishRequest({
      print: {
        sequence_id: this.nextSeq(),
        command: 'ams_change_filament',
        target: targetTray,
        curr_temp: 220,
        tar_temp: 220,
      },
    });
  }

  async setFilamentSlot(slot: number, material: string, colorHex: string): Promise<void> {
    const zeroIdx = Math.max(0, Math.min(15, slot - 1));
    const amsId = Math.floor(zeroIdx / 4);
    const trayId = zeroIdx % 4;
    const matUpper = material.trim().toUpperCase();
    const cleanHex = `${colorHex.replace(/^#/, '').slice(0, 6).toUpperCase()}FF`;
    const isPetg = matUpper.includes('PETG');
    const isAbs = matUpper.includes('ABS') || matUpper.includes('ASA');
    const isTpu = matUpper.includes('TPU');

    await this.publishRequest({
      print: {
        sequence_id: this.nextSeq(),
        command: 'ams_filament_setting',
        ams_id: amsId,
        tray_id: trayId,
        tray_info_idx: isAbs ? 'GFB99' : isPetg ? 'GFG99' : isTpu ? 'GFU99' : 'GFL99',
        tray_color: cleanHex,
        nozzle_temp_min: isAbs ? 240 : isPetg ? 220 : isTpu ? 200 : 190,
        nozzle_temp_max: isAbs ? 280 : isPetg ? 260 : isTpu ? 240 : 230,
        tray_type: matUpper,
      },
    });
  }

  private emitState(): void {
    this.emit('state', this.state);
  }

  private emitEvent(
    level: DriverEvent['level'],
    type: string,
    message: string,
    payload?: Record<string, unknown>,
  ): void {
    this.emit('event', { level, type, message, payload } satisfies DriverEvent);
  }
}
