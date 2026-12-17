import { configureLocale, getLocale } from '../../i18n';
import {
  buildMobileDiagnosticSnippet,
  extractLogIdentifiers,
  formatLogTextForCopy,
  parseFormattedLog,
  shortenIdentifier,
} from '../../utils/channelLogFormat';

describe('channelLogFormat', () => {
  afterEach(() => {
    configureLocale('en');
  });

  it('parses BT->App protocol frame with direction, header, and JSON payload', () => {
    const message = [
      'BT->App data_fields=0x85 type=CommandResult opcode=0x22 uuid=12',
      '{ "command_id": "717A054B9A3A453C9A7EF2AC1F7A87C9", "status": "COMMAND_STATUS_SUCCEEDED", "reason_code": "" }',
    ].join('\n');

    const parsed = parseFormattedLog(message);
    expect(parsed).toEqual({
      kind: 'frame',
      direction: 'BT->App',
      header: 'data_fields=0x85 type=CommandResult opcode=0x22 uuid=12',
      payload: {
        command_id: '717A054B9A3A453C9A7EF2AC1F7A87C9',
        status: 'COMMAND_STATUS_SUCCEEDED',
        reason_code: '',
      },
      isError: false,
    });

    expect(formatLogTextForCopy(message)).toBe([
      'BT->App data_fields=0x85 type=CommandResult opcode=0x22 uuid=12',
      '',
      JSON.stringify({
        command_id: '717A054B9A3A453C9A7EF2AC1F7A87C9',
        status: 'COMMAND_STATUS_SUCCEEDED',
        reason_code: '',
      }, null, 2),
    ].join('\n'));
  });

  it('strips timestamp/level prefixes and detects error headers', () => {
    const message = [
      '2026-12-17 14:21:08.123 [ERROR] ble: App->BT type=CommandResult status=FAILED',
      '{"reason_code":"VEHICLE_MOVING"}',
    ].join('\n');

    const parsed = parseFormattedLog(message);
    expect(parsed).toEqual({
      kind: 'frame',
      direction: 'App->BT',
      header: 'type=CommandResult status=FAILED',
      payload: { reason_code: 'VEHICLE_MOVING' },
      isError: true,
    });
  });

  it('keeps simple "POST /sync\\n{\\"ok\\":true}" pretty-printed with blank line separator', () => {
    expect(formatLogTextForCopy('POST /sync\n{"ok":true}')).toBe('POST /sync\n\n{\n  "ok": true\n}');
    expect(formatLogTextForCopy('POST /sync\n{"truncated":')).toBe('POST /sync\n{"truncated":');
  });

  it('parses standalone JSON and inline single-line JSON frames', () => {
    expect(parseFormattedLog('{"a":1}')).toEqual({ kind: 'json', payload: { a: 1 } });
    expect(formatLogTextForCopy('{"a":1}')).toBe('{\n  "a": 1\n}');

    expect(parseFormattedLog('[ble] session.ready {"cid":"c1"}')).toEqual({
      kind: 'frame',
      direction: '',
      header: '[ble] session.ready',
      payload: { cid: 'c1' },
      isError: false,
    });
  });

  it('falls back to structured entry.data when message is a plain event name', () => {
    const parsed = parseFormattedLog('vehicle.report.received', {
      vin: 'VIN001',
      locked: true,
      cmdId: '717A054B9A3A453C9A7EF2AC1F7A87C9',
    });
    expect(parsed).toEqual({
      kind: 'frame',
      direction: '',
      header: 'vehicle.report.received',
      payload: {
        vin: 'VIN001',
        locked: true,
        cmdId: '717A054B9A3A453C9A7EF2AC1F7A87C9',
      },
      isError: false,
    });
    expect(formatLogTextForCopy('vehicle.report.received', { locked: true })).toBe(
      'vehicle.report.received\n\n{\n  "locked": true\n}',
    );
  });

  it('appends DATA block when both message JSON and extra structured data exist, and bounds inline JSON attempts', () => {
    const combined = formatLogTextForCopy('POST /orders\n{"orderId":"ord-1"}', { traceId: 't-1' });
    expect(combined).toBe(
      'POST /orders\n\n{\n  "orderId": "ord-1"\n}\n\nDATA:\n{\n  "traceId": "t-1"\n}',
    );

    const manyBrackets = `${'[tag] '.repeat(20)}{"ok":true}`;
    expect(parseFormattedLog(manyBrackets)).toBeNull();
  });

  it('extracts identifiers from payload, data, and inline message tokens', () => {
    const message = 'BT->App data_fields=0x85\n{"command_id":"717A054B9A3A453C9A7EF2AC1F7A87C9"}';
    const parsed = parseFormattedLog(message);
    expect(extractLogIdentifiers({ message, parsed, data: { aid: 'a1b2c3d4', correlationId: 'corr-1' } })).toEqual({
      aid: 'a1b2c3d4',
      correlationId: 'corr-1',
      commandId: '717A054B9A3A453C9A7EF2AC1F7A87C9',
    });
    expect(shortenIdentifier('717A054B9A3A453C9A7EF2AC1F7A87C9')).toBe('717A054B…87C9');
    expect(shortenIdentifier('short-id')).toBe('short-id');
  });

  it('builds localized diagnostic snippet and caps long body at 4000 chars', () => {
    const previous = getLocale();
    configureLocale('zh-CN');
    try {
      const ts = new Date(2026, 11, 17, 14, 21, 8, 123).getTime();
      const snippet = buildMobileDiagnosticSnippet({
        title: '蓝牙',
        category: 'ble',
        level: 'info',
        timestamp: ts,
        message: 'BT->App type=CommandResult\n{"command_id":"717A054B9A3A453C9A7EF2AC1F7A87C9","status":"OK"}',
      });
      expect(snippet).toContain('[复制排查摘要] 蓝牙 · BLE · INFO');
      expect(snippet).toContain('时间: 14:21:08.123');
      expect(snippet).toContain('ID: cmdId=717A054B9A3A453C9A7EF2AC1F7A87C9');
      expect(snippet).toContain('"status": "OK"');

      const huge = buildMobileDiagnosticSnippet({
        title: '蓝牙',
        level: 'info',
        timestamp: ts,
        message: 'x'.repeat(5000),
      });
      expect(huge).toContain('… (truncated)');
    } finally {
      configureLocale(previous);
    }
  });
});
