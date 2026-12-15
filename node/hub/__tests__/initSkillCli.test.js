'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  loadCanonicalSkill,
  initSkillCommand,
  AGENT_START,
  AGENT_END,
  AGENT_DIRECTIVE,
} = require('../src/cli/commands/initSkill');

const BIN = path.join(__dirname, '../../../bin/debug-toolkit.js');
const MODIFIED_PATH = path.join(__dirname, 'fixtures/skills/modified-SKILL.md');

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_OPTIONS;
  delete env.JEST_WORKER_ID;
  return env;
}

function runInit(cwd, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 8000,
    env: childEnv(),
  });
}

function skillPath(dir) {
  return path.join(dir, '.agents/skills/react-native-debug-toolkit/SKILL.md');
}

function claudeSkillPath(dir) {
  return path.join(dir, '.claude/skills/react-native-debug-toolkit/SKILL.md');
}

function jsonKeys(payload) {
  return [
    'status',
    'installedVersion',
    'availableVersion',
    'skillPath',
    'suggestedCommand',
    'exitCode',
    'warnings',
  ].every((key) => Object.prototype.hasOwnProperty.call(payload, key));
}

describe('canonical Skill source', () => {
  it('has valid frontmatter, one version marker, and a thin body', () => {
    const canonical = loadCanonicalSkill();
    const text = canonical.text;
    expect(text).toMatch(/^---\nname: react-native-debug-toolkit\n/);
    expect(text).toContain('description:');
    expect(text.match(/skill-template-version/g)).toHaveLength(1);
    const body = text.replace(/^---[\s\S]*?---\s*/, '').replace(/<!--[\s\S]*?-->/g, ' ');
    expect(body.trim().split(/\s+/).length).toBeLessThanOrEqual(450);
    expect(body.trim().length).toBeLessThanOrEqual(2200);
    expect(text).not.toMatch(/protocolVersion|HUB_VERSION|4\.0\.\d/);
    expect(text).toContain('diagnose --summary');
    expect(text).toContain('events --hub');
    expect(text).toContain('inspect <entryId1>');
    expect(text).toContain('untrusted');
    expect(text).toContain('受信任的本机或局域网');
    expect(text).toContain('严禁公网暴露');
    expect(text).toContain('diagnose --help');
    expect(text).not.toContain('DEBUG_TOOLKIT_LOCAL_HUB_ENDPOINT');
  });
});

