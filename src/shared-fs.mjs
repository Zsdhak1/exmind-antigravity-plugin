// Shared zero-dependency filesystem and config helpers used by both Bridge (bundled) and Hook (direct Node ESM).

import {
  existsSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_GOVERNANCE_SETTINGS = {
  mode: 'gentle', // 'gentle' | 'strict' | 'off'
  milestoneWriteThreshold: 4,
  milestoneMinutesThreshold: 5,
  exmindPort: 47831,
};

export const VALID_MODES = new Set(['gentle', 'strict', 'off']);

export function sanitizeConversationId(conversationId) {
  return String(conversationId || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function normalizeWorkspacePath(rawPath) {
  return String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data) {
  const text = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`;
  writeFileSync(tmpPath, text, 'utf8');
  try {
    renameSync(tmpPath, filePath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    writeFileSync(filePath, text, 'utf8');
  }
}

export function readGovernanceSettings(dataDir, envPortRaw = '') {
  const raw = readJsonSafe(join(dataDir, 'settings.json'), {}) || {};
  const envPort = Number.parseInt(String(envPortRaw || ''), 10);
  const rawPort =
    Number.isFinite(envPort) && envPort > 0 && envPort <= 65535
      ? envPort
      : Number(raw.exmindPort);
  const writeTh = Number(raw.milestoneWriteThreshold);
  const minTh = Number(raw.milestoneMinutesThreshold);
  return {
    mode: VALID_MODES.has(raw.mode) ? raw.mode : DEFAULT_GOVERNANCE_SETTINGS.mode,
    milestoneWriteThreshold:
      Number.isFinite(writeTh) && writeTh >= 1 && writeTh <= 50
        ? Math.round(writeTh)
        : DEFAULT_GOVERNANCE_SETTINGS.milestoneWriteThreshold,
    milestoneMinutesThreshold:
      Number.isFinite(minTh) && minTh >= 1 && minTh <= 120
        ? Math.round(minTh)
        : DEFAULT_GOVERNANCE_SETTINGS.milestoneMinutesThreshold,
    exmindPort:
      Number.isFinite(rawPort) && rawPort >= 1024 && rawPort <= 65535
        ? Math.round(rawPort)
        : DEFAULT_GOVERNANCE_SETTINGS.exmindPort,
  };
}

export function findWorkspaceDefaultInMap(dataDir, workspacePaths) {
  if (!Array.isArray(workspacePaths) || workspacePaths.length === 0) return null;
  const mapPath = join(dataDir, 'workspace-map.json');
  if (!existsSync(mapPath)) return null;
  const map = readJsonSafe(mapPath, {});
  if (!map || typeof map !== 'object') return null;
  for (const ws of workspacePaths) {
    const key = normalizeWorkspacePath(ws);
    if (!key) continue;
    const entry = map[key];
    if (entry && typeof entry === 'object' && entry.projectId) {
      return entry;
    }
  }
  return null;
}
