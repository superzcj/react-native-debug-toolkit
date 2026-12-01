jest.mock('expo/config-plugins', () => ({
  withDangerousMod: (config, [, action]) => ({ ...config, migrate: action }),
  withPodfileProperties: (config, action) => ({ ...config, properties: action }),
}), { virtual: true });

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const withViewInspector = require('../../../expo/view-inspector');

const legacyPod = { name: 'FLEX', version: '5.22.10', configurations: ['Debug'] };
const legacyPatch = [
  '    # react-native-debug-toolkit FLEX snapshot patch',
  '    require File.join(File.dirname(`node --print "require.resolve(\'react-native-debug-toolkit/package.json\')"`.strip), \'ios\', \'patch_flex\')',
  '    patch_debug_toolkit_flex(installer)',
].join('\n') + '\n';
const hostHook = '    host_post_install(installer)\n';
const hostPodfile = '  post_install do |installer|\n' + hostHook + '  end\n';
let iosRoot, podfilePath, propertiesPath;

beforeEach(() => {
  iosRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'view-inspector-expo-'));
  podfilePath = path.join(iosRoot, 'Podfile');
  propertiesPath = path.join(iosRoot, 'Podfile.properties.json');
  fs.writeFileSync(podfilePath, hostPodfile);
  fs.writeFileSync(propertiesPath, '{}');
});
afterEach(() => fs.rmSync(iosRoot, { recursive: true, force: true }));

function prebuild(options) {
  const mods = withViewInspector({}, options);
  mods.migrate({ modRequest: { platformProjectRoot: iosRoot } });
  const modResults = JSON.parse(fs.readFileSync(propertiesPath, 'utf8'));
  const properties = mods.properties({ modResults }).modResults;
  fs.writeFileSync(propertiesPath, JSON.stringify(properties));
  return properties;
}

test.each([
  [undefined, undefined],
  [{ ios: true }, undefined],
  [{ android: false }, undefined],
  [{ ios: false }, 'false'],
  [{ enabled: false }, 'false'],
])('preserves the Expo opt-out for %j without changing other pods', (options, expected) => {
  const pods = JSON.stringify([{ name: 'Other' }, legacyPod]);
  fs.writeFileSync(propertiesPath, JSON.stringify({ 'apple.extraPods': pods }));
  const properties = prebuild(options);
  expect(properties['debugToolkit.iosViewInspector']).toBe(expected);
  expect(properties['apple.extraPods']).toBe(pods);
  expect(fs.readFileSync(podfilePath, 'utf8')).toBe(hostPodfile);
});

test.each([undefined, { ios: false }, { enabled: false }])('migrates a legacy prebuild with %j and can re-enable it', options => {
  const hostPods = [{ name: 'Other' }, { ...legacyPod, path: '../HostFLEX' }];
  const legacyProperties = { 'apple.extraPods': JSON.stringify([...hostPods, legacyPod]), owner: 'host' };
  fs.writeFileSync(propertiesPath, JSON.stringify(legacyProperties));
  fs.writeFileSync(podfilePath, hostPodfile.replace(hostHook, legacyPatch + hostHook).replaceAll('\n', '\r\n'));

  const hostProperties = { 'apple.extraPods': JSON.stringify(hostPods), owner: 'host' };
  const expected = options ? { ...hostProperties, 'debugToolkit.iosViewInspector': 'false' } : hostProperties;
  expect(prebuild(options)).toEqual(expected);
  expect(fs.readFileSync(podfilePath, 'utf8')).toBe(hostPodfile.replaceAll('\n', '\r\n'));
  expect(prebuild(options)).toEqual(expected);
  expect(prebuild()).toEqual(hostProperties);
});

test('preserves a host-edited patch and its FLEX declaration', () => {
  const edited = hostPodfile.replace(hostHook, legacyPatch.replace('patch_flex', 'host_patch') + hostHook);
  const pods = JSON.stringify([legacyPod]);
  fs.writeFileSync(podfilePath, edited);
  fs.writeFileSync(propertiesPath, JSON.stringify({ 'apple.extraPods': pods }));
  expect(prebuild({ ios: false })['apple.extraPods']).toBe(pods);
  expect(fs.readFileSync(podfilePath, 'utf8')).toBe(edited);
});
