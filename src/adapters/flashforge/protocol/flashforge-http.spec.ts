import { describe, expect, it } from 'vitest';
import type { UnifiedPrinterState } from '../../core/printer-driver.interface';
import { getFlashForgeModelDef } from '../flashforge-catalog';
import {
  buildFlashForgeControlBody,
  buildFlashForgeUploadHeaders,
  extractFlashForgeDetailPayload,
  mapFlashForgeStatus,
  parseFlashForgeDetailToPatch,
  parseFlashForgeGcodeList,
  resolveFlashForgeCameraUrl,
} from './flashforge-http.util';

function makeInitialState(): UnifiedPrinterState {
  return {
    printerId: 'ff-1',
    brand: 'flashforge',
    model: 'creator-5-pro',
    ip: '192.168.1.120',
    serialNumber: null,
    connectionState: 'connecting',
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
      streamUrl: 'http://192.168.1.120:8080/?action=stream',
      protocol: 'mjpeg',
    },
    filamentSlots: [
      { slot: 1, label: 'T1', boxId: 1, material: 'PLA', colorHex: '#1677ff', status: 'active' },
      { slot: 2, label: 'T2', boxId: 1, material: 'Empty', colorHex: '#475569', status: 'empty' },
      { slot: 3, label: 'T3', boxId: 1, material: 'Empty', colorHex: '#475569', status: 'empty' },
      { slot: 4, label: 'T4', boxId: 1, material: 'Empty', colorHex: '#475569', status: 'empty' },
    ],
    updatedAt: 0,
  };
}

