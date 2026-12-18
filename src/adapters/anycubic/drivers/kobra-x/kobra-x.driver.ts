import { createHash, randomBytes } from 'crypto';
import { EventEmitter } from 'events';
import * as http from 'http';
import mqtt, { type MqttClient } from 'mqtt';
import type {
  DriverInitConfig,
  IPrinterDriver,
  PrinterCapabilities,
  PrinterWorkState,
  UnifiedPrinterState,
} from '../../../core/printer-driver.interface';
import {
  ANYCUBIC_RESULT_CODES,
  type AnycubicCtrlCredentials,
  computeAnycubicCtrlSign,
  decryptAnycubicCtrlInfo,
  KOBRA_X_MAX_BED_TEMP,
  KOBRA_X_MAX_NOZZLE_TEMP,
  type KobraXCredentials,
  type KobraXRackBox,
  rebuildKobraXRackSnapshot,
} from './kobra-x.protocol';

export { type AnycubicCtrlCredentials, computeAnycubicCtrlSign, decryptAnycubicCtrlInfo };

const MAX_NOZZLE_TEMP = KOBRA_X_MAX_NOZZLE_TEMP;
const MAX_BED_TEMP = KOBRA_X_MAX_BED_TEMP;

/**
 * Anycubic Kobra X (K4Pro) LAN Mode driver.
 *
 * Protocol flow:
 * 1. Queries `http://<ip>:18910/info` to verify LAN Mode & discover device metadata.
 * 2. Connects to local mTLS MQTT broker at `mqtts://<ip>:9883` for telemetry & control.
 * 3. Exposes local HTTP-FLV camera stream at `http://<ip>:18088/live/<token>` (consumed via MediaMTX).
 */
export class AnycubicKobraXDriver extends EventEmitter implements IPrinterDriver {
  readonly printerId: string;
  readonly brand = 'anycubic' as const;
  readonly model = 'kobra-x';

  private readonly ip: string;
  private readonly creds: KobraXCredentials;
  private readonly cameraOverride: string | null;

  private client: MqttClient | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private deviceId = '';
  private modelId = '';
  private activeTaskId = '-1';
  private colorBoxId = -1;
  private rackBoxes = new Map<
    number,
    {
      boxId: number;
      order: number;
      loadedSlot: number;
      slots: Array<{
        localIndex: number;
        material: string;
        colorHex: string;
        status: 'empty' | 'loaded' | 'active';
      }>;
    }
  >();
  private slotRouting = new Map<number, { boxId: number; localIndex: number }>();
  private fileUploadUrl: string | null = null;
  private lastDetailsFilename = '';
  private activeThumbnail: string | null = null;
  private seenTopics = new Set<string>();
  private pendingHomeZ = false;
  private state: UnifiedPrinterState;

  constructor(config: DriverInitConfig) {
    super();
    this.printerId = config.printerId;
    this.ip = config.ip;
    this.creds = config.credentials as KobraXCredentials;
    this.cameraOverride = config.cameraUrl ?? null;
    this.deviceId = this.creds.deviceId ?? config.serialNumber ?? '';
    this.modelId = this.creds.modelId ?? '';

    const defaultCam = `http://${this.ip}:18088/flv`;

    this.state = {
      printerId: this.printerId,
      brand: this.brand,
      model: this.model,
      ip: this.ip,
      serialNumber: this.deviceId || null,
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
        available: Boolean(this.cameraOverride || defaultCam),
        streamUrl: this.cameraOverride || defaultCam,
        protocol: 'flv',
      },
      filamentSlots: [1, 2, 3, 4].map((n) => ({
        slot: n,
        label: `A${n}`,
        boxId: -1,
        material: n === 1 ? 'PLA' : 'Empty',
        colorHex: n === 1 ? '#1677ff' : '#3f4451',
        status: n === 1 ? ('active' as const) : ('empty' as const),
      })),
      filamentRack: {
        detectedBoxes: 0,
        totalSlots: 4,
        supportsSlotEdit: true,
        source: 'unknown',
        note: 'Đầu in 4 cổng Kobra X (đang chờ đồng bộ màu từ LAN)',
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
      multiMaterial: true,
      filamentLoadUnload: true,
      calibration: true,
      speedMode: true,
      chamberSensor: false,
      auxFan: true,
      caseFan: false,
    };
  }

  async connect(): Promise<void> {
    this.stopped = false;
    this.clearTimers();
    this.discardClient();
    this.setConnectionState('connecting');

    // 1. Probe LAN Mode discovery endpoint (:18910/info) + signed /ctrl credential handshake
    let brokerUrl = `mqtts://${this.ip}:9883`;
    let infoToken = '';
    let ctrlInfoUrl = `http://${this.ip}:18910/ctrl`;

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`http://${this.ip}:18910/info`, { signal: controller.signal });
      clearTimeout(timeout);

