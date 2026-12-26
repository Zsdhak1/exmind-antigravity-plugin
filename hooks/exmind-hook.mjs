#!/usr/bin/env node
// ExMind M3 Lifecycle Hook Governance (zero dependencies, per-conversation isolated, strict fail-open).
// Hook writes EXCLUSIVELY to `${PLUGIN_DATA}/hook-state/<id>.json` and reads Bridge's `sessions/<id>.json` read-only.

import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractTitleFromTranscript,
  fetchConversationTitle,
  normalizeTitle,
} from '../src/conversation-title.mjs';
import {
  findWorkspaceDefaultInMap,
  readGovernanceSettings,
  readJsonSafe,
  sanitizeConversationId,
  writeJsonAtomic,
} from '../src/shared-fs.mjs';

const isCodex = typeof __EXMIND_CODEX__ !== 'undefined' && __EXMIND_CODEX__;
let host;
let codexEvent;
const MAX_SESSION_EVENTS = 60;
const EXMIND_SERVER_NAME = 'exmind_bridge';
const HEALTH_TIMEOUT_MS = 300;
const STOP_DEDUP_MS = 60_000;
const UNBOUND_HINT_WRITE_THRESHOLD = 3;

const AUTO_SESSION_TOOLS = new Set([
  'bind_harness_session',
  'update_harness_todos',
  'report_harness_result',
  'unbind_harness_session',
  'find_binding_by_session',
  'open_mindmap',
]);

function readStdinUtf8() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function resolveDataDir() {
  if (isCodex) return host.codexDataDir();
  const raw = (process.env.PLUGIN_DATA || '').trim();
  if (raw) return raw;
  return join(tmpdir(), 'exmind-antigravity');
}

function readBridgeSession(dataDir, conversationId) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return null;
  const filePath = join(dataDir, 'sessions', `${safeId}.json`);
  if (!existsSync(filePath)) return null;
  return readJsonSafe(filePath, null);
}

function readHookState(dataDir, conversationId) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return null;
  const filePath = join(dataDir, 'hook-state', `${safeId}.json`);
  if (!existsSync(filePath)) return null;
  return readJsonSafe(filePath, null);
}

async function resolveHookSessionTitle(
  dataDir,
  conversationId,
  existingHookState,
  { transcriptPath = '', artifactDirectoryPath = '', lastUserInput = '' } = {},
) {
  const existing =
    typeof existingHookState?.sessionTitle === 'string'
      ? existingHookState.sessionTitle.trim()
      : '';
  if (existing && !isCodex) return existing;

  const fromApi = await fetchConversationTitle(conversationId, { timeoutMs: 400 });
  if (fromApi) return fromApi;
  if (existing) return existing;

  const fromTranscript = extractTitleFromTranscript({
    transcriptPath: transcriptPath || existingHookState?.transcriptPath || '',
    artifactDirectoryPath: artifactDirectoryPath || existingHookState?.artifactDirectoryPath || '',
    dataDir,
    conversationId,
  });
  if (fromTranscript) return fromTranscript;

  return normalizeTitle(lastUserInput, 36);
}

function getEffectiveWriteOps(hookState, syncSeq) {
  if (!hookState) return 0;
  const baseline = typeof hookState.writeBaselineSyncSeq === 'number' ? hookState.writeBaselineSyncSeq : 0;
  if (syncSeq > baseline) return 0;
  return typeof hookState.writeOpsSinceSync === 'number' ? hookState.writeOpsSinceSync : 0;
}