describe('flashforge-http.util', () => {
  it('unwraps detail envelope and flags CheckCode rejection', () => {
    const ok = extractFlashForgeDetailPayload({ code: 0, msg: 'ok', detail: { status: 'ready' } });
    expect(ok.ok).toBe(true);
    expect(ok.detail?.status).toBe('ready');

    const bad = extractFlashForgeDetailPayload({ code: -1, msg: 'CheckCode error' });
    expect(bad.ok).toBe(false);
    expect(bad.authRejected).toBe(true);
    expect(bad.snMismatch).toBe(false);
    expect(bad.lanModeDisabled).toBe(false);

    const lanDisabled = extractFlashForgeDetailPayload({ code: -2, message: 'Lan mode error' });
    expect(lanDisabled).toEqual({
      ok: false,
      authRejected: true,
      snMismatch: false,
      lanModeDisabled: true,
      errorCode: -2,
      errorMessage: 'Lan mode error',
    });

    const snMismatch = extractFlashForgeDetailPayload({ code: -1, msg: 'SN is different' });
    expect(snMismatch).toEqual({
      ok: false,
      authRejected: true,
      snMismatch: true,
      lanModeDisabled: false,
      errorCode: -1,
      errorMessage: 'SN is different',
    });
  });

  it('maps FlashForge status strings cleanly', () => {
    expect(mapFlashForgeStatus('building')).toEqual({ workState: 'printing', statusText: 'Printing' });
    expect(mapFlashForgeStatus('ready')).toEqual({ workState: 'idle', statusText: 'Ready' });
    expect(mapFlashForgeStatus('paused')).toEqual({ workState: 'paused', statusText: 'Paused' });
    expect(mapFlashForgeStatus('error')).toEqual({ workState: 'error', statusText: 'Error' });
  });

  it('parses Creator 5 Pro /detail telemetry with 4 toolheads, chamber temp, and fractional progress', () => {
    const def = getFlashForgeModelDef('creator-5-pro');
    const { nextState, discoveredSn } = parseFlashForgeDetailToPatch(
      {
        serialNumber: 'C5P99887766',
        status: 'building',
        rightTemp: 215.4,
        rightTargetTemp: 220,
        platTemp: 59.8,
        platTargetTemp: 60,
        chamberTemp: 42.1,
        chamberTargetTemp: 45,
        printFileName: 'quad_color_bracket.gcode',
        printProgress: 0.48,
        printLayer: 34,
        targetPrintLayer: 120,
        printDuration: 920,
        estimatedLeftTime: 1100,
        coolingFanSpeed: 85,
        chamberFanSpeed: 40,
        exhaustFanSpeed: 50,
        lightStatus: 'open',
        cameraStreamUrl: '/?action=stream',
        currentTool: 1,
        toolheads: [
          { material: 'PLA', color: '#111111', temp: 200, targetTemp: 0 },
          { material: 'PETG', color: 'FF5500', temp: 215.4, targetTemp: 220, active: true },
          { material: 'ABS', color: '#00AAFF', temp: 25, targetTemp: 0 },
          { loaded: false },
        ],
      },
      '192.168.1.120',
      def,
      makeInitialState(),
    );

    expect(discoveredSn).toBe('C5P99887766');
    expect(nextState.connectionState).toBe('connected');
    expect(nextState.workState).toBe('printing');
    expect(nextState.temperatures.nozzle).toEqual({ actual: 215.4, target: 220 });
    expect(nextState.temperatures.bed).toEqual({ actual: 59.8, target: 60 });
    expect(nextState.temperatures.chamber).toEqual({ actual: 42.1, target: 45 });
    expect(nextState.print).toEqual({
      filename: 'quad_color_bracket.gcode',
      progress: 48,
      currentLayer: 34,
      totalLayers: 120,
      elapsedSec: 920,
      remainingSec: 1100,
    });
    expect(nextState.fans).toEqual({ model: 85, aux: 40, case: 50 });
    expect(nextState.lightOn).toBe(true);
    expect(nextState.camera.streamUrl).toBe('http://192.168.1.120:8080/?action=stream');
    expect(nextState.filamentSlots).toHaveLength(4);
    expect(nextState.filamentSlots?.[1]).toMatchObject({
      slot: 2,
      label: 'T2',
      material: 'PETG',
      colorHex: '#FF5500',
      status: 'active',
    });
    expect(nextState.filamentSlots?.[3].status).toBe('empty');
  });

  it('parses Creator 5 Pro /detail with nozzleTemps[], matlStationInfo, and -108 chamber sentinel', () => {
    const proDef = getFlashForgeModelDef('creator-5-pro');
    const { nextState } = parseFlashForgeDetailToPatch(
      {
        pid: 41,
        model: 'Creator 5 Pro',
        status: 'building',
        rightTemp: 0,
        leftTemp: 0,
        nozzleTemps: [27.5, 224.8, 26.1, 25.4],
        nozzleTargetTemps: [0, 225, 0, 0],
        platTemp: 60.2,
        platTargetTemp: 60,
        chamberTemp: 48.2,
        chamberTargetTemp: 50,
        printFileName: 'c5p_job.3mf',
        printProgress: 0.35,
        printLayer: 12,
        targetPrintLayer: 100,
        printDuration: 420,
        estimatedTime: 780,
        coolingFanSpeed: 80,
        chamberFanSpeed: 30,
        internalFanStatus: 'close',
        externalFanStatus: 'close',
        lightStatus: 'open',
        matlStationInfo: {
          slotCnt: 4,
          currentSlot: 2,
          currentLoadSlot: 0,
          slotInfos: [
            { slotId: 1, hasFilament: true, materialName: 'PLA', materialColor: '#FFFFFF' },
            { slotId: 2, hasFilament: true, materialName: 'PETG', materialColor: '#4CAAF8' },
            { slotId: 3, hasFilament: false, materialName: '', materialColor: '#000000' },
            { slotId: 4, hasFilament: true, materialName: 'ASA', materialColor: '#FF5500' },
          ],
        },
      },
      '192.168.10.58',
      proDef,
      makeInitialState(),
    );

    expect(nextState.temperatures.nozzle).toEqual({ actual: 224.8, target: 225 });
    expect(nextState.temperatures.bed).toEqual({ actual: 60.2, target: 60 });
    expect(nextState.temperatures.chamber).toEqual({ actual: 48.2, target: 50 });
    expect(nextState.fans).toEqual({ model: 80, aux: 30, case: null });
    expect(nextState.filamentRack?.source).toBe('telemetry');
    expect(nextState.filamentSlots?.[1]).toMatchObject({
      slot: 2,
      material: 'PETG',
      colorHex: '#4CAAF8',
      status: 'active',
    });
    expect(nextState.filamentSlots?.[2]).toMatchObject({
      slot: 3,
      material: 'Empty',
      status: 'empty',
    });

    const baseDef = getFlashForgeModelDef('creator-5');
    const baseRes = parseFlashForgeDetailToPatch(
      { status: 'ready', nozzleTemps: [25, 25, 25, 25], nozzleTargetTemps: [0, 0, 0, 0], chamberTemp: -108 },
      '192.168.10.59',
      baseDef,
      makeInitialState(),
    );
    expect(baseRes.nextState.temperatures.chamber.actual).toBeNull();
  });

  it('resolves camera URL overrides and builds control / upload headers', () => {
    expect(resolveFlashForgeCameraUrl('192.168.1.120', '/cam', null, 8080)).toBe(
      'http://192.168.1.120:8080/cam',
    );
    expect(resolveFlashForgeCameraUrl('192.168.1.120', '/cam', 'http://192.168.1.55:9000/mjpeg')).toBe(
      'http://192.168.1.55:9000/mjpeg',
    );

    expect(buildFlashForgeControlBody('SN123', '888888', 'jobCtl_cmd', { action: 'pause' })).toEqual({
      serialNumber: 'SN123',
      checkCode: '888888',
      payload: {
        cmd: 'jobCtl_cmd',
        args: { action: 'pause' },
      },
    });

    const headers = buildFlashForgeUploadHeaders({
      serialNumber: 'SN123',
      checkCode: '888888',
      filename: 'part.gcode',
      fileSize: 4096,
      printNow: true,
      levelingBeforePrint: false,
      amsMapping: [1, 3],
      slotDetails: [
        { material: 'PLA', colorHex: '#FFFFFF' },
        { material: 'PETG', colorHex: '#111111' },
        { material: 'ABS', colorHex: '#4CAAF8' },
      ],
    });
    expect(headers.fileSize).toBe('4096');
    expect(headers.printNow).toBe('true');
    expect(headers.levelingBeforePrint).toBe('false');
    expect(headers.useMatlStation).toBe('true');
    expect(JSON.parse(Buffer.from(headers.materialMappings, 'base64').toString('utf8'))).toEqual([
      {
        toolId: 0,
        slotId: 1,
        materialName: 'PLA',
        toolMaterialColor: '#FFFFFF',
        slotMaterialColor: '#FFFFFF',
      },
      {
        toolId: 1,
        slotId: 3,
        materialName: 'ABS',
        toolMaterialColor: '#4CAAF8',
        slotMaterialColor: '#4CAAF8',
      },
    ]);

    const stagedHeaders = buildFlashForgeUploadHeaders({
      serialNumber: 'SN123',
      checkCode: '888888',
      filename: 'part.gcode',
      fileSize: 4096,
      printNow: false,
      levelingBeforePrint: false,
      amsMapping: [1],
    });
    expect(stagedHeaders.materialMappings).toBeUndefined();
  });

  it('parses /gcodeList entries in string and object formats', () => {
    const list = parseFlashForgeGcodeList({
      code: 0,
      data: {
        gcodeListDetail: [
          { gcodeName: 'benchy.gcode', fileSize: 12345 },
          { fileName: 'print_clip.mp4', size: 99999 },
        ],
      },
    });
    expect(list).toEqual([
      { name: 'benchy.gcode', path: 'benchy.gcode', sizeBytes: 12345, kind: 'model' },
      { name: 'print_clip.mp4', path: 'print_clip.mp4', sizeBytes: 99999, kind: 'timelapse' },
    ]);
  });

  it('extracts discoveredSn from alias fields in /detail responses', () => {
    const def = getFlashForgeModelDef('creator-5-pro');
    const bySn = parseFlashForgeDetailToPatch(
      { status: 'ready', sn: 'SN_ALIAS_1' },
      '192.168.1.120',
      def,
      makeInitialState(),
    );
    expect(bySn.discoveredSn).toBe('SN_ALIAS_1');

    const byMachineSn = parseFlashForgeDetailToPatch(
      { status: 'ready', machineSn: 'SN_ALIAS_2' },
      '192.168.1.120',
      def,
      makeInitialState(),
    );
    expect(byMachineSn.discoveredSn).toBe('SN_ALIAS_2');

    const byUpperSn = parseFlashForgeDetailToPatch(
      { status: 'ready', SN: 'SN_ALIAS_3' },
      '192.168.1.120',
      def,
      makeInitialState(),
    );
    expect(byUpperSn.discoveredSn).toBe('SN_ALIAS_3');
  });
});
