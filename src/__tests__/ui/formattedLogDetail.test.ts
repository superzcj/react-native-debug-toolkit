import { Children, isValidElement, useState, type ReactElement, type ReactNode } from 'react';
import { ConsoleLogTab, formatConsoleAllArguments } from '../../features/console/ConsoleLogTab';
import { NativeLogTab } from '../../features/nativeLogs/NativeLogTab';
import { CopyButton } from '../../ui/shared/CopyButton';
import { FormattedLogDetail } from '../../ui/shared/FormattedLogDetail';
import { LogListScreen } from '../../ui/shared/LogListScreen';

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useMemo: (create: () => unknown) => create(),
  useState: jest.fn(),
}));
jest.mock('react-native', () => ({
  ...jest.requireActual('react-native'),
  TouchableOpacity: 'TouchableOpacity',
  ScrollView: 'ScrollView',
}));

function descendants(node: ReactNode): Array<{ type: unknown; props: Record<string, unknown> }> {
  if (Array.isArray(node)) {return Children.toArray(node).flatMap(descendants);}
  if (!isValidElement<{ children?: ReactNode }>(node)) {return [];}
  return [node, ...Children.toArray(node.props.children).flatMap(descendants)];
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {return String(node);}
  if (isValidElement<{ children?: ReactNode }>(node)) {return textContent(node.props.children);}
  return Array.isArray(node) ? node.map(textContent).join('') : '';
}

