// Bridge-owned per-conversation state, workspace defaults, and offline outbox under `${PLUGIN_DATA}`.
// Hook writes exclusively to `${PLUGIN_DATA}/hook-state/<id>.json` to eliminate dual-process RMW races.

import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_GOVERNANCE_SETTINGS,
  normalizeWorkspacePath,
  readGovernanceSettings,
  readJsonSafe,
  sanitizeConversationId,
  VALID_MODES,
  writeJsonAtomic,
} from './shared-fs.mjs';

export { DEFAULT_GOVERNANCE_SETTINGS, normalizeWorkspacePath, sanitizeConversationId };

export function createStateStore(dataDir) {
  const sessionsDir = join(dataDir, 'sessions');
  const hookStateDir = join(dataDir, 'hook-state');
  const outboxDir = join(dataDir, 'outbox');
  const workspaceMapPath = join(dataDir, 'workspace-map.json');
  const activeSessionPath = join(dataDir, 'active-session.json');
  const settingsPath = join(dataDir, 'settings.json');

  function ensureDirs() {
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(outboxDir, { recursive: true });
  }

  function sessionFilePath(conversationId) {
    const safeId = sanitizeConversationId(conversationId);
    if (!safeId) return '';
    return join(sessionsDir, `${safeId}.json`);
  }

  function hookStateFilePath(conversationId) {
    const safeId = sanitizeConversationId(conversationId);
    if (!safeId) return '';
    return join(hookStateDir, `${safeId}.json`);
  }

  function outboxFilePath(conversationId) {
    const safeId = sanitizeConversationId(conversationId);
    if (!safeId) return '';
    return join(outboxDir, `${safeId}.json`);
  }

  function getActiveSession() {
    const data = readJsonSafe(activeSessionPath, null);
    if (!data || typeof data.conversationId !== 'string') return null;
    return data;
  }

  function setActiveSession({ conversationId, workspacePaths }) {
    if (!conversationId) return;
    ensureDirs();
    writeJsonAtomic(activeSessionPath, {
      conversationId,
      workspacePaths: Array.isArray(workspacePaths) ? workspacePaths : [],
      updatedAt: new Date().toISOString(),
    });
  }

  function getSessionState(conversationId) {
    const filePath = sessionFilePath(conversationId);
    if (!filePath) return null;
    const data = readJsonSafe(filePath, null);
    const hookData = readJsonSafe(hookStateFilePath(conversationId), null);
    if (!data && !hookData) return null;
    return {
      conversationId: data?.conversationId || hookData?.conversationId || conversationId,
      sessionTitle: data?.sessionTitle || data?.binding?.sessionTitle || hookData?.sessionTitle || '',
      workspacePaths:
        Array.isArray(data?.workspacePaths) && data.workspacePaths.length > 0
          ? data.workspacePaths
          : Array.isArray(hookData?.workspacePaths)
            ? hookData.workspacePaths
            : [],
      artifactDirectoryPath: data?.artifactDirectoryPath || hookData?.artifactDirectoryPath || '',
      transcriptPath: hookData?.transcriptPath || '',
      startedAt: data?.startedAt || hookData?.startedAt || null,
      lastSeenAt: data?.lastSeenAt || hookData?.lastSeenAt || null,
      lastSyncAt: data?.lastSyncAt || null,
      lastSyncAction: data?.lastSyncAction || null,
      syncSeq: typeof data?.syncSeq === 'number' ? data.syncSeq : 0,
      binding: data?.binding && typeof data.binding === 'object' ? data.binding : null,
      events: Array.isArray(hookData?.events) ? hookData.events : [],
    };
  }

  function saveSessionBinding(conversationId, bindingUpdate) {
    const filePath = sessionFilePath(conversationId);
    if (!filePath) return null;
    ensureDirs();
    const existingRaw = readJsonSafe(filePath, null);
    const nowIso = new Date().toISOString();
    const prevBinding =
      existingRaw?.binding && typeof existingRaw.binding === 'object'
        ? existingRaw.binding
        : {};
    const related = new Set(Array.isArray(prevBinding.relatedNodeIds) ? prevBinding.relatedNodeIds : []);
    if (prevBinding.primaryNodeId) related.add(prevBinding.primaryNodeId);
    if (bindingUpdate.primaryNodeId) related.add(bindingUpdate.primaryNodeId);
    if (Array.isArray(bindingUpdate.relatedNodeIds)) {
      for (const id of bindingUpdate.relatedNodeIds) {
        if (id) related.add(id);
      }
    }

    const nextSessionTitle =
      (typeof bindingUpdate.sessionTitle === 'string' && bindingUpdate.sessionTitle.trim()) ||
      prevBinding.sessionTitle ||
      existingRaw?.sessionTitle ||
      null;

    const nextBinding = {
      projectId: bindingUpdate.projectId ?? prevBinding.projectId ?? null,
      projectName: bindingUpdate.projectName ?? prevBinding.projectName ?? null,
      sheetId: bindingUpdate.sheetId ?? prevBinding.sheetId ?? null,
      sheetTitle: bindingUpdate.sheetTitle ?? prevBinding.sheetTitle ?? null,
      primaryNodeId: bindingUpdate.primaryNodeId ?? prevBinding.primaryNodeId ?? null,
      sessionTitle: nextSessionTitle,
      status: bindingUpdate.status ?? prevBinding.status ?? null,
      summary: bindingUpdate.summary ?? prevBinding.summary ?? null,
      allTodosDone:
        typeof bindingUpdate.allTodosDone === 'boolean'
          ? bindingUpdate.allTodosDone
          : Boolean(prevBinding.allTodosDone),
      relatedNodeIds: Array.from(related),
      updatedAt: nowIso,
    };

    const existingWs = Array.isArray(existingRaw?.workspacePaths) ? existingRaw.workspacePaths : [];
    const nextWs = bindingUpdate.workspacePath
      ? [bindingUpdate.workspacePath]
      : existingWs;

    const next = {
      conversationId,
      sessionTitle: nextSessionTitle,
      workspacePaths: nextWs,
      startedAt: existingRaw?.startedAt || nowIso,
      lastSeenAt: nowIso,
      lastSyncAt: nowIso,
      lastSyncAction: bindingUpdate.syncAction || existingRaw?.lastSyncAction || 'sync',
      syncSeq: (typeof existingRaw?.syncSeq === 'number' ? existingRaw.syncSeq : 0) + 1,
      binding: nextBinding,
    };
    writeJsonAtomic(filePath, next);
    if (bindingUpdate.workspacePath) {
      setActiveSession({
        conversationId,
        workspacePaths: [bindingUpdate.workspacePath],
      });
    }
    return nextBinding;
  }

  function clearSessionBinding(conversationId) {
    const filePath = sessionFilePath(conversationId);
    if (!filePath) return;
    const existingRaw = readJsonSafe(filePath, null);
    if (!existingRaw) return;
    ensureDirs();
    const nowIso = new Date().toISOString();
    writeJsonAtomic(filePath, {
      ...existingRaw,
      binding: null,
      syncSeq: (typeof existingRaw.syncSeq === 'number' ? existingRaw.syncSeq : 0) + 1,
      lastSyncAt: nowIso,
      lastSyncAction: 'unbind',
      lastSeenAt: nowIso,
    });
  }

  function listSessions(limit = 30) {
    const merged = new Map();
    const absorbDir = (dir, isHookDir) => {
      if (!existsSync(dir)) return;
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.json')) continue;
        const data = readJsonSafe(join(dir, file), null);
        if (!data || typeof data.conversationId !== 'string') continue;
        const prev = merged.get(data.conversationId);
        const ws =
          Array.isArray(data.workspacePaths) && data.workspacePaths.length > 0
            ? data.workspacePaths
            : prev?.workspacePaths || [];
        const prevSeen = String(prev?.lastSeenAt || '');
        const curSeen = String(data.lastSeenAt || '');
        merged.set(data.conversationId, {
          conversationId: data.conversationId,
          sessionTitle: data.sessionTitle || data.binding?.sessionTitle || prev?.sessionTitle || '',
          workspacePaths: ws,
          binding: isHookDir
            ? prev?.binding || null
            : data.binding && typeof data.binding === 'object'
              ? data.binding
              : prev?.binding || null,
          startedAt: prev?.startedAt || data.startedAt || null,
          lastSeenAt: curSeen > prevSeen ? curSeen : prevSeen || null,
        });
      }
    };
    absorbDir(sessionsDir, false);
    absorbDir(hookStateDir, true);

    const items = Array.from(merged.values());
    items.sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')));
    return items.slice(0, limit);
  }

  function getGovernanceSettings() {
    return readGovernanceSettings(dataDir, '');
  }

  function updateGovernanceSettings(patch = {}) {
    mkdirSync(dataDir, { recursive: true });
    const current = getGovernanceSettings();
    const next = {
      mode: VALID_MODES.has(patch.mode) ? patch.mode : current.mode,
      milestoneWriteThreshold:
        typeof patch.milestoneWriteThreshold === 'number' &&
        Number.isFinite(patch.milestoneWriteThreshold)
          ? Math.max(1, Math.min(50, Math.round(patch.milestoneWriteThreshold)))
          : current.milestoneWriteThreshold,
      milestoneMinutesThreshold:
        typeof patch.milestoneMinutesThreshold === 'number' &&
        Number.isFinite(patch.milestoneMinutesThreshold)
          ? Math.max(1, Math.min(120, Math.round(patch.milestoneMinutesThreshold)))
          : current.milestoneMinutesThreshold,
      exmindPort:
        typeof patch.exmindPort === 'number' && Number.isFinite(patch.exmindPort)
          ? Math.max(1024, Math.min(65535, Math.round(patch.exmindPort)))
          : current.exmindPort,
    };
    writeJsonAtomic(settingsPath, next);
    return next;
  }

  function getWorkspaceMap() {
    return readJsonSafe(workspaceMapPath, {}) || {};
  }

  function getWorkspaceDefault(workspacePath) {
    const key = normalizeWorkspacePath(workspacePath);
    if (!key) return null;
    const map = getWorkspaceMap();
    const entry = map[key];
    return entry && typeof entry === 'object' ? entry : null;
  }

  function setWorkspaceDefault(workspacePath, target) {
    const key = normalizeWorkspacePath(workspacePath);
    if (!key || !target?.projectId) return null;
    ensureDirs();
    const map = getWorkspaceMap();
    const record = {
      workspacePath,
      projectId: String(target.projectId),
      sheetId: target.sheetId ? String(target.sheetId) : null,
      projectName: target.projectName ? String(target.projectName) : null,
      updatedAt: new Date().toISOString(),
    };
    map[key] = record;
    writeJsonAtomic(workspaceMapPath, map);
    return record;
  }

  function getOutbox(conversationId) {
    const filePath = outboxFilePath(conversationId);
    if (!filePath) return [];
    try {
      if (!existsSync(filePath)) return [];
      const raw = readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function replaceOutbox(conversationId, entries) {
    const filePath = outboxFilePath(conversationId);
    if (!filePath) return [];
    ensureDirs();
    const clean = Array.isArray(entries) ? entries : [];
    if (clean.length === 0) {
      if (existsSync(filePath)) {
        try {
          unlinkSync(filePath);
        } catch {
          writeJsonAtomic(filePath, []);
        }
      }
      return [];
    }
    writeJsonAtomic(filePath, clean);
    return clean;
  }

  function enqueueOutbox(conversationId, entry) {
    if (!conversationId) return null;
    const current = getOutbox(conversationId);
    const record = {
      id: entry.id || `ob_${randomUUID().slice(0, 8)}`,
      toolName: entry.toolName,
      args: entry.args || {},
      lastError: entry.lastError || null,
      createdAt: entry.createdAt || new Date().toISOString(),
    };
    current.push(record);
    replaceOutbox(conversationId, current.slice(-50));
    return record;
  }

  return {
    dataDir,
    getActiveSession,
    setActiveSession,
    getSessionState,
    listSessions,
    saveSessionBinding,
    clearSessionBinding,
    getGovernanceSettings,
    updateGovernanceSettings,
    getWorkspaceMap,
    getWorkspaceDefault,
    setWorkspaceDefault,
    getOutbox,
    replaceOutbox,
    enqueueOutbox,
  };
}
