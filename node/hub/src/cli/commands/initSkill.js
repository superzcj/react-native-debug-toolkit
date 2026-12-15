'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SKILL_NAME = 'react-native-debug-toolkit';
const SKILL_DIR = `.agents/skills/${SKILL_NAME}`;
const SKILL_REL = `${SKILL_DIR}/SKILL.md`;
const SKILL_TARGET = Object.freeze({ rootDir: '.agents', dir: SKILL_DIR, rel: SKILL_REL });
const AGENTS_REL = 'AGENTS.md';
const CANONICAL_PATH = path.join(__dirname, '../../../skills/react-native-debug-toolkit/SKILL.md');

const AGENT_START = '<!-- react-native-debug-toolkit:start -->';
const AGENT_END = '<!-- react-native-debug-toolkit:end -->';
const AGENT_DIRECTIVE = `For React Native runtime problems or log requests, read ${SKILL_REL} and follow it.`;
const SECTION_HEADING = '## React Native Debug Toolkit';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeResult(status, installedVersion, availableVersion, skillPath, suggestedCommand, exitCode) {
  return {
    status,
    installedVersion: installedVersion == null ? null : String(installedVersion),
    availableVersion: availableVersion == null ? null : String(availableVersion),
    skillPath,
    suggestedCommand,
    exitCode,
    warnings: [],
  };
}

function parseSkill(text) {
  if (typeof text !== 'string' || !text) return null;
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return null;
  const [, front, body] = match;
  const name = front.match(/^name:\s*(.+)\s*$/m)?.[1]?.trim();
  const description = front.match(/^description:\s*(.+)\s*$/m)?.[1]?.trim();
  const markers = [...body.matchAll(/<!--\s*skill-template-version:\s*([^\s]+)\s*-->/g)];
  if (!name || !description || markers.length !== 1) return null;
  return { name, description, version: markers[0][1] };
}

function loadCanonicalSkill() {
  const buffer = fs.readFileSync(CANONICAL_PATH);
  const text = buffer.toString('utf8');
  const parsed = parseSkill(text);
  if (!parsed) throw new Error('canonical Skill is invalid');
  return { ...parsed, text, buffer, sha256: sha256(buffer) };
}

function hasSymlinkSegment(root, relativePath) {
  let current = root;
  for (const part of relativePath.split(/[/\\]/).filter(Boolean)) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) {
      try { if (fs.lstatSync(current).isSymbolicLink()) return true; } catch { return false; }
      return false;
    }
    if (fs.lstatSync(current).isSymbolicLink()) return true;
  }
  return false;
}

function isSkillPathIgnoredByGitignore(root) {
  const gitignorePath = path.join(root, '.gitignore');
  if (!fs.existsSync(gitignorePath) || hasSymlinkSegment(root, '.gitignore')) return false;
  let content;
  try {
    if (!fs.lstatSync(gitignorePath).isFile()) return false;
    content = fs.readFileSync(gitignorePath, 'utf8');
  } catch {
    return false;
  }
  const matchedPatterns = new Set([
    '.agents',
    '.agents/*',
    '.agents/**',
    '.agents/skills',
    '.agents/skills/*',
    '.agents/skills/**',
    SKILL_DIR,
    `${SKILL_DIR}/*`,
    `${SKILL_DIR}/**`,
  ]);
  let ignored = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    const pattern = (negated ? line.slice(1) : line)
      .replace(/^\.\//, '')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
    if (matchedPatterns.has(pattern)) {
      ignored = !negated;
    }
  }
  return ignored;
}

function rewriteAgentsContent(existing) {
  const section = `${AGENT_START}\n${SECTION_HEADING}\n\n${AGENT_DIRECTIVE}\n${AGENT_END}\n`;
  const start = existing.indexOf(AGENT_START);
  const end = start >= 0 ? existing.indexOf(AGENT_END, start + AGENT_START.length) : -1;
  if (start >= 0 && end > start) {
    let suffix = existing.slice(end + AGENT_END.length);
    if (suffix.startsWith('\r\n')) suffix = suffix.slice(2);
    else if (suffix.startsWith('\n')) suffix = suffix.slice(1);
    return `${existing.slice(0, start)}${section}${suffix}`;
  }
  if (!existing) return section;
  return `${existing}${existing.endsWith('\n') ? '\n' : '\n\n'}${section}`;
}