function updateHookState(dataDir, conversationId, updater) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return null;
  const hookDir = join(dataDir, 'hook-state');
  mkdirSync(hookDir, { recursive: true });
  const filePath = join(hookDir, `${safeId}.json`);
  const existing = readJsonSafe(filePath, {}) || {};
  const nowIso = new Date().toISOString();
  const base = {
    conversationId,
    sessionTitle: typeof existing.sessionTitle === 'string' ? existing.sessionTitle : '',
    workspacePaths: Array.isArray(existing.workspacePaths) ? existing.workspacePaths : [],
    artifactDirectoryPath:
      typeof existing.artifactDirectoryPath === 'string' ? existing.artifactDirectoryPath : '',
    transcriptPath:
      typeof existing.transcriptPath === 'string' ? existing.transcriptPath : '',
    startedAt: typeof existing.startedAt === 'string' ? existing.startedAt : nowIso,
    lastSeenAt: typeof existing.lastSeenAt === 'string' ? existing.lastSeenAt : nowIso,
    writeOpsSinceSync:
      typeof existing.writeOpsSinceSync === 'number' ? existing.writeOpsSinceSync : 0,
    writeBaselineSyncSeq:
      typeof existing.writeBaselineSyncSeq === 'number' ? existing.writeBaselineSyncSeq : 0,
    lastWriteAt: typeof existing.lastWriteAt === 'string' ? existing.lastWriteAt : null,
    reminders: existing.reminders && typeof existing.reminders === 'object'
      ? { ...existing.reminders }
      : {},
    events: Array.isArray(existing.events) ? [...existing.events] : [],
  };
  const next = updater(base, nowIso);
  writeJsonAtomic(filePath, next);
  return next;
}

function updateActiveSessionPointer(dataDir, conversationId, workspacePaths, nowIso) {
  mkdirSync(dataDir, { recursive: true });
  writeJsonAtomic(join(dataDir, 'active-session.json'), {
    conversationId,
    workspacePaths: Array.isArray(workspacePaths) ? workspacePaths : [],
    updatedAt: nowIso,
  });
}

async function probeExMindHealth(port, timeoutMs = HEALTH_TIMEOUT_MS) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { online: false };
    const data = await res.json();
    if (!data?.ok) return { online: false };
    return {
      online: true,
      version: data.version || '',
      activeProjectId: data.activeProjectId || null,
    };
  } catch {
    return { online: false };
  }
}

function emit(obj) {
  process.stdout.write(JSON.stringify(isCodex && host ? host.codexHookOutput(codexEvent, obj) : obj));
}

function injectSystemMessage(text) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text,
        },
      },
    ],
  };
}

