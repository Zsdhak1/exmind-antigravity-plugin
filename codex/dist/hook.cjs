#!/usr/bin/env node
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/codex-host.mjs
var codex_host_exports = {};
__export(codex_host_exports, {
  codexDataDir: () => codexDataDir,
  codexHookInput: () => codexHookInput,
  codexHookOutput: () => codexHookOutput,
  outlineText: () => outlineText
});
function codexDataDir() {
  return process.env.EXMIND_CODEX_DATA || (0, import_node_path3.join)(process.env.CODEX_HOME || (0, import_node_path3.join)((0, import_node_os2.homedir)(), ".codex"), "exmind");
}
function codexHookInput(input) {
  const tool = input.tool_name || "";
  const mcp = /^mcp__exmind__(\w+)$/.exec(tool);
  const event = input.hook_event_name;
  return {
    conversationId: input.session_id,
    workspacePaths: input.cwd ? [input.cwd] : [],
    transcriptPath: input.transcript_path,
    hookEventName: event === "UserPromptSubmit" ? "PreInvocation" : event,
    toolCall: mcp ? { name: "call_mcp_tool", args: {
      ServerName: "exmind_bridge",
      ToolName: mcp[1],
      Arguments: input.tool_input
    } } : { name: tool === "apply_patch" ? "edit_file" : tool === "Bash" ? "run_command" : "" },
    terminationReason: "NO_TOOL_CALL",
    continuationActive: Boolean(input.stop_hook_active)
  };
}
function codexHookOutput(hookEventName, result) {
  const message = result.injectSteps?.[0]?.systemMessage?.systemMessage;
  if (message) return { hookSpecificOutput: { hookEventName, additionalContext: message } };
  if (result.decision === "continue") return { decision: "block", reason: result.reason };
  if (result.decision === "ask") return { hookSpecificOutput: {
    hookEventName,
    permissionDecision: "deny",
    permissionDecisionReason: "\u5F53\u524D\u5DE5\u4F5C\u533A\u5173\u8054\u4E86 ExMind\uFF0C\u4F46\u672C\u4F1A\u8BDD\u672A\u7ED1\u5B9A\u3002\u8BF7\u5148\u7ED1\u5B9A\u4EFB\u52A1\uFF0C\u6216\u5411\u7528\u6237\u786E\u8BA4\u8DF3\u8FC7\u7ED1\u5B9A\u540E\u518D\u91CD\u8BD5\u3002\u672C\u4F1A\u8BDD\u53EA\u62E6\u622A\u4E00\u6B21\u3002"
  } };
  if (result.overwrite) return { hookSpecificOutput: {
    hookEventName,
    permissionDecision: "allow",
    updatedInput: result.overwrite.Arguments
  } };
  return {};
}
function outlineText(view) {
  const nodes = view.snapshot?.nodes;
  if (!nodes?.length) return JSON.stringify(view);
  const lines = nodes.map((n) => {
    const check = n.isTask ? n.isDone ? "[x] " : "[ ] " : "";
    const indent = "  ".repeat(Math.max(0, Math.min(20, Number(n.depth) || 0)));
    return indent + "- " + check + n.title + " (" + n.id + ")" + (n.harness?.status ? " \xB7 " + n.harness.status : "");
  });
  return [
    JSON.stringify({
      connection: view.connectionState,
      projectId: view.snapshot.projectId,
      sheetId: view.snapshot.sheetId,
      conversationId: view.conversationId,
      binding: view.binding,
      outboxCount: view.outboxCount,
      truncated: view.snapshot.nodesTruncated,
      focusNodeId: view.focusNodeId
    }),
    ...lines
  ].join("\n");
}
var import_node_os2, import_node_path3;
var init_codex_host = __esm({
  "src/codex-host.mjs"() {
    import_node_os2 = require("node:os");
    import_node_path3 = require("node:path");
  }
});

// hooks/exmind-hook.mjs
var import_node_fs3 = require("node:fs");
var import_node_os3 = require("node:os");
var import_node_path4 = require("node:path");