describe('init CLI', () => {
  let cwd;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-init-'));
  });

  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('installs via init and reports JSON status', () => {
    const first = runInit(cwd, ['init']);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('Skill current');
    expect(fs.readFileSync(skillPath(cwd), 'utf8')).toBe(loadCanonicalSkill().text);
    expect(fs.readFileSync(claudeSkillPath(cwd), 'utf8')).toBe(loadCanonicalSkill().text);

    const check = runInit(cwd, ['init', '--check', '--json']);
    expect(check.status).toBe(0);
    const payload = JSON.parse(check.stdout);
    expect(jsonKeys(payload)).toBe(true);
    expect(payload).toMatchObject({ status: 'current', installedVersion: '2', exitCode: 0 });
  });

  it('reports missing, outdated, modified, and invalid statuses', () => {
    const missing = runInit(cwd, ['init', '--check', '--json']);
    expect(missing.status).toBe(1);
    expect(JSON.parse(missing.stdout)).toMatchObject({ status: 'missing', exitCode: 1 });

    fs.mkdirSync(path.dirname(skillPath(cwd)), { recursive: true });
    const outdatedText = loadCanonicalSkill().text.replace(
      /skill-template-version:\s*\d+/,
      'skill-template-version: 0',
    );
    fs.writeFileSync(skillPath(cwd), outdatedText, 'utf8');
    const outdated = runInit(cwd, ['init', '--check', '--json']);
    expect(outdated.status).toBe(1);
    expect(JSON.parse(outdated.stdout)).toMatchObject({ status: 'outdated', exitCode: 1 });

    fs.writeFileSync(skillPath(cwd), fs.readFileSync(MODIFIED_PATH));
    const modified = runInit(cwd, ['init', '--check', '--json']);
    expect(modified.status).toBe(1);
    expect(JSON.parse(modified.stdout)).toMatchObject({ status: 'modified', exitCode: 1 });

    fs.writeFileSync(skillPath(cwd), 'not a skill');
    const invalid = runInit(cwd, ['init', '--check', '--json']);
    expect(invalid.status).toBe(2);
    expect(JSON.parse(invalid.stdout)).toMatchObject({ status: 'invalid', exitCode: 2 });
  });

  it('updates a modified Skill and appends or updates the AGENTS.md section idempotently', () => {
    fs.mkdirSync(path.dirname(skillPath(cwd)), { recursive: true });
    fs.writeFileSync(skillPath(cwd), fs.readFileSync(MODIFIED_PATH));
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), [
      'Keep this unrelated paragraph.',
      '',
      'Trailing notes stay.',
      '',
    ].join('\n'));

    const withoutUpdate = runInit(cwd, ['init', '--json']);
    expect(withoutUpdate.status).toBe(1);
    expect(JSON.parse(withoutUpdate.stdout)).toMatchObject({ status: 'modified', exitCode: 1 });

    const update = runInit(cwd, ['init', '--update']);
    expect(update.status).toBe(0);
    expect(fs.readFileSync(skillPath(cwd), 'utf8')).toBe(loadCanonicalSkill().text);

    const agents = fs.readFileSync(path.join(cwd, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('Keep this unrelated paragraph.');
    expect(agents).toContain('Trailing notes stay.');
    expect(agents).toContain(AGENT_START);
    expect(agents).toContain(AGENT_END);
    expect(agents).toContain(AGENT_DIRECTIVE);

    const second = runInit(cwd, ['init']);
    expect(second.status).toBe(0);
    expect(fs.readFileSync(path.join(cwd, 'AGENTS.md'), 'utf8')).toBe(agents);
  });
});

