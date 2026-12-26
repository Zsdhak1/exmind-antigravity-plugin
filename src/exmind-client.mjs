// ExMind Desktop local HTTP/MCP/SSE client with v1.1.0 feature negotiation and read-only disk fallback.

import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_TIMEOUT_MS = 1500;
const HEALTH_TIMEOUT_MS = 1000;
const SSE_BACKOFF_MS = [1000, 2000, 5000, 10000];

function safeFileName(rawId) {
  return String(rawId || '').replace(/[^a-zA-Z0-9_\-]/g, '_');
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractPlainFirstLine(title) {
  return String(title || '')
    .split(/\r?\n/)[0]
    .trim();
}

function computeTaskProgressMap(nodes) {
  const memo = new Map();
  const visiting = new Set();

  function visit(nodeId) {
    if (memo.has(nodeId)) return memo.get(nodeId);
    if (visiting.has(nodeId)) return { done: 0, total: 0 };
    const node = nodes[nodeId];
    if (!node || typeof node !== 'object') return { done: 0, total: 0 };
    visiting.add(nodeId);

    let done = 0;
    let total = 0;
    if (node.kind === 'checklist' && Array.isArray(node.payload?.checklistItems)) {
      for (const item of node.payload.checklistItems) {
        total += 1;
        if (item?.isDone) done += 1;
      }
    }
    const children = Array.isArray(node.childrenIds) ? node.childrenIds : [];
    for (const cid of children) {
      const child = nodes[cid];
      if (!child) continue;
      if (child.isTask) {
        total += 1;
        if (child.isDone) done += 1;
      }
      const sub = visit(cid);
      done += sub.done;
      total += sub.total;
    }

    visiting.delete(nodeId);
    const out = { done, total };
    memo.set(nodeId, out);
    return out;
  }

  for (const id of Object.keys(nodes)) {
    visit(id);
  }
  return memo;
}

function buildOfflineSnapshotFromProject(project, requestedSheetId) {
  const rawSheets = Array.isArray(project.sheets) ? project.sheets : [];
  const activeSheetId = project.activeSheetId || 'sheet_1';
  const sheets =
    rawSheets.length > 0
      ? rawSheets.map((s) =>
          s.id === activeSheetId
            ? {
                ...s,
                rootNodeId: project.rootNodeId || s.rootNodeId || 'root',
                canvasStyle: project.canvasStyle || s.canvasStyle || {},
                nodes: project.nodes || s.nodes || {},
              }
            : s,
        )
      : [
          {
            id: activeSheetId,
            title: '画布 1',
            rootNodeId: project.rootNodeId || 'root',
            canvasStyle: project.canvasStyle || {},
            nodes: project.nodes || {},
          },
        ];

  const targetSheetId = requestedSheetId || activeSheetId;
  const sheet = sheets.find((s) => s.id === targetSheetId);
  if (!sheet) {
    return {
      ok: false,
      code: 'SHEET_NOT_FOUND',
      error: `离线快照中未找到画布：${targetSheetId}`,
    };
  }

  const nodes = sheet.nodes && typeof sheet.nodes === 'object' ? sheet.nodes : {};
  const rootNodeId = sheet.rootNodeId || 'root';
  const progressMap = computeTaskProgressMap(nodes);
  const orderedNodes = [];
  const visited = new Set();

  function walk(nodeId, depth) {
    if (visited.has(nodeId)) return;
    const node = nodes[nodeId];
    if (!node || typeof node !== 'object') return;
    visited.add(nodeId);
    const prog = progressMap.get(nodeId) || { done: 0, total: 0 };
    orderedNodes.push({
      id: node.id || nodeId,
      parentId: node.parentId ?? null,
      childrenIds: Array.isArray(node.childrenIds) ? node.childrenIds : [],
      depth,
      title: extractPlainFirstLine(node.title),
      rawTitle: node.title || '',
      ...(node.kind && node.kind !== 'topic' ? { kind: node.kind } : {}),
      isTask: Boolean(node.isTask),
      isDone: Boolean(node.isDone),
      isCollapsed: Boolean(node.isCollapsed),
      ...(node.dueDate ? { dueDate: node.dueDate } : {}),
      ...(typeof node.note === 'string' && node.note.trim() ? { note: node.note } : {}),
      ...(Array.isArray(node.attachments) && node.attachments.length > 0
        ? { attachments: node.attachments }
        : {}),
      ...(prog.total > 0 ? { taskProgress: prog } : {}),
      ...(node.harness ? { harness: node.harness } : {}),
    });
    const children = Array.isArray(node.childrenIds) ? node.childrenIds : [];
    for (const cid of children) {
      walk(cid, depth + 1);
    }
  }

  walk(rootNodeId, 0);
  for (const id of Object.keys(nodes)) {
    if (!visited.has(id)) walk(id, 1);
  }

  return {
    ok: true,
    source: 'offline_disk_readonly',
    projectId: project.id,
    projectName: project.name || project.id,
    sheetId: sheet.id,
    sheetTitle: sheet.title || '画布 1',
    sheets: sheets.map((s) => ({
      id: s.id,
      title: s.title || s.id,
      nodeCount: s.nodes && typeof s.nodes === 'object' ? Object.keys(s.nodes).length : 0,
    })),
    rootNodeId,
    structure: sheet.canvasStyle?.structure || 'logicRight',
    selectedNodeId: null,
    revision: 0,
    projectRevision: 0,
    snapshotRevision: 0,
    updatedAt: project.updatedAt || null,
    nodeCount: orderedNodes.length,
    nodes: orderedNodes,
  };
}

export function resolveDefaultExMindDataDir() {
  const fromEnv = (process.env.EXMIND_DATA_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), 'Documents', 'ExMindData');
}

