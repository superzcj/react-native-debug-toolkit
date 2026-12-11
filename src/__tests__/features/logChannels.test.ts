import { normalizeConfig } from '../../core/config';
import { createPersistedObservableStore } from '../../utils/createPersistedObservableStore';
import { MemoryStorageAdapter } from '../../utils/StorageAdapter';

test('configured log channels are independent first-level features with validated IDs, categories, and transform', () => {
  const transform = (entry: { message: string }) => entry;
  const config = normalizeConfig({
    logChannels: [
      { id: 'ble', title: '蓝牙', maxLogs: 1000, maxBytes: 2097152, categories: [' tx ', 'RX'], transform },
    ],
  });
  expect(config.issues).toEqual([]);
  expect(Object.values(config.features)).toContainEqual(
    expect.objectContaining({
      key: 'channel.ble',
      enabled: true,
      options: expect.objectContaining({
        title: '蓝牙',
        categories: ['TX', 'RX'],
        transform,
      }),
    }),
  );
  const invalid = normalizeConfig({
    logChannels: [
      { id: 'bad.key', title: 'Bad' },
      { id: 'ble', title: 'One' },
      { id: 'ble', title: 'Two' },
      { id: 'empty_cat', title: 'Empty', categories: [] },
      { id: 'dup_cat', title: 'Dup', categories: ['tx', 'TX'] },
      { id: 'long_cat', title: 'Long', categories: ['x'.repeat(25)] },
      { id: 'many_cat', title: 'Many', categories: ['1', '2', '3', '4', '5', '6', '7', '8', '9'] },
      { id: 'bad_fn', title: 'BadFn', transform: 'not-a-fn' as never },
    ],
  });
  expect(invalid.issues.map(issue => issue.path)).toEqual([
    'logChannels[0]',
    'logChannels[2]',
    'logChannels[3].categories',
    'logChannels[4].categories',
    'logChannels[5].categories',
    'logChannels[6].categories',
    'logChannels[7].transform',
  ]);
});
test('continuous writes persist before maxWait rather than resetting debounce forever', async () => {
  jest.useFakeTimers();
  const disk = new MemoryStorageAdapter();
  const store = createPersistedObservableStore({
    storage: disk,
    storageKey: 'continuous',
    maxPersist: 1000,
    debounceMs: 2000,
    maxWaitMs: 1000,
  } as Parameters<typeof createPersistedObservableStore>[0]);
  await store.ready;
  for (let i = 0; i < 10; i++) {
    store.push({ id: String(i) });
    jest.advanceTimersByTime(100);
  }
  expect(JSON.parse((await disk.getItem('continuous'))!)).toHaveLength(10);
  store.dispose();
  jest.useRealTimers();
});
