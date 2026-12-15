'use strict';

const fs = require('fs');
const path = require('path');
const { syncSkillFiles } = require('./commands/initSkill');

const SELF_PACKAGE_NAME = 'react-native-debug-toolkit';

function isTruthyEnv(value) {
  if (typeof value !== 'string') return false;
  return ['1', 'true', 'yes'].includes(value.trim().toLowerCase());
}

function readPackageName(dir) {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return typeof pkg?.name === 'string' ? pkg.name : null;
  } catch {
    return null;
  }
}

function findRepoRoot(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(current, '.git')) || fs.existsSync(path.join(current, 'pnpm-workspace.yaml'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return fs.existsSync(path.join(startDir, 'package.json')) ? path.resolve(startDir) : null;
}

function inferStartDir(env, moduleDir) {
  const marker = `${path.sep}node_modules${path.sep}`;
  const idx = moduleDir.indexOf(marker);
  if (idx > 0) {
    const hostDir = moduleDir.slice(0, idx);
    if (fs.existsSync(hostDir)) {
      return hostDir;
    }
  }
  if (env.INIT_CWD && fs.existsSync(env.INIT_CWD)) {
    return env.INIT_CWD;
  }
  return null;
}

function runPostinstallSync(options = {}) {
  const env = options.env || process.env;
  const moduleDir = options.moduleDir || __dirname;

  if (isTruthyEnv(env.CI) || isTruthyEnv(env.DEBUG_TOOLKIT_SKIP_SKILL_SYNC) || isTruthyEnv(env.npm_config_global)) {
    return { skipped: true, reason: 'env_disabled' };
  }

  const startDir = options.targetDir || inferStartDir(env, moduleDir);
  if (!startDir) {
    return { skipped: true, reason: 'no_consumer_dir' };
  }

  const root = options.targetDir ? path.resolve(options.targetDir) : findRepoRoot(startDir);
  if (!root || !fs.existsSync(root)) {
    return { skipped: true, reason: 'no_repo_root' };
  }

  if (readPackageName(root) === SELF_PACKAGE_NAME) {
    return { skipped: true, reason: 'self_repo' };
  }

  const result = syncSkillFiles(root, {
    overwriteOutdated: true,
    overwriteModified: false,
    respectGitignore: true,
  });

  return {
    skipped: false,
    root,
    updated: result.updated,
    skippedTargets: result.skipped,
  };
}

if (require.main === module) {
  try {
    runPostinstallSync();
  } catch {
    // Never fail host package installation because of optional skill sync.
  }
}

module.exports = {
  findRepoRoot,
  inferStartDir,
  runPostinstallSync,
};