// src/codex-title.mjs
var import_node_fs = require("node:fs");
var import_node_os = require("node:os");
var import_node_path = require("node:path");
function normalizeTitle(value, limit = 60) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text.length > limit ? text.slice(0, limit - 1) + "\u2026" : text;
}
function extractTitleFromTranscript({ transcriptPath }) {
  if (!transcriptPath) return "";
  let fd;
  try {
    fd = (0, import_node_fs.openSync)(transcriptPath, "r");
    const buffer = Buffer.alloc(256 * 1024);
    const size = (0, import_node_fs.readSync)(fd, buffer);
    for (const line of buffer.toString("utf8", 0, size).split("\n")) {
      if (!line.includes("user_message")) continue;
      const { type, payload } = JSON.parse(line);
      if (type === "event_msg" && payload?.type === "user_message" && payload.message) {
        return normalizeTitle(payload.message, 36);
      }
    }
  } catch {
  } finally {
    if (fd !== void 0) (0, import_node_fs.closeSync)(fd);
  }
  return "";
}
var indexCache;
function fetchConversationTitle(id) {
  if (!id) return "";
  const path = (0, import_node_path.join)(process.env.CODEX_HOME || (0, import_node_path.join)((0, import_node_os.homedir)(), ".codex"), "session_index.jsonl");
  try {
    const { size, mtimeMs } = (0, import_node_fs.statSync)(path);
    if (indexCache?.path !== path || indexCache.size !== size || indexCache.mtimeMs !== mtimeMs) {
      const titles = /* @__PURE__ */ new Map();
      for (const line of (0, import_node_fs.readFileSync)(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          if (typeof row?.id === "string" && typeof row.thread_name === "string" && row.thread_name.trim()) {
            titles.set(row.id, row.thread_name.trim());
          }
        } catch {
        }
      }
      indexCache = { path, size, mtimeMs, titles };
    }
    return indexCache.titles.get(id) || "";
  } catch {
    return "";
  }
}