function inspectSingleTarget(root, canonical) {
  const skillPath = path.join(root, SKILL_REL);
  if (hasSymlinkSegment(root, SKILL_REL)) {
    return { status: 'invalid', installedVersion: null, skillPath };
  }
  if (!fs.existsSync(skillPath)) {
    return { status: 'missing', installedVersion: null, skillPath };
  }
  const st = fs.lstatSync(skillPath);
  if (!st.isFile()) {
    return { status: 'invalid', installedVersion: null, skillPath };
  }
  const buf = fs.readFileSync(skillPath);
  const parsed = parseSkill(buf.toString('utf8'));
  if (!parsed || parsed.name !== canonical.name) {
    return { status: 'invalid', installedVersion: null, skillPath };
  }
  if (parsed.version !== canonical.version) {
    return { status: 'outdated', installedVersion: parsed.version, skillPath };
  }
  if (sha256(buf) !== canonical.sha256) {
    return { status: 'modified', installedVersion: parsed.version, skillPath };
  }
  return { status: 'current', installedVersion: parsed.version, skillPath };
}

function inspectInstalledSkill(targetDir) {
  const canonical = loadCanonicalSkill();
  const root = path.resolve(targetDir);
  const skillPath = path.join(root, SKILL_REL);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory() || hasSymlinkSegment(root, AGENTS_REL)) {
    return makeResult('invalid', null, canonical.version, skillPath, 'debug-toolkit init --update', 2);
  }
  const item = inspectSingleTarget(root, canonical);
  if (item.status === 'invalid') {
    return makeResult('invalid', null, canonical.version, item.skillPath, 'debug-toolkit init --update', 2);
  }
  if (item.status === 'missing') {
    return makeResult('missing', null, canonical.version, item.skillPath, 'debug-toolkit init', 1);
  }
  if (item.status === 'outdated' || item.status === 'modified') {
    return makeResult(item.status, item.installedVersion, canonical.version, item.skillPath, 'debug-toolkit init --update', 1);
  }
  return makeResult('current', item.installedVersion, canonical.version, item.skillPath, 'debug-toolkit init --check', 0);
}

function ensureAgentInstructions(targetDir) {
  const root = path.resolve(targetDir);
  const agentsPath = path.join(root, AGENTS_REL);
  if (hasSymlinkSegment(root, AGENTS_REL)) {
    const err = new Error('AGENTS.md is a symlink');
    err.code = 'invalid';
    throw err;
  }
  const existing = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : '';
  const next = rewriteAgentsContent(existing);
  if (next === existing) return false;
  fs.writeFileSync(agentsPath, next, 'utf8');
  return true;
}

function syncSkillFiles(targetDir, options = {}) {
  const root = path.resolve(targetDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { updated: [], skipped: [], invalid: true };
  }
  if (options.respectGitignore && isSkillPathIgnoredByGitignore(root)) {
    return { updated: [], skipped: [{ skillPath: path.join(root, SKILL_REL), status: 'gitignored' }], invalid: false };
  }
  const canonical = loadCanonicalSkill();
  const overwriteModified = Boolean(options.overwriteModified);
  const overwriteOutdated = options.overwriteOutdated !== false;
  const item = inspectSingleTarget(root, canonical);
  const shouldWrite = item.status === 'missing'
    || (item.status === 'outdated' && overwriteOutdated)
    || (item.status === 'modified' && overwriteModified);

  if (shouldWrite) {
    fs.mkdirSync(path.join(root, SKILL_DIR), { recursive: true });
    fs.writeFileSync(item.skillPath, canonical.buffer);
    return { updated: [item.skillPath], skipped: [], invalid: false };
  }
  return { updated: [], skipped: [{ skillPath: item.skillPath, status: item.status }], invalid: false };
}

async function initSkillCommand(options = {}) {
  const targetDir = options.targetDir || process.cwd();
  const check = Boolean(options.check);
  const update = Boolean(options.update);
  const inspected = inspectInstalledSkill(targetDir);
  if (check || inspected.status === 'invalid') return inspected;
  if ((inspected.status === 'modified' || inspected.status === 'outdated') && !update) return inspected;

  try {
    const root = path.resolve(targetDir);
    syncSkillFiles(root, {
      overwriteModified: update,
      overwriteOutdated: update,
    });
    ensureAgentInstructions(root);
    return inspectInstalledSkill(root);
  } catch {
    return makeResult('invalid', inspected.installedVersion, inspected.availableVersion, inspected.skillPath, 'debug-toolkit init --update', 2);
  }
}

module.exports = {
  SKILL_REL,
  SKILL_TARGET,
  AGENT_START,
  AGENT_END,
  AGENT_DIRECTIVE,
  loadCanonicalSkill,
  isSkillPathIgnoredByGitignore,
  inspectInstalledSkill,
  ensureAgentInstructions,
  syncSkillFiles,
  initSkillCommand,
};