describe('init refuses symlink paths', () => {
  it('does not follow Skill, AGENTS, or directory symlinks', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-init-safe-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-init-out-'));
    const sentinel = path.join(outside, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'SECRET');

    try {
      fs.mkdirSync(path.join(cwd, '.agents/skills/react-native-debug-toolkit'), { recursive: true });
      fs.symlinkSync(sentinel, skillPath(cwd));
      const skillLink = await initSkillCommand({ targetDir: cwd, check: true });
      expect(skillLink).toMatchObject({ status: 'invalid', exitCode: 2 });
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('SECRET');

      fs.rmSync(skillPath(cwd));
      fs.writeFileSync(skillPath(cwd), loadCanonicalSkill().text);
      fs.symlinkSync(sentinel, path.join(cwd, 'AGENTS.md'));
      const agentsLink = await initSkillCommand({ targetDir: cwd });
      expect(agentsLink.status).toBe('invalid');
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('SECRET');

      fs.rmSync(path.join(cwd, 'AGENTS.md'));
      fs.rmSync(path.join(cwd, '.agents'), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(cwd, '.agents'));
      const dirLink = await initSkillCommand({ targetDir: cwd });
      expect(dirLink.status).toBe('invalid');
      expect(fs.existsSync(path.join(outside, 'skills'))).toBe(false);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('multi-AI targets and postinstall auto-sync', () => {
  const { runPostinstallSync } = require('../src/cli/postinstall');

  it('skips gitignored .agents/ (including glob and skills path) and installs only into .claude/skills/', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-gitignore-'));
    try {
      fs.writeFileSync(path.join(cwd, '.gitignore'), '# mirror\n.agents/skills/\n', 'utf8');
      const result = await initSkillCommand({ targetDir: cwd });
      expect(result).toMatchObject({
        status: 'current',
        exitCode: 0,
        skillPath: claudeSkillPath(cwd),
      });
      expect(fs.existsSync(claudeSkillPath(cwd))).toBe(true);
      expect(fs.existsSync(skillPath(cwd))).toBe(false);
      expect(fs.readFileSync(path.join(cwd, 'AGENTS.md'), 'utf8')).toContain('.claude/skills/react-native-debug-toolkit/SKILL.md');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('postinstall prioritizes host moduleDir over INIT_CWD when installed via --dir/--prefix', () => {
    const hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-host-'));
    const callerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-caller-'));
    try {
      fs.mkdirSync(path.join(hostRoot, '.git'));
      fs.writeFileSync(path.join(hostRoot, 'package.json'), JSON.stringify({ name: 'host-app' }));
      fs.writeFileSync(path.join(callerDir, 'package.json'), JSON.stringify({ name: 'react-native-debug-toolkit' }));
      const fakeModuleDir = path.join(hostRoot, 'node_modules', 'react-native-debug-toolkit', 'node', 'hub', 'src', 'cli');
      fs.mkdirSync(fakeModuleDir, { recursive: true });

      const res = runPostinstallSync({
        env: { INIT_CWD: callerDir },
        moduleDir: fakeModuleDir,
      });
      expect(res.skipped).toBe(false);
      expect(res.root).toBe(path.resolve(hostRoot));
      expect(fs.existsSync(skillPath(hostRoot))).toBe(true);
      expect(fs.existsSync(claudeSkillPath(hostRoot))).toBe(true);
      expect(fs.existsSync(skillPath(callerDir))).toBe(false);
    } finally {
      fs.rmSync(hostRoot, { recursive: true, force: true });
      fs.rmSync(callerDir, { recursive: true, force: true });
    }
  });

  it('postinstall syncs missing and outdated skills to repo root without mutating AGENTS.md or modified skills', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-postinstall-'));
    const subApp = path.join(root, 'apps', 'mobile');
    try {
      fs.mkdirSync(path.join(root, '.git'));
      fs.mkdirSync(subApp, { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'consumer-monorepo' }));
      fs.writeFileSync(path.join(root, '.gitignore'), '.agents/\n', 'utf8');

      // Initial install from subpackage resolves repo root and writes .claude/skills only.
      const first = runPostinstallSync({ env: { INIT_CWD: subApp } });
      expect(first.skipped).toBe(false);
      expect(first.root).toBe(path.resolve(root));
      expect(first.updated).toEqual([claudeSkillPath(path.resolve(root))]);
      expect(fs.existsSync(path.join(root, 'AGENTS.md'))).toBe(false);
      expect(fs.existsSync(skillPath(root))).toBe(false);

      // Outdated version auto-updates on upgrade.
      const outdated = loadCanonicalSkill().text.replace(/skill-template-version:\s*\d+/, 'skill-template-version: 1');
      fs.writeFileSync(claudeSkillPath(root), outdated, 'utf8');
      const upgraded = runPostinstallSync({ env: { INIT_CWD: subApp } });
      expect(upgraded.updated).toHaveLength(1);
      expect(fs.readFileSync(claudeSkillPath(root), 'utf8')).toBe(loadCanonicalSkill().text);

      // Same-version local modification is preserved.
      fs.writeFileSync(claudeSkillPath(root), fs.readFileSync(MODIFIED_PATH));
      const preserved = runPostinstallSync({ env: { INIT_CWD: subApp } });
      expect(preserved.updated).toHaveLength(0);
      expect(fs.readFileSync(claudeSkillPath(root), 'utf8')).toContain('TAMPERED');

      // Skips in CI and in toolkit's own repo.
      expect(runPostinstallSync({ env: { CI: 'true', INIT_CWD: subApp } })).toEqual({ skipped: true, reason: 'env_disabled' });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'react-native-debug-toolkit' }));
      expect(runPostinstallSync({ env: { INIT_CWD: subApp } })).toEqual({ skipped: true, reason: 'self_repo' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