// src/shared-fs.mjs
var import_node_fs2 = require("node:fs");
var import_node_path2 = require("node:path");
var DEFAULT_GOVERNANCE_SETTINGS = {
  mode: "gentle",
  // 'gentle' | 'strict' | 'off'
  milestoneWriteThreshold: 4,
  milestoneMinutesThreshold: 5,
  exmindPort: 47831
};
var VALID_MODES = /* @__PURE__ */ new Set(["gentle", "strict", "off"]);
function sanitizeConversationId(conversationId) {
  return String(conversationId || "").trim().replace(/[^a-zA-Z0-9._-]/g, "_");
}
function normalizeWorkspacePath(rawPath) {
  return String(rawPath || "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}
function readJsonSafe(filePath, fallback) {
  try {
    if (!(0, import_node_fs2.existsSync)(filePath)) return fallback;
    const raw = (0, import_node_fs2.readFileSync)(filePath, "utf8");
    if (!raw.trim()) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}
function writeJsonAtomic(filePath, data) {
  const text = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`;
  (0, import_node_fs2.writeFileSync)(tmpPath, text, "utf8");
  try {
    (0, import_node_fs2.renameSync)(tmpPath, filePath);
  } catch {
    try {
      (0, import_node_fs2.unlinkSync)(tmpPath);
    } catch {
    }
    (0, import_node_fs2.writeFileSync)(filePath, text, "utf8");
  }
}
function readGovernanceSettings(dataDir, envPortRaw = "") {
  const raw = readJsonSafe((0, import_node_path2.join)(dataDir, "settings.json"), {}) || {};
  const envPort = Number.parseInt(String(envPortRaw || ""), 10);
  const rawPort = Number.isFinite(envPort) && envPort > 0 && envPort <= 65535 ? envPort : Number(raw.exmindPort);
  const writeTh = Number(raw.milestoneWriteThreshold);
  const minTh = Number(raw.milestoneMinutesThreshold);
  return {
    mode: VALID_MODES.has(raw.mode) ? raw.mode : DEFAULT_GOVERNANCE_SETTINGS.mode,
    milestoneWriteThreshold: Number.isFinite(writeTh) && writeTh >= 1 && writeTh <= 50 ? Math.round(writeTh) : DEFAULT_GOVERNANCE_SETTINGS.milestoneWriteThreshold,
    milestoneMinutesThreshold: Number.isFinite(minTh) && minTh >= 1 && minTh <= 120 ? Math.round(minTh) : DEFAULT_GOVERNANCE_SETTINGS.milestoneMinutesThreshold,
    exmindPort: Number.isFinite(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? Math.round(rawPort) : DEFAULT_GOVERNANCE_SETTINGS.exmindPort
  };
}
function findWorkspaceDefaultInMap(dataDir, workspacePaths) {
  if (!Array.isArray(workspacePaths) || workspacePaths.length === 0) return null;
  const mapPath = (0, import_node_path2.join)(dataDir, "workspace-map.json");
  if (!(0, import_node_fs2.existsSync)(mapPath)) return null;
  const map = readJsonSafe(mapPath, {});
  if (!map || typeof map !== "object") return null;
  for (const ws of workspacePaths) {
    const key = normalizeWorkspacePath(ws);
    if (!key) continue;
    const entry = map[key];
    if (entry && typeof entry === "object" && entry.projectId) {
      return entry;
    }
  }
  return null;
}

// hooks/exmind-hook.mjs
var isCodex = true;
var host;
var codexEvent;
var MAX_SESSION_EVENTS = 60;
var EXMIND_SERVER_NAME = "exmind_bridge";
var HEALTH_TIMEOUT_MS = 300;
var STOP_DEDUP_MS = 6e4;
var UNBOUND_HINT_WRITE_THRESHOLD = 3;
var AUTO_SESSION_TOOLS = /* @__PURE__ */ new Set([
  "bind_harness_session",
  "update_harness_todos",
  "report_harness_result",
  "unbind_harness_session",
  "find_binding_by_session",
  "open_mindmap"
]);
function readStdinUtf8() {
  try {
    return (0, import_node_fs3.readFileSync)(0, "utf8");
  } catch {
    return "";
  }
}
function resolveDataDir() {
  if (isCodex) return host.codexDataDir();
  const raw = (process.env.PLUGIN_DATA || "").trim();
  if (raw) return raw;
  return (0, import_node_path4.join)((0, import_node_os3.tmpdir)(), "exmind-antigravity");
}
function readBridgeSession(dataDir, conversationId) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return null;
  const filePath = (0, import_node_path4.join)(dataDir, "sessions", `${safeId}.json`);
  if (!(0, import_node_fs3.existsSync)(filePath)) return null;
  return readJsonSafe(filePath, null);
}
function readHookState(dataDir, conversationId) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return null;
  const filePath = (0, import_node_path4.join)(dataDir, "hook-state", `${safeId}.json`);
  if (!(0, import_node_fs3.existsSync)(filePath)) return null;
  return readJsonSafe(filePath, null);
}
async function resolveHookSessionTitle(dataDir, conversationId, existingHookState, { transcriptPath = "", artifactDirectoryPath = "", lastUserInput = "" } = {}) {
  const existing = typeof existingHookState?.sessionTitle === "string" ? existingHookState.sessionTitle.trim() : "";
  if (existing && !isCodex) return existing;
  const fromApi = await fetchConversationTitle(conversationId, { timeoutMs: 400 });
  if (fromApi) return fromApi;
  if (existing) return existing;
  const fromTranscript = extractTitleFromTranscript({
    transcriptPath: transcriptPath || existingHookState?.transcriptPath || "",
    artifactDirectoryPath: artifactDirectoryPath || existingHookState?.artifactDirectoryPath || "",
    dataDir,
    conversationId
  });
  if (fromTranscript) return fromTranscript;
  return normalizeTitle(lastUserInput, 36);
}
function getEffectiveWriteOps(hookState, syncSeq) {
  if (!hookState) return 0;
  const baseline = typeof hookState.writeBaselineSyncSeq === "number" ? hookState.writeBaselineSyncSeq : 0;
  if (syncSeq > baseline) return 0;
  return typeof hookState.writeOpsSinceSync === "number" ? hookState.writeOpsSinceSync : 0;
}
function updateHookState(dataDir, conversationId, updater) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return null;
  const hookDir = (0, import_node_path4.join)(dataDir, "hook-state");
  (0, import_node_fs3.mkdirSync)(hookDir, { recursive: true });
  const filePath = (0, import_node_path4.join)(hookDir, `${safeId}.json`);
  const existing = readJsonSafe(filePath, {}) || {};
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const base = {
    conversationId,
    sessionTitle: typeof existing.sessionTitle === "string" ? existing.sessionTitle : "",
    workspacePaths: Array.isArray(existing.workspacePaths) ? existing.workspacePaths : [],
    artifactDirectoryPath: typeof existing.artifactDirectoryPath === "string" ? existing.artifactDirectoryPath : "",
    transcriptPath: typeof existing.transcriptPath === "string" ? existing.transcriptPath : "",
    startedAt: typeof existing.startedAt === "string" ? existing.startedAt : nowIso,
    lastSeenAt: typeof existing.lastSeenAt === "string" ? existing.lastSeenAt : nowIso,
    writeOpsSinceSync: typeof existing.writeOpsSinceSync === "number" ? existing.writeOpsSinceSync : 0,
    writeBaselineSyncSeq: typeof existing.writeBaselineSyncSeq === "number" ? existing.writeBaselineSyncSeq : 0,
    lastWriteAt: typeof existing.lastWriteAt === "string" ? existing.lastWriteAt : null,
    reminders: existing.reminders && typeof existing.reminders === "object" ? { ...existing.reminders } : {},
    events: Array.isArray(existing.events) ? [...existing.events] : []
  };
  const next = updater(base, nowIso);
  writeJsonAtomic(filePath, next);
  return next;
}
function updateActiveSessionPointer(dataDir, conversationId, workspacePaths, nowIso) {
  (0, import_node_fs3.mkdirSync)(dataDir, { recursive: true });
  writeJsonAtomic((0, import_node_path4.join)(dataDir, "active-session.json"), {
    conversationId,
    workspacePaths: Array.isArray(workspacePaths) ? workspacePaths : [],
    updatedAt: nowIso
  });
}
async function probeExMindHealth(port, timeoutMs = HEALTH_TIMEOUT_MS) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return { online: false };
    const data = await res.json();
    if (!data?.ok) return { online: false };
    return {
      online: true,
      version: data.version || "",
      activeProjectId: data.activeProjectId || null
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
          systemMessage: text
        }
      }
    ]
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
  if (!payload || typeof payload !== "object") {
    emit({});
    return;
  }
  if (isCodex) {
    host = await Promise.resolve().then(() => (init_codex_host(), codex_host_exports));
    if (!payload.session_id) return emit({});
    codexEvent = payload.hook_event_name;
    payload = host.codexHookInput(payload);
  }
  const eventName = String(payload.hookEventName || "");
  const conversationId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths.filter((p) => typeof p === "string" && p.trim().length > 0) : [];
  const artifactDirectoryPath = typeof payload.artifactDirectoryPath === "string" ? payload.artifactDirectoryPath : "";
  const transcriptPath = typeof payload.transcriptPath === "string" ? payload.transcriptPath : "";
  const lastUserInput = typeof payload.lastUserInput === "string" ? payload.lastUserInput : "";
  const toolName = payload.toolCall && typeof payload.toolCall.name === "string" ? payload.toolCall.name : "";
  const toolArgs = payload.toolCall && payload.toolCall.args && typeof payload.toolCall.args === "object" ? payload.toolCall.args : null;
  const dataDir = resolveDataDir();
  const settings = readGovernanceSettings(dataDir, process.env.EXMIND_PORT || "");
  if (isCodex && settings.mode === "off" && toolName !== "call_mcp_tool") return emit({});
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  if (eventName === "SessionStart") {
    if (settings.mode === "off") {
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
      conversationId ? resolveHookSessionTitle(dataDir, conversationId, existingHookState, {
        transcriptPath,
        artifactDirectoryPath,
        lastUserInput
      }) : Promise.resolve("")
    ]);
    if (conversationId) {
      updateHookState(dataDir, conversationId, (prev) => ({
        ...prev,
        sessionTitle: resolvedTitle || prev.sessionTitle,
        workspacePaths: workspacePaths.length > 0 ? workspacePaths : prev.workspacePaths,
        artifactDirectoryPath: artifactDirectoryPath || prev.artifactDirectoryPath,
        transcriptPath: transcriptPath || prev.transcriptPath,
        startedAt: prev.startedAt || nowIso,
        lastSeenAt: nowIso
      }));
    }
    if (binding) {
      const targetDesc = `projectId=${binding.projectId || ""}${binding.sheetId ? `, sheetId=${binding.sheetId}` : ""}, nodeId=${binding.primaryNodeId}`;
      const msg2 = health.online ? `[ExMind \u534F\u4F5C\u4E0A\u4E0B\u6587] \u672C\u5BF9\u8BDD\uFF08conversationId=${conversationId}\uFF09\u5DF2\u7ED1\u5B9A\u5BFC\u56FE\u8282\u70B9\uFF08${targetDesc}\uFF0C\u72B6\u6001=${binding.status || "idle"}\uFF09\u3002\u63A8\u8FDB\u5F00\u53D1\u4EFB\u52A1\u65F6\u8BF7\u7528 update_harness_todos \u540C\u6B65\u8FDB\u5C55\uFF0C\u5B8C\u6210\u540E\u8C03\u7528 report_harness_result \u6536\u5C3E\u3002` : `[ExMind \u534F\u4F5C\u4E0A\u4E0B\u6587] \u672C\u5BF9\u8BDD\u5DF2\u7ED1\u5B9A\u8282\u70B9\uFF08${targetDesc}\uFF09\uFF0C\u4F46 ExMind \u684C\u9762\u7AEF\u5F53\u524D\u79BB\u7EBF\uFF1B\u8BF7\u6B63\u5E38\u63A8\u8FDB\u4EFB\u52A1\uFF0C\u5199\u5165\u5C06\u81EA\u52A8\u6682\u5B58\u5F85\u8865\u4F20\u961F\u5217\u3002`;
      emit(injectSystemMessage(msg2));
      return;
    }
    const mapDesc = `${wsDefault.projectName || wsDefault.projectId}\uFF08projectId=${wsDefault.projectId}${wsDefault.sheetId ? `, sheetId=${wsDefault.sheetId}` : ""}\uFF09`;
    const msg = health.online ? `[ExMind \u534F\u4F5C\u4E0A\u4E0B\u6587] \u5F53\u524D\u5DE5\u4F5C\u533A\u9ED8\u8BA4\u5173\u8054\u5BFC\u56FE\u300C${mapDesc}\u300D\uFF0CconversationId=${conversationId}\u3002\u7EAF\u95EE\u7B54\u6216\u5C0F\u6539\u65E0\u9700\u7ED1\u5B9A\uFF1B\u82E5\u4E3A\u6B63\u5F0F\u5F00\u53D1\u4EFB\u52A1\uFF0C\u8BF7\u5148 list_projects + bind_harness_session \u7ED1\u5B9A\u4EFB\u52A1\u8282\u70B9\u3002` : `[ExMind \u534F\u4F5C\u4E0A\u4E0B\u6587] \u5F53\u524D\u5DE5\u4F5C\u533A\u9ED8\u8BA4\u5173\u8054\u5BFC\u56FE\u300C${mapDesc}\u300D\uFF0C\u4F46 ExMind \u684C\u9762\u7AEF\u5F53\u524D\u79BB\u7EBF\uFF0C\u65E0\u9700\u963B\u585E\u5F53\u524D\u4EFB\u52A1\u3002`;
    emit(injectSystemMessage(msg));
    return;
  }
  if (eventName === "PreToolUse") {
    if (toolName === "call_mcp_tool") {
      if (toolArgs?.ServerName !== EXMIND_SERVER_NAME) {
        emit({});
        return;
      }
      const mcpToolName = typeof toolArgs.ToolName === "string" ? toolArgs.ToolName.trim() : "";
      const mcpTarget = mcpToolName ? `${EXMIND_SERVER_NAME}/${mcpToolName}` : EXMIND_SERVER_NAME;
      const existingArgs = toolArgs.Arguments && typeof toolArgs.Arguments === "object" ? { ...toolArgs.Arguments } : {};
      const explicitArgTitle = !isCodex && typeof existingArgs.sessionTitle === "string" && existingArgs.sessionTitle.trim() ? existingArgs.sessionTitle.trim() : "";
      const existingHookState = conversationId ? readHookState(dataDir, conversationId) : null;
      const resolvedTitle = conversationId ? await resolveHookSessionTitle(dataDir, conversationId, existingHookState, {
        transcriptPath,
        artifactDirectoryPath,
        lastUserInput
      }) : "";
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
            { ts: nowIso, event: eventName, toolName, mcpTarget, error: null }
          ].slice(-MAX_SESSION_EVENTS)
        }));
        if (!isCodex) updateActiveSessionPointer(dataDir, conversationId, workspacePaths, nowIso);
      }
      let mutated = false;
      if (isCodex && mcpToolName === "app_replay_outbox" && !existingArgs.conversationId) {
        existingArgs.conversationId = conversationId;
        mutated = true;
      }
      if (AUTO_SESSION_TOOLS.has(mcpToolName)) {
        if (mcpToolName === "open_mindmap") {
          if (conversationId && (typeof existingArgs.conversationId !== "string" || !existingArgs.conversationId.trim())) {
            existingArgs.conversationId = conversationId;
            mutated = true;
          }
        } else if (conversationId && (typeof existingArgs.sessionId !== "string" || !existingArgs.sessionId.trim())) {
          existingArgs.sessionId = conversationId;
          mutated = true;
        }
        if (mcpToolName === "bind_harness_session" && workspacePaths.length > 0 && (typeof existingArgs.workspacePath !== "string" || !existingArgs.workspacePath.trim())) {
          existingArgs.workspacePath = workspacePaths[0];
          mutated = true;
        }
        const allowAutoTitle = isCodex ? (mcpToolName === "bind_harness_session" || mcpToolName === "update_harness_todos") && existingArgs.sessionId === conversationId : mcpToolName === "bind_harness_session";
        if (allowAutoTitle && resolvedTitle && (typeof existingArgs.sessionTitle !== "string" || !existingArgs.sessionTitle.trim())) {
          existingArgs.sessionTitle = resolvedTitle;
          mutated = true;
        }
      }
      if (mutated) {
        emit({ decision: "allow", overwrite: { Arguments: existingArgs } });
        return;
      }
      emit({});
      return;
    }
    if (toolName === "edit_file" || toolName === "write_file") {
      if (settings.mode !== "strict") {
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
          reminders: { ...prev.reminders, lastStrictAskKey: "asked" }
        }));
      }
      emit({
        decision: "ask",
        reason: `[ExMind \u4E25\u683C\u95E8\u7981] \u5F53\u524D\u5DE5\u4F5C\u533A\u5DF2\u9ED8\u8BA4\u5173\u8054\u5BFC\u56FE\u300C${wsDefault.projectName || wsDefault.projectId}\u300D\uFF0C\u672C\u5BF9\u8BDD\u5C1A\u672A\u7ED1\u5B9A\u4EFB\u52A1\u8282\u70B9\u3002\u786E\u8BA4\u76F4\u63A5\u4FEE\u6539\u4EE3\u7801\uFF0C\u6216\u5148\u53D6\u6D88\u5E76\u7ED1\u5B9A\u5BFC\u56FE\u8282\u70B9\u3002`
      });
      return;
    }
    emit({});
    return;
  }
  if (eventName === "PostToolUse") {
    if (toolName === "call_mcp_tool") {
      if (toolArgs?.ServerName !== EXMIND_SERVER_NAME) {
        emit({});
        return;
      }
      const mcpToolName = typeof toolArgs.ToolName === "string" ? toolArgs.ToolName.trim() : "";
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
              error: typeof payload.error === "string" && payload.error ? payload.error : null
            }
          ].slice(-MAX_SESSION_EVENTS)
        }));
      }
      emit({});
      return;
    }
    if (toolName === "edit_file" || toolName === "write_file" || toolName === "run_command") {
      const bridgeSession = conversationId ? readBridgeSession(dataDir, conversationId) : null;
      const isBoundRunning = Boolean(bridgeSession?.binding?.primaryNodeId) && bridgeSession?.binding?.status === "running";
      const wsDefault = findWorkspaceDefaultInMap(dataDir, workspacePaths);
      if (!isBoundRunning && !(wsDefault && (toolName === "edit_file" || toolName === "write_file"))) {
        emit({});
        return;
      }
      if (conversationId) {
        const syncSeq = typeof bridgeSession?.syncSeq === "number" ? bridgeSession.syncSeq : 0;
        updateHookState(dataDir, conversationId, (prev) => {
          const opsBase = getEffectiveWriteOps(prev, syncSeq);
          return {
            ...prev,
            workspacePaths: workspacePaths.length > 0 ? workspacePaths : prev.workspacePaths,
            lastSeenAt: nowIso,
            writeOpsSinceSync: opsBase + 1,
            writeBaselineSyncSeq: syncSeq,
            lastWriteAt: nowIso
          };
        });
      }
    }
    if (!isCodex) return emit({});
  }
  if (eventName === "PreInvocation" || isCodex && eventName === "PostToolUse") {
    if (settings.mode === "off") {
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
    const syncSeq = typeof bridgeSession?.syncSeq === "number" ? bridgeSession.syncSeq : 0;
    const ops = getEffectiveWriteOps(hookState, syncSeq);
    const reminders = hookState?.reminders || {};
    if (binding && binding.status === "running") {
      if (binding.allTodosDone === true) {
        const key = `alldone:${syncSeq}`;
        if (reminders.lastMilestoneKey !== key) {
          if (conversationId) {
            updateHookState(dataDir, conversationId, (prev) => ({
              ...prev,
              lastSeenAt: nowIso,
              reminders: { ...prev.reminders, lastMilestoneKey: key }
            }));
          }
          emit(
            injectSystemMessage(
              `[ExMind \u8FDB\u5EA6\u63D0\u9192] \u8282\u70B9 ${binding.primaryNodeId} \u7684\u6240\u6709 Todo \u5DF2\u5B8C\u6210\u4F46\u72B6\u6001\u4ECD\u4E3A running\uFF0C\u8BF7\u5728\u9A8C\u8BC1\u5B8C\u6210\u540E\u8C03\u7528 report_harness_result(status: "done", markNodeDone: true) \u6536\u5C3E\u3002`
            )
          );
          return;
        }
        emit({});
        return;
      }
      const lastSyncTs = Date.parse(bridgeSession?.lastSyncAt || binding.updatedAt || "");
      const minutesSinceSync = Number.isFinite(lastSyncTs) ? (Date.now() - lastSyncTs) / 6e4 : 0;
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
              reminders: { ...prev.reminders, lastMilestoneKey: key }
            }));
          }
          emit(
            injectSystemMessage(
              `[ExMind \u91CC\u7A0B\u7891\u63D0\u9192] \u5DF2\u6267\u884C ${ops} \u6B21\u53D8\u66F4/\u547D\u4EE4\u4E14\u5C1A\u672A\u540C\u6B65\u5BFC\u56FE\uFF0C\u8BF7\u8C03\u7528 update_harness_todos \u5237\u65B0\u8282\u70B9 ${binding.primaryNodeId}\uFF08projectId=${binding.projectId || ""}\uFF09\u7684\u5F85\u529E\u4E0E\u4E00\u53E5\u8FDB\u5C55\u6458\u8981\u3002`
            )
          );
          return;
        }
      }
      emit({});
      return;
    }
    if (!binding && wsDefault && ops >= UNBOUND_HINT_WRITE_THRESHOLD && !reminders.unboundHintSent) {
      if (conversationId) {
        updateHookState(dataDir, conversationId, (prev) => ({
          ...prev,
          lastSeenAt: nowIso,
          reminders: { ...prev.reminders, unboundHintSent: true }
        }));
      }
      emit(
        injectSystemMessage(
          `[ExMind \u534F\u4F5C\u63D0\u793A] \u5F53\u524D\u5DE5\u4F5C\u533A\u5DF2\u5173\u8054\u5BFC\u56FE\u300C${wsDefault.projectName || wsDefault.projectId}\u300D\uFF08projectId=${wsDefault.projectId}\uFF09\uFF0C\u5982\u672C\u6B21\u4E3A\u6B63\u5F0F\u5F00\u53D1\u4EFB\u52A1\uFF0C\u53EF\u8C03\u7528 list_projects + bind_harness_session \u7ED1\u5B9A\u8282\u70B9\u4EE5\u5728\u4FA7\u8FB9\u680F\u8DDF\u8E2A\u8FDB\u5EA6\uFF08\u4E34\u65F6\u5C0F\u6539\u53EF\u5FFD\u7565\uFF0C\u672C\u5BF9\u8BDD\u4E0D\u518D\u91CD\u590D\u63D0\u793A\uFF09\u3002`
        )
      );
      return;
    }
    emit({});
    return;
  }
  if (eventName === "Stop") {
    const stopFlagPath = (0, import_node_path4.join)(dataDir, "enable-stop-test.flag");
    if ((0, import_node_fs3.existsSync)(stopFlagPath)) {
      if (payload.terminationReason === "NO_TOOL_CALL" && payload.continuationActive !== true) {
        try {
          (0, import_node_fs3.unlinkSync)(stopFlagPath);
        } catch {
        }
        emit({
          decision: "continue",
          reason: "[ExMind Stop Probe] Verified Stop hook continuation once. Please acknowledge and finish."
        });
        return;
      }
      emit({});
      return;
    }
    if (settings.mode === "off" || payload.terminationReason !== "NO_TOOL_CALL" || payload.continuationActive === true) {
      emit({});
      return;
    }
    const bridgeSession = conversationId ? readBridgeSession(dataDir, conversationId) : null;
    const binding = bridgeSession?.binding?.primaryNodeId ? bridgeSession.binding : null;
    if (!binding || binding.status !== "running") {
      emit({});
      return;
    }
    const hookState = conversationId ? readHookState(dataDir, conversationId) : null;
    const syncSeq = typeof bridgeSession?.syncSeq === "number" ? bridgeSession.syncSeq : 0;
    const lastStopAtMs = Date.parse(hookState?.reminders?.lastStopAt || "");
    if (hookState?.reminders?.lastStopSyncSeq === syncSeq && Number.isFinite(lastStopAtMs) && Date.now() - lastStopAtMs < STOP_DEDUP_MS) {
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
          lastStopAt: nowIso
        }
      }));
    }
    emit({
      decision: "continue",
      reason: `[ExMind \u6536\u5C3E\u6821\u9A8C] \u5F53\u524D\u5BF9\u8BDD\u7ED1\u5B9A\u7684\u5BFC\u56FE\u8282\u70B9\uFF08projectId=${binding.projectId || ""}, nodeId=${binding.primaryNodeId}\uFF09\u72B6\u6001\u4ECD\u4E3A running\u3002\u8BF7\u5728\u7ED3\u675F\u56DE\u590D\u524D\u8C03\u7528 report_harness_result \u5C06\u72B6\u6001\u66F4\u65B0\u4E3A done / waiting / error\uFF08\u82E5\u4EFB\u52A1\u672A\u5B8C\uFF0C\u8BF7\u8BF4\u660E\u539F\u56E0\u5E76\u5237\u65B0\u4E00\u6B21 update_harness_todos\uFF09\uFF0C\u968F\u540E\u5373\u53EF\u6B63\u5E38\u7ED3\u675F\u3002`
    });
    return;
  }
  emit({});
}
main().catch(() => {
  emit({});
  process.exitCode = 0;
});