export function readOfflineProjectList(exmindDataDir) {
  const index = readJsonSafe(join(exmindDataDir, 'index.json'));
  if (!index || !Array.isArray(index.projects)) return [];
  return index.projects
    .filter((p) => p && !p.trashedAt)
    .map((p) => ({
      id: p.id,
      name: p.name || p.id,
      nodeCount: typeof p.nodeCount === 'number' ? p.nodeCount : null,
      updatedAt: p.updatedAt || null,
    }));
}

export function readOfflineDiskSnapshot({ exmindDataDir, projectId, sheetId }) {
  const index = readJsonSafe(join(exmindDataDir, 'index.json'));
  const projects = index && Array.isArray(index.projects)
    ? index.projects.filter((p) => p && !p.trashedAt)
    : [];
  const targetProjectId =
    projectId || index?.lastActiveProjectId || projects[0]?.id || '';
  if (!targetProjectId) {
    return {
      ok: false,
      code: 'PROJECT_NOT_FOUND',
      error: '离线目录中未找到任何 ExMind 项目',
    };
  }
  const projectJson = readJsonSafe(
    join(exmindDataDir, 'projects', `${safeFileName(targetProjectId)}.json`),
  );
  if (!projectJson) {
    return {
      ok: false,
      code: 'PROJECT_NOT_FOUND',
      error: `离线目录中未找到项目文件：${targetProjectId}`,
    };
  }
  return buildOfflineSnapshotFromProject(projectJson, sheetId);
}

