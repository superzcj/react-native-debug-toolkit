import { AppState } from 'react-native';
import { HUB_PROTOCOL_CONSTANTS, HubClient } from '../../utils/HubClient';
import { HUB_PROTOCOL_VERSION, HUB_DEFAULT_PORT } from '../../utils/HubEndpointResolver';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const hubConstants = require('../../../node/hub/src/protocol/constants') as {
  PROTOCOL_VERSION: number;
  API_PREFIX: string;
  DEFAULT_PORT: number;
  HEARTBEAT_INTERVAL_MS: number;
  MAX_BATCH_EVENTS: number;
  MAX_BATCH_BYTES: number;
  MAX_EVENT_WIRE_BYTES: number;
};

describe('App and Hub protocol v3 parity', () => {
  it('keeps protocol v3 constants synchronized across App and Hub runtimes', () => {
    expect(HUB_PROTOCOL_CONSTANTS.PROTOCOL_VERSION).toBe(3);
    expect(HUB_PROTOCOL_VERSION).toBe(hubConstants.PROTOCOL_VERSION);
    expect(HUB_DEFAULT_PORT).toBe(hubConstants.DEFAULT_PORT);
    expect(HUB_PROTOCOL_CONSTANTS).toEqual({
      PROTOCOL_VERSION: hubConstants.PROTOCOL_VERSION,
      API_PREFIX: hubConstants.API_PREFIX,
      DEFAULT_PORT: hubConstants.DEFAULT_PORT,
      HEARTBEAT_INTERVAL_MS: hubConstants.HEARTBEAT_INTERVAL_MS,
      MAX_BATCH_EVENTS: hubConstants.MAX_BATCH_EVENTS,
      MAX_BATCH_BYTES: hubConstants.MAX_BATCH_BYTES,
      MAX_EVENT_WIRE_BYTES: hubConstants.MAX_EVENT_WIRE_BYTES,
    });
  });

  it('recovers cleanly from protocol_mismatch when v3 Hub restarts on the same port', async () => {
    const originalState = AppState.currentState;
    (AppState as { currentState: string }).currentState = 'active';
    let serverProtocol = 2;
    const client = new HubClient({
      featureProvider: { features: [], subscribe: () => () => {} },
      fetch: async (url, init) => {
        const body = init.body ? JSON.parse(init.body) : {};
        if (url.endsWith('/sessions')) {
          if (serverProtocol !== 3) {
            return { ok: false, status: 426, json: async () => ({ ok: false }) };
          }
          return {
            ok: true,
            status: 201,
            json: async () => ({ ok: true, sessionId: body.sessionId, deviceId: 'dev-1', ackThrough: 0 }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, ackThrough: 1, rejected: [] }),
        };
      },
    });
    try {
      client.configure({ appId: 'com.example.app', endpoint: 'http://127.0.0.1:3800' });
      client.markDiscoveryFailed(['http://127.0.0.1:3800'], ['http://127.0.0.1:3800']);
      expect(client.getStatus().state).toBe('protocol_mismatch');
      expect(client.getStatus().error).toContain('expected protocol v3');

      client.capture('state', { id: '0', timestamp: 1700000000000, storeId: 'cart', action: 'add', before: 0, after: 1 });
      await expect(client.syncNow()).rejects.toThrow();
      expect(client.getStatus().state).toBe('protocol_mismatch');
      expect(client.getStatus().queued).toBe(1);

      // User restarts v3 Hub on the exact same port 3800 and taps Upload Once again
      serverProtocol = 3;
      client.markDiscoverySucceeded();
      await client.syncNow();
      expect(client.getStatus().queued).toBe(0);
      expect(['connected', 'paused']).toContain(client.getStatus().state);
    } finally {
      client.disconnect();
      (AppState as { currentState: string }).currentState = originalState;
    }
  });

  it('uploads state events as type "state" over protocol v3 without legacy zustand renaming', async () => {
    const originalState = AppState.currentState;
    (AppState as { currentState: string }).currentState = 'active';
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = new HubClient({
      featureProvider: { features: [], subscribe: () => () => {} },
      fetch: async (url, init) => {
        const body = init.body ? JSON.parse(init.body) : {};
        requests.push({ url, body });
        if (url.endsWith('/sessions')) {
          return {
            ok: true,
            status: 201,
            json: async () => ({ ok: true, sessionId: body.sessionId, deviceId: 'dev-1', ackThrough: 0 }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, ackThrough: 1, rejected: [] }),
        };
      },
    });
    try {
      client.configure({ appId: 'com.example.app', endpoint: 'http://127.0.0.1:3800' });
      client.capture('state', { id: '0', timestamp: 1700000000000, storeId: 'cart', action: 'add', before: 0, after: 1 });
      await client.syncNow();
      expect(requests[0]?.body.protocolVersion).toBe(3);
      expect(requests[0]?.body).not.toHaveProperty('canonicalVersion');
      const eventsReq = requests.find(r => r.url.endsWith('/events'));
      expect(eventsReq?.body.events).toEqual([
        expect.objectContaining({
          sequence: 1,
          type: 'state',
          data: expect.objectContaining({ storeId: 'cart', action: 'add', before: 0, after: 1 }),
        }),
      ]);
    } finally {
      client.disconnect();
      (AppState as { currentState: string }).currentState = originalState;
    }
  });
});
