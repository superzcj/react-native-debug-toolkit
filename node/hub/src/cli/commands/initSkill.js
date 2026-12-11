'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SKILL_DIR = '.agents/skills/react-native-debug-toolkit';
const SKILL_REL = `${SKILL_DIR}/SKILL.md`;
const AGENTS_REL = 'AGENTS.md';
const CANONICAL_PATH = path.join(__dirname, '../../../skills/react-native-debug-toolkit/SKILL.md');

const AGENT_START = '<!-- react-native-debug-toolkit:start -->';
const AGENT_END = '<!-- react-native-debug-toolkit:end -->';
const AGENT_DIRECTIVE = 'For React Native runtime problems or log requests, read .agents/skills/react-native-debug-toolkit/SKILL.md and follow it.';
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

function inspectInstalledSkill(targetDir) {
  const canonical = loadCanonicalSkill();
  const root = path.resolve(targetDir);
  const skillPath = path.join(root, SKILL_REL);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory() || hasSymlinkSegment(root, SKILL_REL) || hasSymlinkSegment(root, AGENTS_REL)) {
    return makeResult('invalid', null, canonical.version, skillPath, 'debug-toolkit init --update', 2);
  }
  if (!fs.existsSync(skillPath)) {
    return makeResult('missing', null, canonical.version, skillPath, 'debug-toolkit init', 1);
  }
  const st = fs.lstatSync(skillPath);
  if (!st.isFile()) {
    return makeResult('invalid', null, canonical.version, skillPath, 'debug-toolkit init --update', 2);
  }
  const buf = fs.readFileSync(skillPath);
  const parsed = parseSkill(buf.toString('utf8'));
  if (!parsed || parsed.name !== canonical.name) {
    return makeResult('invalid', null, canonical.version, skillPath, 'debug-toolkit init --update', 2);
  }
  if (parsed.version !== canonical.version) {
    return makeResult('outdated', parsed.version, canonical.version, skillPath, 'debug-toolkit init --update', 1);
  }
  if (sha256(buf) !== canonical.sha256) {
    return makeResult('modified', parsed.version, canonical.version, skillPath, 'debug-toolkit init --update', 1);
  }
  return makeResult('current', parsed.version, canonical.version, skillPath, 'debug-toolkit init --check', 0);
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

async function initSkillCommand(options = {}) {
  const targetDir = options.targetDir || process.cwd();
  const check = Boolean(options.check);
  const update = Boolean(options.update);
  const inspected = inspectInstalledSkill(targetDir);
  if (check || inspected.status === 'invalid') return inspected;
  if ((inspected.status === 'modified' || inspected.status === 'outdated') && !update) return inspected;

  try {
    const canonical = loadCanonicalSkill();
    const root = path.resolve(targetDir);
    if (inspected.status !== 'current' || update) {
      fs.mkdirSync(path.join(root, SKILL_DIR), { recursive: true });
      fs.writeFileSync(path.join(root, SKILL_REL), canonical.buffer);
    }
    ensureAgentInstructions(root);
    return inspectInstalledSkill(root);
  } catch {
    return makeResult('invalid', inspected.installedVersion, inspected.availableVersion, inspected.skillPath, 'debug-toolkit init --update', 2);
  }
}

module.exports = {
  SKILL_REL,
  AGENT_START,
  AGENT_END,
  AGENT_DIRECTIVE,
  loadCanonicalSkill,
  inspectInstalledSkill,
  ensureAgentInstructions,
  initSkillCommand,
};
