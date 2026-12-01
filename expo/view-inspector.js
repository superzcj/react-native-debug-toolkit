'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

let expoConfigPlugins;
try {
  expoConfigPlugins = require('expo/config-plugins');
} catch {
  expoConfigPlugins = require(require.resolve('expo/config-plugins', { paths: [process.cwd()] }));
}

const { withDangerousMod, withPodfileProperties } = expoConfigPlugins;
const legacyPod = { name: 'FLEX', version: '5.22.10', configurations: ['Debug'] };
const legacyPatch = /^[ \t]*# react-native-debug-toolkit FLEX snapshot patch[ \t]*\r?\n([^\n]*)\n[ \t]*patch_debug_toolkit_flex\(installer\)[ \t]*(?:\r?\n|$)/m;
const legacyRequire = 'require File.join(File.dirname(`node --print "require.resolve(\'react-native-debug-toolkit/package.json\')"`.strip), \'ios\', \'patch_flex\')';

// FLEX is installed by autolinking. Keep the existing plugin options for apps
// that explicitly opt out of the iOS dependency.
module.exports = function withViewInspector(config, { enabled = true, ios = true } = {}) {
  // Migrate the two files written by the old plugin before Expo reapplies host extraPods.
  config = withDangerousMod(config, ['ios', (mod) => {
    const iosRoot = mod.modRequest.platformProjectRoot;
    const podfilePath = path.join(iosRoot, 'Podfile');
    if (!fs.existsSync(podfilePath)) return mod;
    const podfile = fs.readFileSync(podfilePath, 'utf8');
    const patch = podfile.match(legacyPatch);
    if (!patch || patch[1].trim() !== legacyRequire) return mod;

    const propertiesPath = path.join(iosRoot, 'Podfile.properties.json');
    if (fs.existsSync(propertiesPath)) {
      const properties = JSON.parse(fs.readFileSync(propertiesPath, 'utf8'));
      const pods = JSON.parse(properties['apple.extraPods'] || '[]');
      const index = pods.findLastIndex(pod => isDeepStrictEqual(pod, legacyPod));
      if (index !== -1) {
        pods.splice(index, 1);
        properties['apple.extraPods'] = JSON.stringify(pods);
        fs.writeFileSync(propertiesPath, JSON.stringify(properties, null, 2) + '\n');
      }
    }
    fs.writeFileSync(podfilePath, podfile.replace(patch[0], ''));
    return mod;
  }]);

  return withPodfileProperties(config, (mod) => {
    if (enabled && ios) {
      delete mod.modResults['debugToolkit.iosViewInspector'];
    } else {
      mod.modResults['debugToolkit.iosViewInspector'] = 'false';
    }
    return mod;
  });
};