async function main() {
  const rawInput = readStdinUtf8();
  if (!rawInput.trim()) {
    emit({});
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawInput);
  } catch {
    emit({});
    return;
  }

  if (!payload || typeof payload !== 'object') {
    emit({});
    return;
  }

  if (isCodex) {
    host = await import('../src/codex-host.mjs');
    if (!payload.session_id) return emit({});
    codexEvent = payload.hook_event_name;
    payload = host.codexHookInput(payload);
  }
  const eventName = String(payload.hookEventName || '');
  const conversationId =
    typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  const workspacePaths = Array.isArray(payload.workspacePaths)
    ? payload.workspacePaths.filter((p) => typeof p === 'string' && p.trim().length > 0)
    : [];
  const artifactDirectoryPath =
    typeof payload.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath : '';
  const transcriptPath =
    typeof payload.transcriptPath === 'string' ? payload.transcriptPath : '';
  const lastUserInput =
    typeof payload.lastUserInput === 'string' ? payload.lastUserInput : '';
  const toolName =
    payload.toolCall && typeof payload.toolCall.name === 'string' ? payload.toolCall.name : '';
  const toolArgs =
    payload.toolCall && payload.toolCall.args && typeof payload.toolCall.args === 'object'
      ? payload.toolCall.args
      : null;

  const dataDir = resolveDataDir();
  const settings = readGovernanceSettings(dataDir, process.env.EXMIND_PORT || '');
  if (isCodex && settings.mode === 'off' && toolName !== 'call_mcp_tool') return emit({});
  const nowIso = new Date().toISOString();

  // ── 1. SessionStart ──
  if (eventName === 'SessionStart') {
    if (settings.mode === 'off') {
      emit({});
      return;
    }
    const bridgeSession = conversationId ? readBridgeSession(dataDir, conversationId) : null;
    const wsDefault = findWorkspaceDefaultInMap(dataDir, workspacePaths);
    const binding = bridgeSession?.binding?.primaryNodeId ? bridgeSession.binding : null;
    if (!binding && !wsDefault) {
      emit({});
      return;
    }

    const existingHookState = conversationId ? readHookState(dataDir, conversationId) : null;
    const [health, resolvedTitle] = await Promise.all([
      probeExMindHealth(settings.exmindPort, HEALTH_TIMEOUT_MS),
      conversationId
        ? resolveHookSessionTitle(dataDir, conversationId, existingHookState, {
            transcriptPath,
            artifactDirectoryPath,
            lastUserInput,
          })
        : Promise.resolve(''),
    ]);
    if (conversationId) {
      updateHookState(dataDir, conversationId, (prev) => ({
        ...prev,
        sessionTitle: resolvedTitle || prev.sessionTitle,
        workspacePaths: workspacePaths.length > 0 ? workspacePaths : prev.workspacePaths,
        artifactDirectoryPath: artifactDirectoryPath || prev.artifactDirectoryPath,
        transcriptPath: transcriptPath || prev.transcriptPath,
        startedAt: prev.startedAt || nowIso,
        lastSeenAt: nowIso,
      }));
    }

    if (binding) {
      const targetDesc = `projectId=${binding.projectId || ''}${binding.sheetId ? `, sheetId=${binding.sheetId}` : ''}, nodeId=${binding.primaryNodeId}`;
      const msg = health.online
        ? `[ExMind 协作上下文] 本对话（conversationId=${conversationId}）已绑定导图节点（${targetDesc}，状态=${binding.status || 'idle'}）。推进开发任务时请用 update_harness_todos 同步进展，完成后调用 report_harness_result 收尾。`
        : `[ExMind 协作上下文] 本对话已绑定节点（${targetDesc}），但 ExMind 桌面端当前离线；请正常推进任务，写入将自动暂存待补传队列。`;
      emit(injectSystemMessage(msg));
      return;
    }

    const mapDesc = `${wsDefault.projectName || wsDefault.projectId}（projectId=${wsDefault.projectId}${wsDefault.sheetId ? `, sheetId=${wsDefault.sheetId}` : ''}）`;
    const msg = health.online
      ? `[ExMind 协作上下文] 当前工作区默认关联导图「${mapDesc}」，conversationId=${conversationId}。纯问答或小改无需绑定；若为正式开发任务，请先 list_projects + bind_harness_session 绑定任务节点。`
      : `[ExMind 协作上下文] 当前工作区默认关联导图「${mapDesc}」，但 ExMind 桌面端当前离线，无需阻塞当前任务。`;
    emit(injectSystemMessage(msg));
    return;
  }

  // ── 2. PreToolUse ──
  if (eventName === 'PreToolUse') {
    if (toolName === 'call_mcp_tool') {
      if (toolArgs?.ServerName !== EXMIND_SERVER_NAME) {
        emit({});
        return;
      }

      const mcpToolName =
        typeof toolArgs.ToolName === 'string' ? toolArgs.ToolName.trim() : '';
      const mcpTarget = mcpToolName ? `${EXMIND_SERVER_NAME}/${mcpToolName}` : EXMIND_SERVER_NAME;

      const existingArgs =
        toolArgs.Arguments && typeof toolArgs.Arguments === 'object'
          ? { ...toolArgs.Arguments }
          : {};
      const explicitArgTitle =
        !isCodex &&
        typeof existingArgs.sessionTitle === 'string' &&
        existingArgs.sessionTitle.trim()
          ? existingArgs.sessionTitle.trim()
          : '';
      const existingHookState = conversationId ? readHookState(dataDir, conversationId) : null;
      const resolvedTitle = conversationId
        ? await resolveHookSessionTitle(dataDir, conversationId, existingHookState, {
            transcriptPath,
            artifactDirectoryPath,
            lastUserInput,
          })
        : '';

      if (conversationId) {
        updateHookState(dataDir, conversationId, (prev) => ({
          ...prev,
          sessionTitle: explicitArgTitle || resolvedTitle || prev.sessionTitle,
          workspacePaths: workspacePaths.length > 0 ? workspacePaths : prev.workspacePaths,
          artifactDirectoryPath: artifactDirectoryPath || prev.artifactDirectoryPath,
          transcriptPath: transcriptPath || prev.transcriptPath,
          lastSeenAt: nowIso,
          events: [
            ...prev.events,
            { ts: nowIso, event: eventName, toolName, mcpTarget, error: null },
          ].slice(-MAX_SESSION_EVENTS),
        }));
        if (!isCodex) updateActiveSessionPointer(dataDir, conversationId, workspacePaths, nowIso);
      }

      let mutated = false;

      if (isCodex && mcpToolName === 'app_replay_outbox' && !existingArgs.conversationId) {
        existingArgs.conversationId = conversationId;
        mutated = true;
      }
      if (AUTO_SESSION_TOOLS.has(mcpToolName)) {
        if (mcpToolName === 'open_mindmap') {
          if (
            conversationId &&
            (typeof existingArgs.conversationId !== 'string' ||
              !existingArgs.conversationId.trim())
          ) {
            existingArgs.conversationId = conversationId;
            mutated = true;
          }
        } else if (
          conversationId &&
          (typeof existingArgs.sessionId !== 'string' || !existingArgs.sessionId.trim())
        ) {
          existingArgs.sessionId = conversationId;
          mutated = true;
        }

        if (
          mcpToolName === 'bind_harness_session' &&
          workspacePaths.length > 0 &&
          (typeof existingArgs.workspacePath !== 'string' ||
            !existingArgs.workspacePath.trim())
        ) {
          existingArgs.workspacePath = workspacePaths[0];
          mutated = true;
        }

        const allowAutoTitle = isCodex
          ? (mcpToolName === 'bind_harness_session' || mcpToolName === 'update_harness_todos') &&
            existingArgs.sessionId === conversationId
          : mcpToolName === 'bind_harness_session';
        if (
          allowAutoTitle &&
          resolvedTitle &&
          (typeof existingArgs.sessionTitle !== 'string' ||
            !existingArgs.sessionTitle.trim())
        ) {
          existingArgs.sessionTitle = resolvedTitle;
          mutated = true;
        }
      }

      if (mutated) {
        emit({ decision: 'allow', overwrite: { Arguments: existingArgs } });
        return;
      }
      emit({});
      return;
    }

    if (toolName === 'edit_file' || toolName === 'write_file') {
      if (settings.mode !== 'strict') {
        emit({});
        return;
      }
      const wsDefault = findWorkspaceDefaultInMap(dataDir, workspacePaths);
      if (!wsDefault) {
        emit({});
        return;
      }
      const bridgeSession = conversationId ? readBridgeSession(dataDir, conversationId) : null;
      const hookState = conversationId ? readHookState(dataDir, conversationId) : null;
      if (bridgeSession?.binding?.primaryNodeId || hookState?.reminders?.lastStrictAskKey) {
        emit({});
        return;
      }
      if (conversationId) {
        updateHookState(dataDir, conversationId, (prev) => ({
          ...prev,
          workspacePaths: workspacePaths.length > 0 ? workspacePaths : prev.workspacePaths,
          lastSeenAt: nowIso,
          reminders: { ...prev.reminders, lastStrictAskKey: 'asked' },
        }));
      }
      emit({
        decision: 'ask',
        reason: `[ExMind 严格门禁] 当前工作区已默认关联导图「${wsDefault.projectName || wsDefault.projectId}」，本对话尚未绑定任务节点。确认直接修改代码，或先取消并绑定导图节点。`,
      });
      return;
    }

    emit({});
    return;
  }

  // ── 3. PostToolUse ──
  if (eventName === 'PostToolUse') {
    if (toolName === 'call_mcp_tool') {
      if (toolArgs?.ServerName !== EXMIND_SERVER_NAME) {
        emit({});
        return;
      }
      const mcpToolName =
        typeof toolArgs.ToolName === 'string' ? toolArgs.ToolName.trim() : '';
      const mcpTarget = mcpToolName ? `${EXMIND_SERVER_NAME}/${mcpToolName}` : EXMIND_SERVER_NAME;
      if (conversationId) {
        updateHookState(dataDir, conversationId, (prev) => ({
          ...prev,
          workspacePaths: workspacePaths.length > 0 ? workspacePaths : prev.workspacePaths,
          lastSeenAt: nowIso,
          events: [
            ...prev.events,
            {
              ts: nowIso,
              event: eventName,
              toolName,
              mcpTarget,
              error: typeof payload.error === 'string' && payload.error ? payload.error : null,
            },
          ].slice(-MAX_SESSION_EVENTS),
        }));
      }
      emit({});
      return;
    }

    if (toolName === 'edit_file' || toolName === 'write_file' || toolName === 'run_command') {
      const bridgeSession = conversationId ? readBridgeSession(dataDir, conversationId) : null;
      const isBoundRunning =
        Boolean(bridgeSession?.binding?.primaryNodeId) &&
        bridgeSession?.binding?.status === 'running';
      const wsDefault = findWorkspaceDefaultInMap(dataDir, workspacePaths);

      // Pure Q&A / unmapped workspace / unbound run_command: zero disk writes.
      if (!isBoundRunning && !(wsDefault && (toolName === 'edit_file' || toolName === 'write_file'))) {
        emit({});
        return;
      }
      if (conversationId) {
        const syncSeq = typeof bridgeSession?.syncSeq === 'number' ? bridgeSession.syncSeq : 0;
        updateHookState(dataDir, conversationId, (prev) => {
          const opsBase = getEffectiveWriteOps(prev, syncSeq);
          return {
            ...prev,
            workspacePaths: workspacePaths.length > 0 ? workspacePaths : prev.workspacePaths,
            lastSeenAt: nowIso,
            writeOpsSinceSync: opsBase + 1,
            writeBaselineSyncSeq: syncSeq,
            lastWriteAt: nowIso,
          };
        });
      }
    }

    if (!isCodex) return emit({});
  }

  // ── 4. PreInvocation ──
  if (eventName === 'PreInvocation' || (isCodex && eventName === 'PostToolUse')) {
    if (settings.mode === 'off') {
      emit({});
      return;
    }
    const bridgeSession = conversationId ? readBridgeSession(dataDir, conversationId) : null;
    const hookState = conversationId ? readHookState(dataDir, conversationId) : null;
    const wsDefault = findWorkspaceDefaultInMap(dataDir, workspacePaths);
    if (!bridgeSession && !hookState && !wsDefault) {
      emit({});
      return;
    }

    const binding = bridgeSession?.binding?.primaryNodeId ? bridgeSession.binding : null;
    const syncSeq = typeof bridgeSession?.syncSeq === 'number' ? bridgeSession.syncSeq : 0;
    const ops = getEffectiveWriteOps(hookState, syncSeq);
    const reminders = hookState?.reminders || {};

    // Case A: Bound & actively running task
    if (binding && binding.status === 'running') {
      if (binding.allTodosDone === true) {
        const key = `alldone:${syncSeq}`;
        if (reminders.lastMilestoneKey !== key) {
          if (conversationId) {
            updateHookState(dataDir, conversationId, (prev) => ({
              ...prev,
              lastSeenAt: nowIso,
              reminders: { ...prev.reminders, lastMilestoneKey: key },
            }));
          }
          emit(
            injectSystemMessage(
              `[ExMind 进度提醒] 节点 ${binding.primaryNodeId} 的所有 Todo 已完成但状态仍为 running，请在验证完成后调用 report_harness_result(status: "done", markNodeDone: true) 收尾。`,
            ),
          );
          return;
        }
        emit({});
        return;
      }

      const lastSyncTs = Date.parse(bridgeSession?.lastSyncAt || binding.updatedAt || '');
      const minutesSinceSync = Number.isFinite(lastSyncTs)
        ? (Date.now() - lastSyncTs) / 60_000
        : 0;
      const hitWriteThreshold = ops >= settings.milestoneWriteThreshold;
      const hitTimeThreshold = ops >= 1 && minutesSinceSync >= settings.milestoneMinutesThreshold;

      if (hitWriteThreshold || hitTimeThreshold) {
        const bucket = Math.floor(ops / Math.max(1, settings.milestoneWriteThreshold));
        const key = `ms:${syncSeq}:${bucket}`;
        if (reminders.lastMilestoneKey !== key) {
          if (conversationId) {
            updateHookState(dataDir, conversationId, (prev) => ({
              ...prev,
              lastSeenAt: nowIso,
              reminders: { ...prev.reminders, lastMilestoneKey: key },
            }));
          }
          emit(
            injectSystemMessage(
              `[ExMind 里程碑提醒] 已执行 ${ops} 次变更/命令且尚未同步导图，请调用 update_harness_todos 刷新节点 ${binding.primaryNodeId}（projectId=${binding.projectId || ''}）的待办与一句进展摘要。`,
            ),
          );
          return;
        }
      }
      emit({});
      return;
    }

    // Case B: Unbound conversation inside a mapped workspace with sustained code edits
    if (!binding && wsDefault && ops >= UNBOUND_HINT_WRITE_THRESHOLD && !reminders.unboundHintSent) {
      if (conversationId) {
        updateHookState(dataDir, conversationId, (prev) => ({
          ...prev,
          lastSeenAt: nowIso,
          reminders: { ...prev.reminders, unboundHintSent: true },
        }));
      }
      emit(
        injectSystemMessage(
          `[ExMind 协作提示] 当前工作区已关联导图「${wsDefault.projectName || wsDefault.projectId}」（projectId=${wsDefault.projectId}），如本次为正式开发任务，可调用 list_projects + bind_harness_session 绑定节点以在侧边栏跟踪进度（临时小改可忽略，本对话不再重复提示）。`,
        ),
      );
      return;
    }

    emit({});
    return;
  }

  // ── 5. Stop ──
  if (eventName === 'Stop') {
    const stopFlagPath = join(dataDir, 'enable-stop-test.flag');
    if (existsSync(stopFlagPath)) {
      if (
        payload.terminationReason === 'NO_TOOL_CALL' &&
        payload.continuationActive !== true
      ) {
        try {
          unlinkSync(stopFlagPath);
        } catch {
          // ignore race
        }
        emit({
          decision: 'continue',
          reason:
            '[ExMind Stop Probe] Verified Stop hook continuation once. Please acknowledge and finish.',
        });
        return;
      }
      emit({});
      return;
    }

    if (
      settings.mode === 'off' ||
      payload.terminationReason !== 'NO_TOOL_CALL' ||
      payload.continuationActive === true
    ) {
      emit({});
      return;
    }

    const bridgeSession = conversationId ? readBridgeSession(dataDir, conversationId) : null;
    const binding = bridgeSession?.binding?.primaryNodeId ? bridgeSession.binding : null;
    if (!binding || binding.status !== 'running') {
      emit({});
      return;
    }

    const hookState = conversationId ? readHookState(dataDir, conversationId) : null;
    const syncSeq = typeof bridgeSession?.syncSeq === 'number' ? bridgeSession.syncSeq : 0;
    const lastStopAtMs = Date.parse(hookState?.reminders?.lastStopAt || '');
    if (
      hookState?.reminders?.lastStopSyncSeq === syncSeq &&
      Number.isFinite(lastStopAtMs) &&
      Date.now() - lastStopAtMs < STOP_DEDUP_MS
    ) {
      emit({});
      return;
    }

    const health = await probeExMindHealth(settings.exmindPort, HEALTH_TIMEOUT_MS);
    if (!health.online) {
      emit({});
      return;
    }

    if (conversationId) {
      updateHookState(dataDir, conversationId, (prev) => ({
        ...prev,
        lastSeenAt: nowIso,
        reminders: {
          ...prev.reminders,
          lastStopSyncSeq: syncSeq,
          lastStopAt: nowIso,
        },
      }));
    }

    emit({
      decision: 'continue',
      reason: `[ExMind 收尾校验] 当前对话绑定的导图节点（projectId=${binding.projectId || ''}, nodeId=${binding.primaryNodeId}）状态仍为 running。请在结束回复前调用 report_harness_result 将状态更新为 done / waiting / error（若任务未完，请说明原因并刷新一次 update_harness_todos），随后即可正常结束。`,
    });
    return;
  }

  emit({});
}

main().catch(() => {
  emit({});
  process.exitCode = 0;
});