      if (res.ok) {
        const info = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const discoveredId =
          (typeof info.device_id === 'string' && info.device_id) ||
          (typeof info.cn === 'string' && info.cn) ||
          this.deviceId;
        if (discoveredId && discoveredId !== this.deviceId) {
          this.deviceId = discoveredId;
          this.state.serialNumber = discoveredId;
          this.emit('sn', discoveredId);
        }
        const discoveredModelId = info.modelId ?? info.model_id;
        if (discoveredModelId !== undefined && discoveredModelId !== null) {
          this.modelId = String(discoveredModelId);
        }
        if (typeof info.ctrlInfoUrl === 'string' && info.ctrlInfoUrl.startsWith(`http://${this.ip}:`)) {
          ctrlInfoUrl = info.ctrlInfoUrl;
        }
        if (typeof info.token === 'string' && info.token) {
          infoToken = info.token;
          if (!this.creds.lanToken) {
            this.creds.lanToken = info.token;
            if (!this.cameraOverride) {
              this.state.camera = {
                available: true,
                streamUrl: `http://${this.ip}:18088/flv`,
                protocol: 'flv',
              };
            }
          }
        }
        this.state.statusText = 'LAN Ready (Authenticating...)';
        this.emitState();
      }
    } catch (err) {
      if (this.stopped) return;
      this.emit('event', {
        level: 'warn',
        type: 'lan_probe_failed',
        message: `Kobra X LAN probe (${this.ip}:18910) unreachable: ${(err as Error).message}`,
      });
      this.setConnectionState('disconnected');
      this.scheduleRetry();
      return;
    }

    if (this.stopped) return;

    // 2. Perform signed POST /ctrl handshake to dynamically obtain local MQTT username/password
    if (infoToken.length >= 32 && !this.creds.mqttUsername) {
      try {
        const ts = String(Date.now());
        const nonce = randomBytes(3).toString('hex');
        const did = randomBytes(16).toString('hex');
        const sign = computeAnycubicCtrlSign(infoToken, ts, nonce);
        const ctrlUrl = `${ctrlInfoUrl}?ts=${encodeURIComponent(ts)}&nonce=${encodeURIComponent(nonce)}&sign=${encodeURIComponent(sign)}&did=${encodeURIComponent(did)}`;

        const ctrlRes = await fetch(ctrlUrl, {
          method: 'POST',
          signal: AbortSignal.timeout(5000),
        });
        if (ctrlRes.ok) {
          const ctrlJson = (await ctrlRes.json().catch(() => ({}))) as Record<string, unknown>;
          const dataObj =
            ctrlJson.data && typeof ctrlJson.data === 'object'
              ? (ctrlJson.data as Record<string, unknown>)
              : ctrlJson;

          if (typeof dataObj.info === 'string') {
            const decrypted = decryptAnycubicCtrlInfo(
              dataObj.info,
              infoToken,
              typeof dataObj.token === 'string' ? dataObj.token : undefined,
            );
            if (decrypted) {
              if (decrypted.broker?.includes(this.ip)) {
                brokerUrl = decrypted.broker;
              }
              if (decrypted.username) this.creds.mqttUsername = decrypted.username;
              if (decrypted.password) this.creds.mqttPassword = decrypted.password;
              if (decrypted.clientCertPem) this.creds.clientCertPem = decrypted.clientCertPem;
              if (decrypted.clientKeyPem) this.creds.clientKeyPem = decrypted.clientKeyPem;
              if (decrypted.deviceId && decrypted.deviceId !== this.deviceId) {
                this.deviceId = decrypted.deviceId;
                this.state.serialNumber = decrypted.deviceId;
                this.emit('sn', decrypted.deviceId);
              }
            } else {
              this.emit('event', {
                level: 'warn',
                type: 'ctrl_decrypt_failed',
                message: `Kobra X /ctrl returned encrypted credentials that could not be decrypted`,
              });
            }
          }
        }
      } catch (err) {
        this.emit('event', {
          level: 'warn',
          type: 'ctrl_handshake_failed',
          message: `Kobra X /ctrl handshake failed: ${(err as Error).message}`,
        });
      }
    }

    if (this.stopped) return;

    const clientId = `printfarm_${randomBytes(6).toString('hex')}`;
    this.client = mqtt.connect(brokerUrl, {
      clientId,
      username: this.creds.mqttUsername || undefined,
      password: this.creds.mqttPassword || this.creds.lanToken || undefined,
      cert: this.creds.clientCertPem || undefined,
      key: this.creds.clientKeyPem || undefined,
      rejectUnauthorized: false,
      protocolVersion: 4,
      keepalive: 60,
      reconnectPeriod: 5000,
    });

    this.client.on('connect', () => {
      // Subscribe to `#` on the printer's dedicated local MQTT broker so we receive
      // all telemetry & video stream token responses regardless of topic prefix.
      this.client?.subscribe('#', { qos: 1 });
      this.setConnectionState('connected');
      this.state.workState = 'idle';
      this.state.statusText = 'Idle';
      this.emitState();
      // Request initial telemetry (info, print, tempature, status, light, fan, multiColorBox) & wake camera
      this.publishControl('info', 'query', {});
      this.publishControl('print', 'query', {});
      this.publishControl('tempature', 'query', {});
      this.publishControl('status', 'query', {});
      this.publishControl('light', 'query', {});
      this.publishControl('fan', 'query', {});
      this.publishControl('multiColorBox', 'getInfo', {});
      this.publishControl('video', 'startCapture', {});
      this.emit('event', {
        level: 'info',
        type: 'connected',
        message: `Connected to Anycubic Kobra X LAN MQTT (${this.ip}:9883)`,
      });
    });

    this.client.on('message', (topic: string, payload: Buffer) => {
      this.handleMessage(topic, payload);
    });

    this.client.on('error', (err: Error) => {
      this.emit('event', {
        level: 'warn',
        type: 'mqtt_error',
        message: `Kobra X MQTT error: ${err.message}`,
      });
    });

    this.client.on('close', () => {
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
    this.stopped = true;
    this.clearTimers();
    this.discardClient();
    this.state = {
      ...this.state,
      connectionState: 'disconnected',
      workState: 'offline',
      statusText: 'Offline',
      updatedAt: Date.now(),
    };
    this.emitState();
  }

  async startPrint(
    filename: string,
    opts?: {
      md5?: string;
      filesize?: number;
      autoLevel?: boolean;
      slotIndex?: number;
      amsMapping?: number[];
      timelapse?: boolean;
      flowCali?: boolean;
      vibrationCali?: boolean;
    },
  ): Promise<void> {
    const maxIdx = Math.max(0, (this.state.filamentSlots?.length ?? 1) - 1);
    const slotIdx = Math.max(0, Math.min(maxIdx, opts?.slotIndex ?? 0));
    const hasMultiBox =
      (this.state.filamentRack?.detectedBoxes ?? 0) > 0 || (this.state.filamentSlots?.length ?? 0) > 1;
    const mappingIndices =
      Array.isArray(opts?.amsMapping) && opts.amsMapping.length > 0
        ? opts.amsMapping.map((idx) => Math.max(0, Math.min(maxIdx, idx)))
        : [slotIdx];

    const amsBoxMapping = mappingIndices.map((mappedAmsIdx, paintIdx) => {
      const slotInfo = this.state.filamentSlots?.[mappedAmsIdx];
      const hex = (slotInfo?.colorHex ?? '#eff0f1').replace('#', '');
      const rgba = [
        parseInt(hex.slice(0, 2), 16) || 239,
        parseInt(hex.slice(2, 4), 16) || 240,
        parseInt(hex.slice(4, 6), 16) || 241,
        255,
      ];
      const material =
        slotInfo?.material && slotInfo.material !== 'Empty' && slotInfo.material !== 'External'
          ? slotInfo.material
          : 'PLA';
      return {
        paint_index: paintIdx,
        ams_index: mappedAmsIdx,
        paint_color: rgba,
        ams_color: rgba,
        material_type: material,
      };
    });

    // Exact byte-for-byte `print/start` structure verified from Kobra X (20030) dump
    this.publishControl('print', 'start', {
      taskid: '-1',
      url: 'https://anycubic.com/store/aaa.gcode',
      filename,
      md5: opts?.md5 ?? '',
      filepath: null,
      filetype: 1,
      project_type: 1,
      filesize: opts?.filesize ?? 0,
      ams_settings: {
        use_ams: hasMultiBox,
        padding1: 0,
        padding2: 0,
        padding3: 0,
        ams_box_mapping: amsBoxMapping,
      },
      task_settings: {
        auto_leveling: opts?.autoLevel === false ? 0 : 1,
        vibration_compensation: opts?.vibrationCali ? 1 : 0,
        flow_calibration: opts?.flowCali ? 1 : 0,
        dry_mode: 0,
        ai_settings: { status: 0, count: 32762, type: 32, mode: 0 },
        timelapse: { status: opts?.timelapse ? 1 : 0, count: 32762, type: 32, mode: 0 },
        drying_settings: { status: 0, target_temp: 0, duration: 0, remain_time: 0 },
        model_objects_skip_parts: [],
      },
    });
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
  }): Promise<{ uploaded: boolean; started: boolean; filename: string }> {
    const safeName = opts.filename.replace(/[^a-zA-Z0-9._\-() ]/g, '_');
    const uploadUrl =
      this.fileUploadUrl ||
      (this.creds.lanToken
        ? `http://${this.ip}:18910/gcode_upload?s=${encodeURIComponent(this.creds.lanToken)}`
        : null);
    if (!uploadUrl) {
      throw new Error('Kobra X fileUploadurl not yet received from printer info/report');
    }

    const md5 = createHash('md5').update(opts.content).digest('hex');

    // Exact byte-for-byte multipart structure verified from Anycubic Slicer Next capture:
    // Header `X-File-Length` + fields `filename` and `gcode` (with explicit Content-Length).
    const boundary = `------------------------${randomBytes(8).toString('hex')}`;
    const headBuf = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="filename"\r\n\r\n` +
        `${safeName}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="gcode"; filename="${safeName}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
      'utf8',
    );
    const tailBuf = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const bodyBuf = Buffer.concat([headBuf, opts.content, tailBuf]);

    const uploadResult = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const target = new URL(uploadUrl);
      const req = http.request(
        {
          hostname: target.hostname,
          port: target.port ? Number(target.port) : 18910,
          path: `${target.pathname}${target.search}`,
          method: 'POST',
          headers: {
            Accept: '*/*',
            'X-File-Length': String(opts.content.byteLength),
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': bodyBuf.byteLength,
            Connection: 'close',
          },
          timeout: 60_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
          res.on('error', (err) => reject(err));
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error('Kobra X G-code upload timed out after 60s'));
      });
      req.on('error', (err) => reject(err));
      req.end(bodyBuf);
    });

    this.emit('event', {
      level: 'info',
      type: 'kobra_upload_resp',
      message: `Kobra X upload HTTP ${uploadResult.status} (${opts.content.byteLength}B): ${uploadResult.body.slice(0, 180) || '(empty)'}`,
    });

    if (uploadResult.status < 200 || uploadResult.status >= 300) {
      throw new Error(`Kobra X upload failed (${uploadResult.status}): ${uploadResult.body.slice(0, 120)}`);
    }

    let remoteFilename = safeName;
    try {
      const parsedResp = JSON.parse(uploadResult.body) as Record<string, unknown>;
      const code = typeof parsedResp.code === 'number' ? parsedResp.code : null;
      if (code !== null && code !== 0 && code !== 200) {
        throw new Error(
          `Kobra X rejected upload (code=${code}): ${String(parsedResp.msg ?? uploadResult.body).slice(0, 120)}`,
        );
      }
      const dataObj = parsedResp.data as Record<string, unknown> | undefined;
      const returnedName =
        (typeof dataObj?.gcode === 'string' && dataObj.gcode) ||
        (typeof dataObj?.filename === 'string' && dataObj.filename) ||
        '';
      if (returnedName) {
        remoteFilename = returnedName;
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Kobra X rejected upload')) {
        throw err;
      }
    }

    let started = false;
    if (opts.startNow !== false) {
      // Allow printer eMMC/flash to finish closing uploaded file before print/start
      await new Promise((r) => setTimeout(r, 500));
      await this.startPrint(remoteFilename, {
        md5,
        filesize: opts.content.byteLength,
        autoLevel: opts.autoLevel,
        slotIndex: opts.slotIndex,
        amsMapping: opts.amsMapping,
        timelapse: opts.timelapse,
        flowCali: opts.flowCali,
        vibrationCali: opts.vibrationCali,
      });
      started = true;
    }

    return { uploaded: true, started, filename: remoteFilename };
  }

  async pause(): Promise<void> {
    this.publishControl('print', 'pause', { taskid: this.activeTaskId });
  }

  async resume(): Promise<void> {
    this.publishControl('print', 'resume', { taskid: this.activeTaskId });
  }

  async stop(): Promise<void> {
    this.publishControl('print', 'stop', { taskid: this.activeTaskId });
  }

  async emergencyStop(): Promise<void> {
    this.publishControl('print', 'stop', { taskid: this.activeTaskId });
  }

  async setTemperature(target: { nozzle?: number; bed?: number }): Promise<void> {
    const hasNozzle = target.nozzle !== undefined;
    const hasBed = target.bed !== undefined;
    if (!hasNozzle && !hasBed) return;

    const nozzle = hasNozzle ? Math.round(target.nozzle!) : 0;
    const bed = hasBed ? Math.round(target.bed!) : 0;
    if (nozzle < 0 || nozzle > MAX_NOZZLE_TEMP) {
      throw new Error(`Nozzle temperature out of safe range (0-${MAX_NOZZLE_TEMP}°C)`);
    }
    if (bed < 0 || bed > MAX_BED_TEMP) {
      throw new Error(`Bed temperature out of safe range (0-${MAX_BED_TEMP}°C)`);
    }

    // Anycubic PROTOCOL.md `tempature`: type 0=nozzle only, 1=bed only, 2=both; unused=0
    const heaterType = hasNozzle && hasBed ? 2 : hasNozzle ? 0 : 1;
    this.publishControl('tempature', 'set', {
      type: heaterType,
      target_nozzle_temp: nozzle,
      target_hotbed_temp: bed,
    });

    if (this.state.workState === 'printing' || this.state.workState === 'paused') {
      const settings: Record<string, number> = {};
      if (hasNozzle) settings.target_nozzle_temp = nozzle;
      if (hasBed) settings.target_hotbed_temp = bed;
      this.publishControl('print', 'update', { settings });
    }
  }

  async home(axes = 'all'): Promise<void> {
    // Anycubic axis enum: 1=X, 2=Y, 3=Z, 4=XY; move_type: 0=minus, 1=plus, 2=home
    const norm = String(axes || 'all').toLowerCase();
    if (norm === 'xy') {
      this.pendingHomeZ = false;
      this.publishControl('axis', 'move', { axis: 4, move_type: 2, distance: 0 });
    } else if (norm === 'z') {
      this.pendingHomeZ = false;
      this.publishControl('axis', 'move', { axis: 3, move_type: 2, distance: 0 });
    } else {
      // Home XY first, then automatically trigger Home Z once `axis/report` completes
      this.pendingHomeZ = true;
      this.publishControl('axis', 'move', { axis: 4, move_type: 2, distance: 0 });
    }
  }

  async setLight(on: boolean): Promise<void> {
    const status = on ? 1 : 0;
    const brightness = on ? 100 : 0;
    // Verified from real Kobra X (20030) dump: web/printer/.../light action="control" type=3
    this.publishControl('light', 'control', { type: 3, status, brightness });
    this.state.lightOn = on;
    this.emitState();
  }

  async move(axis: 'x' | 'y' | 'z', deltaMm: number): Promise<void> {
    const axisCode = axis === 'x' ? 1 : axis === 'y' ? 2 : 3;
    const moveType = deltaMm >= 0 ? 1 : 0;
    const distance = Math.max(1, Math.min(50, Math.round(Math.abs(deltaMm))));
    this.publishControl('axis', 'move', {
      axis: axisCode,
      move_type: moveType,
      distance,
    });
  }

  async setFan(fan: 'model' | 'aux' | 'case', speedPercent: number): Promise<void> {
    const pct = Math.max(0, Math.min(100, Math.round(speedPercent)));
    const key = fan === 'model' ? 'fan_speed_pct' : fan === 'aux' ? 'aux_fan_speed_pct' : 'box_fan_level';
    // Anycubic PROTOCOL.md requires action: "setSpeed" with exactly one fan key
    this.publishControl('fan', 'setSpeed', { [key]: pct });
  }

  async setSpeedMode(mode: 50 | 100 | 130 | 160): Promise<void> {
    // Verified from Kobra X dump: print_speed_mode 1=Silent, 2=Balanced, 3=Sport
    const speedMode = mode <= 50 ? 1 : mode <= 100 ? 2 : 3;
    this.publishControl('print', 'update', {
      taskid: this.activeTaskId,
      settings: { print_speed_mode: speedMode },
    });
  }

  async runMaintenance(task: 'self_check' | 'auto_level' | 'vibration' | 'pid'): Promise<void> {
    if (task === 'auto_level') {
      this.publishControl('calibration', 'start', { auto_leveling: 1, vibration_compensation: 0, pid: 0 });
    } else if (task === 'vibration') {
      this.publishControl('calibration', 'start', { auto_leveling: 0, vibration_compensation: 1, pid: 0 });
    } else if (task === 'pid') {
      this.publishControl('calibration', 'start', { auto_leveling: 0, vibration_compensation: 0, pid: 1 });
    } else {
      this.publishControl('calibration', 'start', { auto_leveling: 1, vibration_compensation: 1, pid: 0 });
    }
    this.emit('event', {
      level: 'info',
      type: 'maintenance',
      message: `Dispatched Kobra X calibration routine: ${task}`,
    });
  }

  async filamentOp(op: 'load' | 'unload', slot?: number): Promise<void> {
    const activeSlot = slot ?? this.state.filamentSlots?.find((s) => s.status === 'active')?.slot ?? 1;
    const route = this.slotRouting.get(activeSlot) ?? {
      boxId: this.colorBoxId,
      localIndex: Math.max(0, (activeSlot - 1) % 4),
    };
    // Verified from Kobra X dump: id=-1 (integrated 4-in-1 head) or 0..N (external ACE Pro), type 1=load, 2=unload
    this.publishControl('multiColorBox', 'feedFilament', {
      multi_color_box: [
        {
          id: route.boxId,
          feed_status: {
            slot_index: route.localIndex,
            type: op === 'load' ? 1 : 2,
          },
        },
      ],
    });
  }

  async setFilamentSlot(slot: number, material: string, colorHex: string): Promise<void> {
    const maxSlots = Math.max(4, this.state.filamentSlots?.length ?? 4);
    const slotNumber = Math.max(1, Math.min(maxSlots, Math.round(slot)));
    const route = this.slotRouting.get(slotNumber) ?? {
      boxId: this.colorBoxId,
      localIndex: (slotNumber - 1) % 4,
    };
    const cleanHex = colorHex.replace('#', '');
    const r = parseInt(cleanHex.slice(0, 2), 16) || 0;
    const g = parseInt(cleanHex.slice(2, 4), 16) || 0;
    const b = parseInt(cleanHex.slice(4, 6), 16) || 0;
    const mat = material.trim().toUpperCase() || 'PLA';
    const fullHex = `#${cleanHex.padStart(6, '0')}`;

    // Exact byte-for-byte payload verified from Kobra X (20030) Anycubic Slicer Next dump
    this.publishControl('multiColorBox', 'setInfo', {
      multi_color_box: [
        {
          id: route.boxId,
          slots: [
            {
              index: route.localIndex,
              type: mat,
              brand_name: 'anycubic',
              edit_status: 1,
              status: 5,
              sku: '',
              consumables_percent: 100,
              color_group: [[r, g, b, 255]],
              icon_type: 0,
              color: [r, g, b],
            },
          ],
        },
      ],
    });

    // Optimistically update the matching box & flattened slot list immediately
    const existingBox = this.rackBoxes.get(route.boxId);
    if (existingBox) {
      while (existingBox.slots.length <= route.localIndex) {
        existingBox.slots.push({
          localIndex: existingBox.slots.length,
          material: 'Empty',
          colorHex: '#3f4451',
          status: 'empty',
        });
      }
      const prevSt = existingBox.slots[route.localIndex]?.status;
      existingBox.slots[route.localIndex] = {
        localIndex: route.localIndex,
        material: mat,
        colorHex: fullHex,
        status: prevSt === 'active' ? 'active' : 'loaded',
      };
      const rebuilt = this.rebuildRackSnapshot();
      this.state.filamentSlots = rebuilt.filamentSlots;
      this.state.filamentRack = rebuilt.filamentRack;
    } else {
      const base =
        this.state.filamentSlots && this.state.filamentSlots.length >= slotNumber
          ? [...this.state.filamentSlots]
          : [1, 2, 3, 4].map((n) => ({
              slot: n,
              label: `A${n}`,
              boxId: route.boxId,
              material: 'Empty',
              colorHex: '#3f4451',
              status: 'empty' as const,
            }));
      base[slotNumber - 1] = {
        slot: slotNumber,
        label: base[slotNumber - 1]?.label ?? `A${slotNumber}`,
        boxId: route.boxId,
        material: mat,
        colorHex: fullHex,
        status: base[slotNumber - 1]?.status === 'active' ? 'active' : 'loaded',
      };
      this.state.filamentSlots = base;
    }
    this.emitState();
  }

  private publishControl(type: string, action: string, data: Record<string, unknown>): void {
    if (!this.client || this.state.connectionState !== 'connected') {
      throw new Error(`Anycubic Kobra X (${this.printerId}) is not connected`);
    }
    // Verified from Anycubic Slicer Next dump: commands go to `web/printer/<modelId>/<deviceId>/<type>`
    const topic =
      this.modelId && this.deviceId
        ? `anycubic/anycubicCloud/v1/web/printer/${this.modelId}/${this.deviceId}/${type}`
        : `anycubic/lan/${type}`;
    const payload = {
      type,
      action,
      timestamp: Date.now(),
      msgid: randomBytes(8).toString('hex'),
      data,
    };
    this.client.publish(topic, JSON.stringify(payload), { qos: 1 });
  }

  private rebuildRackSnapshot(): {
    filamentSlots: NonNullable<UnifiedPrinterState['filamentSlots']>;
    filamentRack: NonNullable<UnifiedPrinterState['filamentRack']>;
  } {
    return rebuildKobraXRackSnapshot(this.rackBoxes as Map<number, KobraXRackBox>, this.slotRouting);
  }

  private handleMessage(topic: string, payload: Buffer): void {
    const rawStr = payload.toString('utf8');
    if (this.seenTopics.size < 6 && !this.seenTopics.has(topic)) {
      this.seenTopics.add(topic);
      this.emit('event', {
        level: 'info',
        type: 'mqtt_topic',
        message: `MQTT [${topic}]: ${rawStr.slice(0, 140)}`,
      });
    }

    // Auto-discover dynamic Kobra X `/live/<short_token>` path from any MQTT payload
    const livePathMatch = /\/live\/[A-Za-z0-9_-]{4,32}/.exec(rawStr);
    if (livePathMatch && !this.cameraOverride) {
      const nextUrl = `http://${this.ip}:18088${livePathMatch[0]}`;
      if (this.state.camera.streamUrl !== nextUrl) {
        this.state.camera = { available: true, streamUrl: nextUrl, protocol: 'flv' };
        this.emit('event', {
          level: 'info',
          type: 'camera_url',
          message: `Kobra X dynamic FLV stream detected: ${nextUrl}`,
        });
        this.emitState();
      }
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(rawStr) as Record<string, unknown>;
    } catch {
      return;
    }

    this.processTelemetryMessage(topic, msg, rawStr);
  }

  /** Testable telemetry processor supporting 0, 1 (4 slots), or multiple chained ACE Pro boxes (8+ slots). */
  processTelemetryMessage(topic: string, msg: Record<string, unknown>, _rawStr = ''): void {
    const data = (msg.data as Record<string, unknown> | undefined) ?? msg;

    // Capture dynamic camera & G-code upload URLs from `info/report`
    const urlsObj = data.urls as Record<string, unknown> | undefined;
    if (
      urlsObj &&
      typeof urlsObj.fileUploadurl === 'string' &&
      urlsObj.fileUploadurl.startsWith(`http://${this.ip}:`)
    ) {
      this.fileUploadUrl = urlsObj.fileUploadurl;
    }

    // Capture dynamic camera URL returned by Kobra X in response to `video/startCapture`
    if (topic.includes('video') || msg.type === 'video') {
      const urls = (data.urls as Record<string, unknown> | undefined) ?? data;
      const flvUrl =
        typeof urls.flvUrl === 'string'
          ? urls.flvUrl
          : typeof urls.httpUrl === 'string'
            ? urls.httpUrl
            : typeof urls.url === 'string' && urls.url.startsWith('http')
              ? urls.url
              : null;
      const rtspUrl = typeof urls.rtspUrl === 'string' ? urls.rtspUrl : null;
      if (flvUrl && !this.cameraOverride) {
        this.state.camera = { available: true, streamUrl: flvUrl, protocol: 'flv' };
        this.emit('event', {
          level: 'info',
          type: 'camera_url',
          message: `Kobra X FLV camera stream announced: ${flvUrl}`,
        });
      } else if (rtspUrl) {
        this.emit('event', {
          level: 'info',
          type: 'camera_rtsp',
          message: `Kobra X announced RTSP camera URL (requires MediaMTX bridge): ${rtspUrl}`,
        });
      }
    }
    // Capture real model PNG thumbnail from `file/report` (`fileDetails`)
    if (topic.endsWith('/file/report') || msg.type === 'file') {
      const details = data.file_details as Record<string, unknown> | undefined;
      if (details && typeof details.png_image === 'string' && details.png_image.length > 50) {
        this.activeThumbnail = details.png_image.startsWith('data:')
          ? details.png_image
          : `data:image/png;base64,${details.png_image}`;
      }
    }

    if (typeof data.taskid === 'string' && data.taskid.length > 0) {
      this.activeTaskId = data.taskid;
    }

    // Parse live light state from `light/report` (`data.lights[0].status` or `data.status`)
    let lightOn = this.state.lightOn;
    if (topic.endsWith('/light/report') || msg.type === 'light') {
      if (Array.isArray(data.lights) && data.lights.length > 0) {
        const first = data.lights[0] as Record<string, unknown>;
        if (typeof first.status === 'number') lightOn = first.status > 0;
      } else if (typeof data.status === 'number') {
        lightOn = data.status > 0;
      }
    }

    // `info/report` puts envelope `msg.state = "done"` and actual printer state in `data.state`
    const envelopeState = typeof msg.state === 'string' ? msg.state.toLowerCase() : '';
    const dataState = typeof data.state === 'string' ? data.state.toLowerCase() : '';
    const rawState =
      dataState || (envelopeState !== 'done' && envelopeState !== 'success' ? envelopeState : '');

    let workState: PrinterWorkState = this.state.workState;
    let statusText = this.state.statusText;
    if (rawState) {
      if (rawState === 'printing' || rawState === 'resuming') {
        workState = 'printing';
        statusText = 'Printing';
      } else if (rawState === 'pausing' || rawState === 'paused') {
        workState = 'paused';
        statusText = 'Paused';
      } else if (
        rawState === 'checking' ||
        rawState === 'auto_leveling' ||
        rawState === 'preheating' ||
        rawState === 'stopping' ||
        rawState === 'busy'
      ) {
        workState = 'busy';
        statusText = rawState.replace(/_/g, ' ');
      } else if (
        rawState === 'free' ||
        rawState === 'idle' ||
        rawState === 'finished' ||
        rawState === 'stoped' ||
        rawState === 'stopped'
      ) {
        workState = 'idle';
        statusText = 'Idle';
      } else if (rawState.includes('err') || rawState.includes('fail')) {
        workState = 'error';
        statusText = 'Error';
      }
    }

    const num = (v: unknown, fallback: number): number =>
      typeof v === 'number' && Number.isFinite(v) ? v : fallback;

    // `info/report` nests temps inside `data.temp`, while `tempature/report` puts them on `data`
    const tempObj = (data.temp as Record<string, unknown> | undefined) ?? data;
    const nozzleActual = num(
      tempObj.curr_nozzle_temp ?? data.curr_nozzle_temp ?? data.nozzle_temp,
      this.state.temperatures.nozzle.actual,
    );
    const nozzleTarget = num(
      tempObj.target_nozzle_temp ?? data.target_nozzle_temp,
      this.state.temperatures.nozzle.target,
    );
    const bedActual = num(
      tempObj.curr_hotbed_temp ?? data.curr_hotbed_temp ?? data.hotbed_temp,
      this.state.temperatures.bed.actual,
    );
    const bedTarget = num(
      tempObj.target_hotbed_temp ?? data.target_hotbed_temp,
      this.state.temperatures.bed.target,
    );

    const fans = {
      model: typeof data.fan_speed_pct === 'number' ? data.fan_speed_pct : this.state.fans.model,
      aux: typeof data.aux_fan_speed_pct === 'number' ? data.aux_fan_speed_pct : this.state.fans.aux,
      case: typeof data.box_fan_level === 'number' ? Math.round(data.box_fan_level) : this.state.fans.case,
    };

    if (topic.endsWith('/axis/report') && this.pendingHomeZ && msg.code === 200) {
      this.pendingHomeZ = false;
      try {
        this.publishControl('axis', 'move', { axis: 3, move_type: 2, distance: 0 });
      } catch {
        /* ignore if disconnected */
      }
    }

    if (
      topic.endsWith('/report') &&
      (msg.state === 'failed' || (typeof msg.code === 'number' && msg.code !== 200))
    ) {
      const code = typeof msg.code === 'number' ? msg.code : 0;
      const known = ANYCUBIC_RESULT_CODES[code];
      this.emit('event', {
        level: known?.level ?? 'warn',
        type: 'printer_reply',
        message: known
          ? `${known.label} (code ${code})`
          : `Kobra X reply [${topic.split('/').slice(-2).join('/')}]: code=${code} state=${String(msg.state)} msg=${String(msg.msg ?? '')}`,
      });
    }

    // Parse ACE / Kobra X `multi_color_box` dynamically across 0, 1 (4 slots), or 2+ boxes (8+ slots)
    let filamentSlots = this.state.filamentSlots;
    let filamentRack = this.state.filamentRack;
    const boxes = data.multi_color_box;
    if (Array.isArray(boxes)) {
      if (boxes.length === 0) {
        this.rackBoxes.clear();
        const snap = this.rebuildRackSnapshot();
        filamentSlots = snap.filamentSlots;
        filamentRack = snap.filamentRack;
      } else {
        for (let bIdx = 0; bIdx < boxes.length; bIdx++) {
          const box = boxes[bIdx] as Record<string, unknown> | null;
          if (!box || typeof box !== 'object') continue;
          const boxId = typeof box.id === 'number' ? box.id : bIdx;
          if (bIdx === 0) this.colorBoxId = boxId;

          const existing = this.rackBoxes.get(boxId);
          const rawSlots = Array.isArray(box.slots) ? box.slots : [];
          const expectedCount = Math.max(
            4,
            existing?.slots.length ?? 0,
            rawSlots.reduce((mx, item, idx) => {
              const s = (item ?? {}) as Record<string, unknown>;
              const si = typeof s.index === 'number' ? s.index : idx;
              return si >= 0 && si < 16 ? Math.max(mx, si + 1) : mx;
            }, 0),
          );

          const slots = existing
            ? [...existing.slots]
            : Array.from({ length: expectedCount }, (_, localIndex) => ({
                localIndex,
                material: 'Empty',
                colorHex: '#3f4451',
                status: 'empty' as const,
              }));
          while (slots.length < expectedCount) {
            slots.push({
              localIndex: slots.length,
              material: 'Empty',
              colorHex: '#3f4451',
              status: 'empty',
            });
          }

          const loadedSlot =
            typeof box.loaded_slot === 'number' ? box.loaded_slot : (existing?.loadedSlot ?? -1);

          for (let idx = 0; idx < rawSlots.length; idx++) {
            const s = (rawSlots[idx] ?? {}) as Record<string, unknown>;
            const slotIndex = typeof s.index === 'number' ? s.index : idx;
            if (slotIndex < 0 || slotIndex >= slots.length) continue;
            const rgb = Array.isArray(s.color) && s.color.length >= 3 ? s.color : [63, 68, 81];
            const toHex = (n: unknown) =>
              Math.max(0, Math.min(255, Number(n) || 0))
                .toString(16)
                .padStart(2, '0');
            const colorHex = `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`;
            const material = typeof s.type === 'string' && s.type.trim() ? s.type.trim() : 'Empty';
            const rawStatus = Number(s.status ?? 0);
            const status: 'empty' | 'loaded' | 'active' =
              loadedSlot === slotIndex
                ? 'active'
                : rawStatus === 5 || rawStatus === 1 || rawStatus === 2
                  ? 'loaded'
                  : 'empty';
            slots[slotIndex] = {
              localIndex: slotIndex,
              material: status === 'empty' ? 'Empty' : material,
              colorHex,
              status,
            };
          }

          this.rackBoxes.set(boxId, {
            boxId,
            order: existing?.order ?? (boxes.length > 1 ? bIdx : this.rackBoxes.size),
            loadedSlot,
            slots,
          });
        }
        const snap = this.rebuildRackSnapshot();
        filamentSlots = snap.filamentSlots;
        filamentRack = snap.filamentRack;
      }
    }

    const activeFilename =
      typeof data.filename === 'string' && data.filename.length > 0
        ? data.filename
        : (this.state.print?.filename ?? '');

    // Automatically request `file/fileDetails` once per active print filename to fetch its real PNG thumbnail
    if (
      activeFilename &&
      activeFilename !== this.lastDetailsFilename &&
      (workState === 'printing' || workState === 'paused' || workState === 'busy')
    ) {
      this.lastDetailsFilename = activeFilename;
      this.activeThumbnail = null;
      try {
        this.publishControl('file', 'fileDetails', { root: 'local', filename: activeFilename });
      } catch {
        /* ignore if disconnected */
      }
    } else if (workState === 'idle') {
      this.lastDetailsFilename = '';
      this.activeThumbnail = null;
    }

    this.state = {
      ...this.state,
      workState,
      statusText,
      fans,
      lightOn,
      filamentSlots,
      filamentRack,
      temperatures: {
        nozzle: {
          actual: nozzleActual,
          target: nozzleTarget,
        },
        bed: {
          actual: bedActual,
          target: bedTarget,
        },
        chamber: this.state.temperatures.chamber,
      },
      print:
        workState === 'printing' || workState === 'paused' || workState === 'busy'
          ? {
              filename: activeFilename,
              progress: num(data.progress, this.state.print?.progress ?? 0),
              currentLayer:
                typeof data.curr_layer === 'number'
                  ? data.curr_layer
                  : (this.state.print?.currentLayer ?? null),
              totalLayers:
                typeof data.total_layers === 'number'
                  ? data.total_layers
                  : (this.state.print?.totalLayers ?? null),
              elapsedSec:
                typeof data.print_time === 'number'
                  ? data.print_time * 60
                  : (this.state.print?.elapsedSec ?? null),
              remainingSec:
                typeof data.remain_time === 'number'
                  ? data.remain_time * 60
                  : (this.state.print?.remainingSec ?? null),
              thumbnailDataUrl: this.activeThumbnail,
            }
          : workState === 'idle'
            ? null
            : this.state.print,
      updatedAt: Date.now(),
    };
    this.emitState();
  }

  private setConnectionState(connectionState: UnifiedPrinterState['connectionState']): void {
    this.state = {
      ...this.state,
      connectionState,
      workState: connectionState === 'connected' ? 'idle' : 'offline',
      statusText: connectionState === 'connected' ? 'Idle' : 'Offline',
      updatedAt: Date.now(),
    };
    this.emitState();
  }

  private emitState(): void {
    this.emit('state', this.state);
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    this.retryTimer = setTimeout(() => void this.connect(), 15_000);
  }

  private clearTimers(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private discardClient(): void {
    const client = this.client;
    if (!client) return;
    this.client = null;
    client.removeAllListeners();
    client.on('error', () => {});
    client.end(true);
  }
}