export function createExMindClient({ port = 47831, exmindDataDir = resolveDefaultExMindDataDir() }) {
  const baseUrl = `http://127.0.0.1:${port}`;
  let rpcSeq = 1;
  let closed = false;

  let cachedHealth = null;
  let currentBootId = '';
  let legacyHealthSignature = '';
  let latestRevision = 0;
  let latestEvent = null;

  let sseReq = null;
  let sseReconnectTimer = null;
  let sseBackoffIdx = 0;
  let sseStarted = false;
  let sseConnected = false;

  const waiters = new Set();

  function computeLegacySignature(health) {
    if (!health) return '';
    return `${health.activeProjectId || ''}:${health.selectedNodeId || ''}`;
  }

  function parseCapabilities(health) {
    const caps = Array.isArray(health?.capabilities) ? new Set(health.capabilities) : new Set();
    return {
      version: health?.version || '',
      supportsMultiProject: caps.has('multi_project'),
      supportsMultiSheet: caps.has('multi_sheet'),
      supportsSnapshot304: caps.has('snapshot_304'),
      supportsSse: caps.has('sse_events'),
      supportsBindingsQuery: caps.has('find_bindings'),
      supportsFocus: caps.has('focus_node'),
      supportsToggleDone: caps.has('node_toggle_done'),
      supportsUpdateNodes: caps.has('update_nodes'),
    };
  }

  function notifyWaiters(eventData, { forceRestart = false } = {}) {
    const incomingBootId =
      typeof eventData?.bootId === 'string' && eventData.bootId.trim()
        ? eventData.bootId.trim()
        : '';
    const incomingRev = typeof eventData?.revision === 'number' ? eventData.revision : null;
    const isRestart =
      forceRestart ||
      (incomingBootId && currentBootId && incomingBootId !== currentBootId) ||
      (incomingBootId && !currentBootId && incomingRev !== null && incomingRev < latestRevision) ||
      (incomingRev !== null && incomingRev < latestRevision && eventData?.type === 'ready');

    if (incomingBootId) {
      currentBootId = incomingBootId;
    }

    if (isRestart) {
      latestRevision = incomingRev ?? 0;
      latestEvent = { ...(eventData || {}), restarted: true, bootId: currentBootId || undefined };
      for (const waiter of Array.from(waiters)) {
        waiters.delete(waiter);
        waiter.resolve({
          changed: true,
          restarted: true,
          bootId: currentBootId || undefined,
          revision: latestRevision,
          event: latestEvent,
        });
      }
      return;
    }

    if (incomingRev !== null && incomingRev > latestRevision) {
      latestRevision = incomingRev;
    }
    latestEvent = eventData || latestEvent;
    for (const waiter of Array.from(waiters)) {
      if (latestRevision > waiter.sinceRevision) {
        waiters.delete(waiter);
        waiter.resolve({
          changed: true,
          revision: latestRevision,
          event: latestEvent,
        });
      }
    }
  }

  function notifyOffline(errorMessage) {
    for (const waiter of Array.from(waiters)) {
      waiters.delete(waiter);
      waiter.resolve({
        changed: false,
        online: false,
        revision: latestRevision,
        error: errorMessage || 'ExMind SSE disconnected',
      });
    }
  }

  async function fetchJson(path, { method = 'GET', body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body !== undefined
        ? { Accept: 'application/json', 'Content-Type': 'application/json' }
        : { Accept: 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 304) {
      return { status: 304, data: null };
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { ok: false, error: `Invalid JSON response (HTTP ${res.status})` };
    }
    return { status: res.status, data };
  }

  async function checkHealth() {
    try {
      const { status, data } = await fetchJson('/health', { timeoutMs: HEALTH_TIMEOUT_MS });
      if (status !== 200 || !data?.ok) {
        cachedHealth = null;
        return {
          online: false,
          error: data?.error || `HTTP ${status}`,
          capabilities: parseCapabilities(null),
        };
      }
      cachedHealth = data;
      const capabilities = parseCapabilities(data);
      if (!capabilities.supportsSse) {
        legacyHealthSignature = computeLegacySignature(data);
      }
      const hasBootChange =
        typeof data.bootId === 'string' &&
        data.bootId.trim() &&
        currentBootId &&
        data.bootId.trim() !== currentBootId;
      if (hasBootChange || (typeof data.revision === 'number' && data.revision > latestRevision)) {
        notifyWaiters({ type: 'health', revision: data.revision, bootId: data.bootId });
      } else if (typeof data.bootId === 'string' && data.bootId.trim() && !currentBootId) {
        currentBootId = data.bootId.trim();
      }
      if (capabilities.supportsSse && !sseStarted && !closed) {
        startSseMonitor();
      }
      return {
        online: true,
        health: data,
        capabilities,
        bootChanged: Boolean(hasBootChange),
      };
    } catch (err) {
      cachedHealth = null;
      return {
        online: false,
        error: err instanceof Error ? err.message : String(err),
        capabilities: parseCapabilities(null),
      };
    }
  }

  function scheduleSseReconnect() {
    if (closed || sseReconnectTimer) return;
    const delay = SSE_BACKOFF_MS[Math.min(sseBackoffIdx, SSE_BACKOFF_MS.length - 1)];
    sseBackoffIdx += 1;
    sseReconnectTimer = setTimeout(() => {
      sseReconnectTimer = null;
      connectSseOnce();
    }, delay);
    sseReconnectTimer.unref?.();
  }

  function connectSseOnce() {
    if (closed) return;
    if (sseReq) {
      try {
        sseReq.destroy();
      } catch {
        // ignore
      }
      sseReq = null;
    }

    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/events',
        headers: { Accept: 'text/event-stream' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          sseConnected = false;
          res.resume();
          scheduleSseReconnect();
          return;
        }
        sseConnected = true;
        sseBackoffIdx = 0;
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            let eventName = 'message';
            const dataLines = [];
            for (const line of frame.split(/\r?\n/)) {
              if (!line || line.startsWith(':')) continue;
              if (line.startsWith('event:')) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length > 0 && (eventName === 'ready' || eventName === 'change')) {
              try {
                const payload = JSON.parse(dataLines.join('\n'));
                notifyWaiters({ ...payload, type: payload.type || eventName });
              } catch {
                // ignore malformed SSE data
              }
            }
          }
        });
        res.on('end', () => {
          const wasConnected = sseConnected;
          sseConnected = false;
          if (wasConnected || waiters.size > 0) {
            notifyOffline('ExMind SSE stream ended');
          }
          scheduleSseReconnect();
        });
        res.on('error', (err) => {
          const wasConnected = sseConnected;
          sseConnected = false;
          if (wasConnected || waiters.size > 0) {
            notifyOffline(err instanceof Error ? err.message : 'ExMind SSE stream error');
          }
          scheduleSseReconnect();
        });
      },
    );

    req.on('error', (err) => {
      const wasConnected = sseConnected;
      sseConnected = false;
      if (wasConnected || waiters.size > 0) {
        notifyOffline(err instanceof Error ? err.message : 'ExMind SSE connection failed');
      }
      scheduleSseReconnect();
    });
    sseReq = req;
  }

  function startSseMonitor() {
    if (closed || sseStarted) return;
    sseStarted = true;
    connectSseOnce();
  }

  async function waitForRevisionChange(sinceRevision = 0, timeoutMs = 15000, signal) {
    const safeSince = Number.isFinite(Number(sinceRevision)) ? Number(sinceRevision) : 0;
    const safeTimeout = Math.max(100, Math.min(25000, Number(timeoutMs) || 15000));

    // Check health first if SSE isn't connected yet.
    if (!sseConnected) {
      const h = await checkHealth();
      if (!h.online) {
        return {
          changed: false,
          online: false,
          revision: latestRevision,
          error: h.error,
        };
      }
      if (h.bootChanged) {
        return {
          changed: true,
          restarted: true,
          online: true,
          bootId: currentBootId || undefined,
          revision: latestRevision,
          event: latestEvent,
        };
      }
      if (latestRevision > safeSince) {
        return {
          changed: true,
          online: true,
          revision: latestRevision,
          event: latestEvent,
        };
      }
      if (!h.capabilities.supportsSse) {
        // Legacy v1.1.0 polling fallback: detect project/selection switches via health signature.
        const initialSig = computeLegacySignature(h.health) || legacyHealthSignature;
        const deadline = Date.now() + safeTimeout;
        while (Date.now() < deadline && !closed && !signal?.aborted) {
          const stepMs = Math.min(1500, Math.max(50, deadline - Date.now()));
          await new Promise((r) => {
            const t = setTimeout(r, stepMs);
            t.unref?.();
            if (signal) signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
          });
          if (signal?.aborted || closed) break;
          const next = await checkHealth();
          if (!next.online) {
            return { changed: false, online: false, revision: latestRevision, error: next.error };
          }
          const nextSig = computeLegacySignature(next.health);
          if (nextSig !== initialSig || latestRevision > safeSince) {
            legacyHealthSignature = nextSig;
            return { changed: true, online: true, revision: latestRevision, mode: 'legacy_poll' };
          }
        }
        return { changed: false, online: true, revision: latestRevision, mode: 'legacy_poll' };
      }
    }

    if (latestRevision > safeSince) {
      return {
        changed: true,
        online: true,
        revision: latestRevision,
        event: latestEvent,
      };
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        waiters.delete(waiter);
        resolve(payload);
      };
      const waiter = {
        sinceRevision: safeSince,
        resolve: (data) => done({ online: true, mode: 'sse', ...data }),
      };
      const onAbort = () => done({ changed: false, online: true, aborted: true, revision: latestRevision });
      const timer = setTimeout(
        () => done({ changed: false, online: true, revision: latestRevision, mode: sseConnected ? 'sse' : 'timeout' }),
        safeTimeout,
      );
      timer.unref?.();
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      waiters.add(waiter);
    });
  }

  async function callMcpTool(name, args = {}) {
    try {
      const { status, data } = await fetchJson('/mcp', {
        method: 'POST',
        body: {
          jsonrpc: '2.0',
          id: rpcSeq++,
          method: 'tools/call',
          params: { name, arguments: args },
        },
        timeoutMs: DEFAULT_TIMEOUT_MS,
      });
      if (status !== 200) {
        return {
          ok: false,
          code: 'EXMIND_OFFLINE',
          error: `ExMind HTTP ${status}`,
          recoveryHint: '请确认 ExMind 桌面端正在运行且本地 MCP 已开启。',
        };
      }
      if (data?.error) {
        return {
          ok: false,
          code: 'RPC_ERROR',
          error: data.error.message || 'MCP RPC error',
        };
      }
      const text = data?.result?.content?.[0]?.text;
      if (typeof text === 'string') {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object') {
            if (typeof parsed.revision === 'number' && parsed.revision > latestRevision) {
              notifyWaiters({ type: 'rpc', revision: parsed.revision });
            }
            return parsed;
          }
        } catch {
          return { ok: !data?.result?.isError, text };
        }
      }
      return { ok: !data?.result?.isError, result: data?.result };
    } catch (err) {
      return {
        ok: false,
        code: 'EXMIND_OFFLINE',
        error: err instanceof Error ? err.message : String(err),
        recoveryHint: 'ExMind 桌面端当前未运行或端口不可达；离线写入已支持暂存至补传队列。',
      };
    }
  }

  async function listProjectsLive() {
    try {
      const { status, data } = await fetchJson('/api/projects', { timeoutMs: DEFAULT_TIMEOUT_MS });
      if (status === 200 && data?.ok) {
        if (typeof data.revision === 'number' && data.revision > latestRevision) {
          latestRevision = data.revision;
        }
        return { ok: true, data };
      }
      return { ok: false, code: 'EXMIND_OFFLINE', error: data?.error || `HTTP ${status}` };
    } catch (err) {
      return {
        ok: false,
        code: 'EXMIND_OFFLINE',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function getMapSnapshot({ projectId, sheetId, sinceRevision } = {}) {
    const health = await checkHealth();
    if (!health.online) {
      return { ok: false, code: 'EXMIND_OFFLINE', error: health.error, capabilities: health.capabilities };
    }

    if (!health.capabilities.supportsMultiProject) {
      // Legacy ExMind v1.1.0 fallback via /api/projects
      const live = await listProjectsLive();
      if (!live.ok) return { ...live, capabilities: health.capabilities };
      const outline = Array.isArray(live.data.activeOutline) ? live.data.activeOutline : [];
      const childrenByParent = new Map();
      for (const item of outline) {
        if (!item?.parentId) continue;
        let list = childrenByParent.get(item.parentId);
        if (!list) {
          list = [];
          childrenByParent.set(item.parentId, list);
        }
        list.push(item.id);
      }
      const nodes = outline.map((n) => ({
        id: n.id,
        parentId: n.parentId ?? null,
        childrenIds: childrenByParent.get(n.id) || [],
        depth: n.depth ?? 0,
        title: n.title || n.id,
        rawTitle: n.title || n.id,
        isTask: Boolean(n.isTask),
        isDone: Boolean(n.isDone),
        isCollapsed: false,
        ...(n.harness ? { harness: n.harness } : {}),
      }));
      return {
        ok: true,
        legacyServer: true,
        capabilities: health.capabilities,
        source: 'live_desktop_legacy',
        projectId: live.data.activeProjectId || '',
        projectName: live.data.activeProjectName || '当前项目',
        sheetId: 'sheet_1',
        sheetTitle: '画布 1',
        sheets: [{ id: 'sheet_1', title: '画布 1', nodeCount: nodes.length }],
        rootNodeId: nodes[0]?.id || 'root',
        structure: 'logicRight',
        selectedNodeId: live.data.selectedNodeId || null,
        revision: 0,
        projectRevision: 0,
        snapshotRevision: 0,
        nodeCount: nodes.length,
        nodes,
      };
    }

    const params = new URLSearchParams();
    if (projectId) params.set('projectId', projectId);
    if (sheetId) params.set('sheetId', sheetId);
    if (sinceRevision !== undefined && sinceRevision !== null) {
      params.set('sinceRevision', String(sinceRevision));
    }
    const qs = params.toString();
    try {
      const { status, data } = await fetchJson(`/api/map/snapshot${qs ? `?${qs}` : ''}`);
      if (status === 304) {
        return {
          ok: true,
          notModified: true,
          capabilities: health.capabilities,
          revision: latestRevision,
        };
      }
      if (status === 200 && data?.ok) {
        if (typeof data.revision === 'number' && data.revision > latestRevision) {
          latestRevision = data.revision;
        }
        return { ...data, capabilities: health.capabilities };
      }
      return {
        ok: false,
        code: data?.code || `HTTP_${status}`,
        error: data?.error || `HTTP ${status}`,
        capabilities: health.capabilities,
      };
    } catch (err) {
      return {
        ok: false,
        code: 'EXMIND_OFFLINE',
        error: err instanceof Error ? err.message : String(err),
        capabilities: health.capabilities,
      };
    }
  }

  async function findBindings({ sessionId, workspacePath, activeOnly } = {}) {
    const params = new URLSearchParams();
    if (sessionId) params.set('sessionId', sessionId);
    if (workspacePath) params.set('workspacePath', workspacePath);
    if (activeOnly) params.set('activeOnly', 'true');
    const qs = params.toString();
    try {
      const { status, data } = await fetchJson(`/api/bindings${qs ? `?${qs}` : ''}`);
      if (status === 200 && data?.ok) return data;
      return { ok: false, code: data?.code || `HTTP_${status}`, error: data?.error || `HTTP ${status}` };
    } catch (err) {
      return {
        ok: false,
        code: 'EXMIND_OFFLINE',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function focusNode(args = {}) {
    try {
      const { status, data } = await fetchJson('/api/ui/focus', { method: 'POST', body: args });
      if (status === 200 && data?.ok) return data;
      return { ok: false, code: data?.code || `HTTP_${status}`, error: data?.error || `HTTP ${status}` };
    } catch (err) {
      return {
        ok: false,
        code: 'EXMIND_OFFLINE',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function toggleNodeDone(args = {}) {
    try {
      const { status, data } = await fetchJson('/api/node/toggle_done', { method: 'POST', body: args });
      if (status === 200 && data?.ok) {
        if (typeof data.revision === 'number' && data.revision > latestRevision) {
          notifyWaiters({ type: 'node_updated', revision: data.revision });
        }
        return data;
      }
      return { ok: false, code: data?.code || `HTTP_${status}`, error: data?.error || `HTTP ${status}` };
    } catch (err) {
      return {
        ok: false,
        code: 'EXMIND_OFFLINE',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function close() {
    closed = true;
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
    if (sseReq) {
      try {
        sseReq.destroy();
      } catch {
        // ignore
      }
      sseReq = null;
    }
    for (const waiter of Array.from(waiters)) {
      waiters.delete(waiter);
      waiter.resolve({ changed: false, online: false, closed: true, revision: latestRevision });
    }
  }

  return {
    baseUrl,
    port,
    exmindDataDir,
    getLatestRevision: () => latestRevision,
    isSseConnected: () => sseConnected,
    getCapabilities: () => parseCapabilities(cachedHealth),
    checkHealth,
    startSseMonitor,
    waitForRevisionChange,
    callMcpTool,
    listProjectsLive,
    getMapSnapshot,
    findBindings,
    focusNode,
    toggleNodeDone,
    readOfflineProjectList: () => readOfflineProjectList(exmindDataDir),
    readOfflineSnapshot: (opts) => readOfflineDiskSnapshot({ exmindDataDir, ...opts }),
    close,
  };
}
