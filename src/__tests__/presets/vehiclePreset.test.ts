import fs from 'fs';
import path from 'path';
import { createVehicleLogChannel, transformVehicleLog, VEHICLE_CHANNEL_CATEGORIES } from '../../presets/vehicle';
import { channelRows } from '../../features/logChannels/presentation';
import type { LogChannelEntry } from '../../types/logChannel';

describe('standalone ./presets/vehicle subpath preset', () => {
  it('contains zero private internal runtime imports and is never re-exported from src/index.ts', () => {
    const presetSource = fs.readFileSync(path.join(__dirname, '../../presets/vehicle.ts'), 'utf8');
    const indexSource = fs.readFileSync(path.join(__dirname, '../../index.ts'), 'utf8');
    const imports = [...presetSource.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map(m => m[1]);
    expect(imports).toEqual(['../index']);
    expect(presetSource).toContain("import type { LogChannelConfig, LogChannelInput } from '../index';");
    expect(indexSource).not.toMatch(/presets\/vehicle/);
  });

  it('redacts set_power_on_pin idempotently across message, summary, attachments, and nested data', () => {
    const channel = createVehicleLogChannel();
    expect(channel.categories).toEqual(VEHICLE_CHANNEL_CATEGORIES);
    const first = channel.transform!({
      category: 'BLE',
      level: 'info',
      message: [
        '12-09 12:00:00.003 [Info] AppBleLog: App->BT data_fields=0x86 type=Command opcode=0x21 uuid=0 (set_power_on_pin=1234)',
        '12-09 12:00:00.003 [Info] AppBleLog: {"command_id":"ABC","set_power_on_pin":"1234"}',
      ].join('\n'),
      attachments: [{ label: 'Frame', value: 'cmd(set_power_on_pin=5678)' }],
      data: {
        payload: { set_power_on_pin: '1234', nested: [{ set_power_on_pin: '998877' }] },
      },
    })!;
    expect(first).not.toBeNull();
    expect(first.summary).toBe('App->BT set_power_on_pin=[redacted len=4]');
    expect(first.message).not.toContain('1234');
    expect(first.message).toContain('(set_power_on_pin=[redacted len=4])');
    expect(first.attachments).toEqual([{ label: 'Frame', value: 'cmd(set_power_on_pin=[redacted len=4])' }]);
    expect(first.data).toEqual({
      payload: {
        set_power_on_pin: '[redacted len=4]',
        nested: [{ set_power_on_pin: '[redacted len=6]' }],
      },
    });

    // Running transformVehicleLog again on already-redacted payload is strictly idempotent
    const second = channel.transform!(first)!;
    expect(second.message).toBe(first.message);
    expect(second.summary).toBe(first.summary);
    expect(second.attachments).toEqual(first.attachments);
    expect(second.data).toEqual(first.data);
  });

  it('guards empty or overlong data.status from false error promotion or core validation fallback', () => {
    const emptyDataStatus = transformVehicleLog({
      category: '4G',
      level: 'info',
      message: '12-09 12:00:00.003 [Info] AppLog: App->Cloud GET https://example.test/app/vehicles/VIN/state',
      data: { status: '' },
    })!;
    expect(emptyDataStatus.level).toBe('info');
    expect(emptyDataStatus.status).toBeUndefined();

    const overlongDataStatus = transformVehicleLog({
      category: '4G',
      level: 'info',
      status: '   ',
      message: '12-09 12:00:00.003 [Info] AppLog: App->Cloud POST https://example.test/pin set_power_on_pin=4321',
      data: { status: 'x'.repeat(64) },
    })!;
    expect(overlongDataStatus.status).toBeUndefined();
    expect(overlongDataStatus.message).not.toContain('4321');
    expect(overlongDataStatus.message).toContain('[redacted len=4]');

    const paddedDataStatus = transformVehicleLog({
      category: '4G',
      level: 'info',
      message: '12-09 12:00:00.003 [Info] AppLog: App->Cloud POST https://example.test/pin set_power_on_pin=4321',
      data: { status: '  ' + 'E'.repeat(32) + '  ' },
    })!;
    expect(paddedDataStatus.status).toBe('E'.repeat(32));

    const explicitHttp200 = transformVehicleLog({
      category: '4G',
      level: 'info',
      status: 200,
      message: '12-09 12:00:00.003 [Info] AppLog: App->Cloud GET https://example.test/app/vehicles/VIN/state',
    })!;
    expect(explicitHttp200.status).toBeUndefined();
  });

  it('routes CMD category to BLE/4G, recalculates wire levels, and extracts HTTP/BLE status, durationMs, and BLE JSON data', () => {
    expect(transformVehicleLog({
      category: 'cmd',
      level: 'info',
      message: 'internal.step',
      data: { channel: 'ble' },
    })).toMatchObject({ category: 'BLE', level: 'debug' });

    expect(transformVehicleLog({
      category: 'CMD',
      level: 'info',
      message: 'internal.step',
      data: { channel: 'cloud' },
    })).toMatchObject({ category: '4G', level: 'debug' });

    const httpOk = transformVehicleLog({
      category: '4G',
      level: 'info',
      message: [
        '12-09 12:00:00.003 [Info] AppLog: App->Cloud POST https://example.test/app/vehicles/VIN/commands/lock',
        '12-09 12:00:00.074 [Info] AppLog: Cloud->App 200 (71 ms)',
      ].join('\n'),
    });
    expect(httpOk).toMatchObject({
      category: '4G',
      level: 'info',
      summary: 'App->Cloud POST /commands/lock',
      durationMs: 71,
    });
    expect(httpOk?.status).toBeUndefined();

    const httpFail = transformVehicleLog({
      category: '4G',
      level: 'info',
      message: [
        '12-09 12:00:00.003 [Info] AppLog: App->Cloud POST https://example.test/app/vehicles/VIN/commands/lock',
        '12-09 12:00:00.178 [Info] AppLog: Cloud->App 409 (175 ms)',
      ].join('\n'),
    });
    expect(httpFail).toMatchObject({
      category: '4G',
      level: 'error',
      status: 409,
      durationMs: 175,
    });

    const bleFail = transformVehicleLog({
      category: 'BLE',
      level: 'info',
      message: [
        '12-09 12:00:00.003 [Info] AppBleLog: BT->App data_fields=0x86 type=CommandResult opcode=0x22 uuid=0',
        '12-09 12:00:00.003 [Info] AppBleLog: {"status":"COMMAND_STATUS_FAILED","reason_code":"busy"}',
      ].join('\n'),
    });
    expect(bleFail).toMatchObject({
      category: 'BLE',
      level: 'error',
      status: 'FAILED',
      summary: 'BT->App FAILED (busy)',
      data: { status: 'COMMAND_STATUS_FAILED', reason_code: 'busy' },
    });
  });

  it('normalizes push.renew and push.subscribed summaries so generic debug folding separates VINs and channels without foldKey', () => {
    const raw = [
      'App->Cloud push.subscribed channel=/vehicles/VIN/state seq=1',
      'App->Cloud push.subscribed channel=/locations/VIN seq=2',
      'App->Cloud push.subscribed channel=/locations/VIN seq=3',
      'App->Cloud push.renew vin=ONE ts=10',
      'App->Cloud push.renew vin=TWO ts=20',
      'App->Cloud push.renew vin=TWO ts=30',
    ];
    const entries: LogChannelEntry[] = raw.map((message, index) => {
      const normalized = transformVehicleLog({ message, category: '4G', level: 'debug' })!;
      return {
        ...normalized,
        id: String(index),
        timestamp: index * 10,
        receivedAt: index * 10,
        channelTitle: '整车',
      };
    });
    expect(channelRows(entries, true).map(row => [row.entry.id, row.count, row.last])).toEqual([
      ['4', 2, 50],
      ['3', 1, 30],
      ['1', 2, 20],
      ['0', 1, 0],
    ]);
  });
});