describe('FormattedLogDetail & mobile log tabs', () => {
  it('renders formatted view by default, copies formatted JSON, and switches to raw text', () => {
    const rawMessage = [
      'BT->App data_fields=0x85 type=CommandResult opcode=0x22 uuid=12',
      '{ "command_id": "717A054B9A3A453C9A7EF2AC1F7A87C9", "status": "COMMAND_STATUS_SUCCEEDED", "reason_code": "" }',
    ].join('\n');

    let viewState: 'formatted' | 'raw' = 'formatted';
    jest.mocked(useState).mockImplementation(() => [
      viewState,
      (next: unknown) => { viewState = next as 'formatted' | 'raw'; },
    ]);

    const renderDetail = () => descendants(
      FormattedLogDetail({
        rawMessage,
        meta: {
          title: '蓝牙',
          category: 'BLE',
          level: 'info',
          timestamp: new Date(2026, 11, 17, 14, 21, 8, 123).getTime(),
        },
        copyLabel: '蓝牙',
      }),
    );

    const formattedNodes = renderDetail();
    const copyButtons = formattedNodes.filter(node => node.type === CopyButton);
    expect(copyButtons).toHaveLength(3);
    expect(copyButtons[0]!.props.buttonText).toBe('Copy Snippet');
    expect(String(copyButtons[0]!.props.text)).toContain('cmdId=717A054B9A3A453C9A7EF2AC1F7A87C9');
    expect(copyButtons[1]!.props.text).toBe([
      'BT->App data_fields=0x85 type=CommandResult opcode=0x22 uuid=12',
      '',
      JSON.stringify({
        command_id: '717A054B9A3A453C9A7EF2AC1F7A87C9',
        status: 'COMMAND_STATUS_SUCCEEDED',
        reason_code: '',
      }, null, 2),
    ].join('\n'));
    expect(copyButtons[2]!.props).toMatchObject({
      text: '717A054B9A3A453C9A7EF2AC1F7A87C9',
      label: 'cmdId',
      buttonText: 'cmdId: 717A054B…87C9 ⧉',
    });

    expect(formattedNodes.some(node => textContent(node.props.children as ReactNode) === 'BT→App')).toBe(true);
    expect(formattedNodes.some(node => node.props.title === 'PAYLOAD')).toBe(true);

    const rawTab = formattedNodes.find(
      node => node.type === 'TouchableOpacity' && textContent(node.props.children as ReactNode) === 'Raw',
    )!;
    (rawTab.props.onPress as () => void)();
    expect(viewState).toBe('raw');

    const rawNodes = renderDetail();
    const rawCopyButtons = rawNodes.filter(node => node.type === CopyButton);
    expect(rawCopyButtons[1]!.props.text).toBe(rawMessage);
  });

  it('renders an extra DATA card only when structured data differs from message JSON', () => {
    jest.mocked(useState).mockImplementation((initial?: unknown) => [initial, jest.fn()]);
    const nodes = descendants(FormattedLogDetail({
      rawMessage: 'POST /orders\n{"orderId":"ord-1"}',
      data: { traceId: 't-1' },
    }));
    expect(nodes.some(node => node.props.title === 'PAYLOAD')).toBe(true);
    expect(nodes.some(node => node.props.title === 'DATA' && node.props.data && (node.props.data as { traceId: string }).traceId === 't-1')).toBe(true);

    const duplicateNodes = descendants(FormattedLogDetail({
      rawMessage: 'POST /orders\n{"orderId":"ord-1"}',
      data: { orderId: 'ord-1' },
    }));
    expect(duplicateNodes.some(node => node.props.title === 'PAYLOAD')).toBe(true);
    expect(duplicateNodes.some(node => node.props.title === 'DATA')).toBe(false);
  });

  it('omits Formatted/Raw toggle for unstructured plain text', () => {
    jest.mocked(useState).mockImplementation((initial?: unknown) => [initial, jest.fn()]);
    const nodes = descendants(FormattedLogDetail({ rawMessage: 'plain diagnostic line' }));
    expect(nodes.some(node => node.props.accessibilityRole === 'tablist')).toBe(false);
    const copyButtons = nodes.filter(node => node.type === CopyButton);
    expect(copyButtons).toHaveLength(1);
    expect(copyButtons[0]!.props.text).toBe('plain diagnostic line');
  });

  it('formats console string arguments for copying and renders them with FormattedLogDetail in fullPanel mode', () => {
    const payloadMsg = 'BT->App type=CommandResult\n{"command_id":"cmd-1","status":"OK"}';
    const entry = {
      id: 'c-1',
      timestamp: 1000,
      level: 'log' as const,
      data: ['蓝牙', payloadMsg],
    };

    expect(formatConsoleAllArguments(entry)).toContain('"command_id": "cmd-1"');

    const ConsoleRender = (ConsoleLogTab as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;
    const screen = ConsoleRender({
      snapshot: [entry],
      feature: { name: 'console', label: 'Console' },
    });
    expect(screen.type).toBe(LogListScreen);
    expect((screen.props as Record<string, unknown>).detailPresentation).toBe('fullPanel');

    const rows = (screen.props as Record<string, unknown>).data as unknown[];
    const body = ((screen.props as Record<string, unknown>).renderDetailBody as (row: unknown) => ReactNode)(rows[0]);
    const detailNodes = descendants(body);
    const formattedDetails = detailNodes.filter(node => node.type === FormattedLogDetail);
    expect(formattedDetails).toHaveLength(1);
    expect(formattedDetails[0]!.props.rawMessage).toBe(payloadMsg);
    expect(formattedDetails[0]!.props.meta).toBeUndefined();
  });

  it('renders native log details with FormattedLogDetail only when message is structured', () => {
    const structuredEntry = {
      id: 'n-1',
      timestamp: 2000,
      level: 'info' as const,
      platform: 'ios' as const,
      source: 'os_log',
      tag: 'BLE',
      message: 'BT->App opcode=0x22\n{"status":"OK"}',
    };
    const plainEntry = {
      id: 'n-2',
      timestamp: 2001,
      level: 'info' as const,
      platform: 'ios' as const,
      source: 'os_log',
      tag: 'BLE',
      message: 'plain native line',
    };

    const NativeRender = (NativeLogTab as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;
    const screen = NativeRender({
      snapshot: [structuredEntry, plainEntry],
      feature: { name: 'native', label: 'Native' },
    });
    expect(screen.type).toBe(LogListScreen);
    expect((screen.props as Record<string, unknown>).detailPresentation).toBe('fullPanel');

    const rows = (screen.props as Record<string, unknown>).data as unknown[];
    const structuredBody = ((screen.props as Record<string, unknown>).renderDetailBody as (row: unknown) => ReactNode)(rows[0]);
    expect(descendants(structuredBody).some(
      node => node.type === FormattedLogDetail && node.props.rawMessage === structuredEntry.message,
    )).toBe(true);

    const plainBody = ((screen.props as Record<string, unknown>).renderDetailBody as (row: unknown) => ReactNode)(rows[1]);
    expect(descendants(plainBody).some(node => node.type === FormattedLogDetail)).toBe(false);
  });
});
