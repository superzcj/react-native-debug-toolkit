const { execFileSync } = require('child_process');
const path = require('path');

const rubyTestFile = path.resolve(__dirname, '../../../scripts/__tests__/view_inspector_pods_test.rb');

function hasCocoaPods() {
  try {
    execFileSync('ruby', ['-e', "require 'cocoapods'"], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const runIfAvailable = process.platform === 'darwin' || hasCocoaPods() ? test : test.skip;

runIfAvailable('CocoaPods view inspector hooks configure Debug-only FLEX and patch safely', () => {
  execFileSync('ruby', [rubyTestFile], { stdio: 'pipe' });
});
