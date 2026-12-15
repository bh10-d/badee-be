import type { EventEmitter } from 'events';
import type { HardwareSpecsOverride } from './printer-specs';

export type PrinterBrand = 'elegoo' | 'anycubic' | 'bambu' | 'flashforge';

export type PrinterConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'awaiting_sn'
  | 'registering'
  | 'rejected'
  | 'connected';

export type PrinterWorkState = 'offline' | 'idle' | 'printing' | 'paused' | 'busy' | 'error' | 'estop';

export interface UnifiedPrinterState {
  printerId: string;
  brand: PrinterBrand;
  model: string;
  ip: string;
  serialNumber: string | null;
  connectionState: PrinterConnectionState;
  workState: PrinterWorkState;
  statusText: string;
  temperatures: {
    nozzle: { actual: number; target: number };
    bed: { actual: number; target: number };
    chamber: { actual: number | null; target?: number | null };
  };
  print: {
    filename: string;
    progress: number;
    currentLayer: number | null;
    totalLayers: number | null;
    elapsedSec: number | null;
    remainingSec: number | null;
    /** Optional base64 PNG data URL of the currently printing model (e.g. from Kobra X `fileDetails`). */
    thumbnailDataUrl?: string | null;
  } | null;
  fans: {
    model: number | null;
    aux: number | null;
    case: number | null;
  };
  lightOn: boolean | null;
  camera: {
    available: boolean;
    streamUrl: string | null;
    protocol: 'mjpeg' | 'flv' | 'webrtc' | 'none';
  };
  filamentSlots?: Array<{
    slot: number;
    label?: string;
    boxId?: number;
    material: string;
    colorHex: string;
    status: 'empty' | 'loaded' | 'active';
  }>;
  filamentRack?: {
    detectedBoxes: number;
    totalSlots: number;
    supportsSlotEdit: boolean;
    source: 'telemetry' | 'single' | 'unknown';
    note?: string;
    humidityPct?: number | null;
    tempC?: number | null;
  };
  hmsAlerts?: Array<{
    code: string;
    severity: 'info' | 'warn' | 'error';
    message: string;
    wikiUrl?: string;
  }>;
  skippedObjectIds?: number[];
  updatedAt: number;
}

export interface PrinterCapabilities {
  pause: boolean;
  resume: boolean;
  stop: boolean;
  emergencyStop: boolean;
  setTemperature: boolean;
  home: boolean;
  axisJog?: boolean;
  light: boolean;
  camera: boolean;
  multiMaterial: boolean;
  filamentLoadUnload: boolean;
  calibration: boolean;
  speedMode: boolean;
  chamberSensor: boolean;
  auxFan: boolean;
  caseFan: boolean;
}

export interface DriverEvent {
  level: 'info' | 'warn' | 'error';
  type: string;
  message: string;
  payload?: Record<string, unknown>;
}

export interface DriverInitConfig {
  printerId: string;
  brand: PrinterBrand;
  model: string;
  ip: string;
  serialNumber?: string | null;
  cameraUrl?: string | null;
  credentials: Record<string, unknown>;
}

export interface IPrinterDriver extends EventEmitter {
  readonly printerId: string;
  readonly brand: PrinterBrand;
  readonly model: string;

  connect(): Promise<void> | void;
  disconnect(): Promise<void> | void;
  getState(): UnifiedPrinterState;
  getCapabilities(): PrinterCapabilities;
  /** Optional hardware dimensions/limits reported directly by printer firmware. */
  getFirmwareSpecs?(): HardwareSpecsOverride | null;

  startPrint(filename: string): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  emergencyStop(): Promise<void>;
  setTemperature(target: { nozzle?: number; bed?: number; chamber?: number }): Promise<void>;
  home(axes?: string): Promise<void>;
  setLight(on: boolean): Promise<void>;
  move?(axis: 'x' | 'y' | 'z', deltaMm: number): Promise<void>;
  setFan?(fan: 'model' | 'aux' | 'case', speedPercent: number): Promise<void>;
  setSpeedMode?(mode: 50 | 100 | 130 | 160): Promise<void>;
  runMaintenance?(task: 'self_check' | 'auto_level' | 'vibration' | 'pid'): Promise<void>;
  filamentOp?(op: 'load' | 'unload', slot?: number): Promise<void>;
  setFilamentSlot?(slot: number, material: string, colorHex: string): Promise<void>;
  skipObjects?(objectIds: number[]): Promise<void>;
  sendRawGcode?(gcode: string): Promise<void>;
  listFiles?(): Promise<
    Array<{
      name: string;
      path: string;
      sizeBytes: number;
      kind: 'model' | 'timelapse' | 'other';
      modifiedAt?: string;
    }>
  >;
  deleteFile?(remotePath: string): Promise<void>;
  downloadFile?(remotePath: string): Promise<Buffer>;
  uploadAndPrint?(opts: {
    filename: string;
    content: Buffer;
    startNow?: boolean;
    autoLevel?: boolean;
    slotIndex?: number;
    amsMapping?: number[];
    timelapse?: boolean;
    flowCali?: boolean;
    vibrationCali?: boolean;
  }): Promise<{ uploaded: boolean; started: boolean; filename: string }>;
}

export interface IBrandAdapter {
  readonly brand: PrinterBrand;
  readonly supportedModels: readonly string[];
  createDriver(config: DriverInitConfig): IPrinterDriver;
}
