import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { createConversationTitleResolver } from './conversation-title.mjs';
import { createExMindClient, resolveDefaultExMindDataDir } from './exmind-client.mjs';
import { createStateStore } from './state-store.mjs';

import { codexDataDir, outlineText } from './codex-host.mjs';

const isCodex = typeof __EXMIND_CODEX__ !== 'undefined' && __EXMIND_CODEX__;
const PLUGIN_VERSION = isCodex ? '0.1.3' : '0.4.1';
const APP_URI = isCodex ? `ui://exmind/${PLUGIN_VERSION}/sidebar.html` : 'ui://exmind/sidebar.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';
const PREVIEW_NODE_LIMIT = 150;

function computeAllTodosDone(todos) {
  if (!Array.isArray(todos) || todos.length === 0) return false;
  return todos.every((item) => item && (item.isDone === true || item.status === 'done'));
}

function parseArgs(argv) {
  let dataDir = '';
  let exmindPort = Number.parseInt(process.env.EXMIND_PORT || '47831', 10);
  let exmindDataDir = resolveDefaultExMindDataDir();

  for (const arg of argv) {
    if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length).trim();
    } else if (arg.startsWith('--exmind-port=')) {
      const parsed = Number.parseInt(arg.slice('--exmind-port='.length).trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0 && parsed <= 65535) {
        exmindPort = parsed;
      }
    } else if (arg.startsWith('--exmind-data-dir=')) {
      exmindDataDir = arg.slice('--exmind-data-dir='.length).trim();
    }
  }

  if (!dataDir && isCodex) dataDir = codexDataDir();
  if (!dataDir) {
    dataDir = (process.env.PLUGIN_DATA || '').trim() || join(tmpdir(), 'exmind-antigravity');
  }
  if (!Number.isFinite(exmindPort) || exmindPort <= 0 || exmindPort > 65535) {
    exmindPort = 47831;
  }

  return { dataDir, exmindPort, exmindDataDir };
}

const { dataDir, exmindPort, exmindDataDir } = parseArgs(process.argv.slice(2));
const store = createStateStore(dataDir);
const exmind = createExMindClient({ port: exmindPort, exmindDataDir });
const titleResolver = createConversationTitleResolver({ dataDir });

async function resolveSessionTitleFor(conversationId, explicitTitle = '') {
  const cleanExplicit = typeof explicitTitle === 'string' ? explicitTitle.trim() : '';
  if (cleanExplicit && !isCodex) {
    titleResolver.seed(conversationId, cleanExplicit);
    return cleanExplicit;
  }
  if (!conversationId) return '';
  const session = store.getSessionState(conversationId);
  return await titleResolver.resolve(conversationId, cleanExplicit || session?.sessionTitle || '', {
    transcriptPath: session?.transcriptPath || '',
    artifactDirectoryPath: session?.artifactDirectoryPath || '',
  });
}

function readSidebarHtml() {
  const overridePath = (process.env.EXMIND_APP_HTML || '').trim();
  const htmlPath = overridePath || join(__dirname, 'ui', 'sidebar.html');
  return readFileSync(htmlPath, 'utf8');
}

function resolveConversationId(explicitId) {
  const clean = typeof explicitId === 'string' ? explicitId.trim() : '';
  if (clean) return clean;
  return isCodex ? '' : store.getActiveSession()?.conversationId || '';
}

function resolveTargetFromSession(args) {
  const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
  const session = sessionId ? store.getSessionState(sessionId) : null;
  const binding = session?.binding || null;
  return {
    ...args,
    ...(binding && !args.projectId && binding.projectId ? { projectId: binding.projectId } : {}),
    ...(binding && !args.sheetId && binding.sheetId ? { sheetId: binding.sheetId } : {}),
    ...(binding && !args.nodeId && binding.primaryNodeId ? { nodeId: binding.primaryNodeId } : {}),
  };
}

function persistSyncedBinding(sessionId, toolName, args, res, { syncAction = toolName, resetWriteCounter = true } = {}) {
  if (!sessionId) return null;
  if (toolName === 'unbind_harness_session') {
    store.clearSessionBinding(sessionId);
    return null;
  }
  if (
    toolName !== 'bind_harness_session' &&
    toolName !== 'update_harness_todos' &&
    toolName !== 'report_harness_result'
  ) {
    return null;
  }
  const allTodosDone = Array.isArray(res?.harness?.todos)
    ? computeAllTodosDone(res.harness.todos)
    : Array.isArray(args?.todos)
      ? computeAllTodosDone(args.todos)
      : undefined;
  return store.saveSessionBinding(sessionId, {
    projectId: res?.projectId || args?.projectId || null,
    sheetId: res?.sheetId || args?.sheetId || null,
    primaryNodeId: res?.nodeId || args?.nodeId || null,
    sessionTitle: res?.harness?.sessionTitle || args?.sessionTitle || undefined,
    status: res?.harness?.status || args?.status || null,
    summary: res?.harness?.summary || args?.summary || null,
    workspacePath: args?.workspacePath || undefined,
    ...(allTodosDone !== undefined ? { allTodosDone } : {}),
    resetWriteCounter,
    syncAction,
  });
}

async function resolveBindingContext({ conversationId, projectId, sheetId }) {
  const resolvedConvId = resolveConversationId(conversationId);
  const session = resolvedConvId ? store.getSessionState(resolvedConvId) : null;
  const workspacePath = session?.workspacePaths?.[0] || (isCodex ? '' : store.getActiveSession()?.workspacePaths?.[0]) || '';
  const wsDefault = workspacePath ? store.getWorkspaceDefault(workspacePath) : null;

  let bindingMode = 'preview_unbound';
  const binding = session?.binding || null;
  let targetProjectId = projectId || '';
  let targetSheetId = sheetId || '';

  if (binding?.projectId) {
    bindingMode = 'bound';
    if (!targetProjectId) targetProjectId = binding.projectId;
    if (!targetSheetId && binding.sheetId) targetSheetId = binding.sheetId;
  } else if (wsDefault?.projectId) {
    bindingMode = 'workspace_default';
    if (!targetProjectId) targetProjectId = wsDefault.projectId;
    if (!targetSheetId && wsDefault.sheetId) targetSheetId = wsDefault.sheetId;
  }

  const conversationTitle = resolvedConvId
    ? await resolveSessionTitleFor(resolvedConvId, session?.sessionTitle || '')
    : '';

  return {
    conversationId: resolvedConvId,
    conversationTitle,
    workspacePath,
    wsDefault,
    binding,
    bindingMode,
    targetProjectId,
    targetSheetId,
    isViewingBoundTarget:
      !binding?.projectId ||
      (targetProjectId === binding.projectId &&
        (!targetSheetId || !binding.sheetId || targetSheetId === binding.sheetId)),
  };
}

function makeBaseViewState(ctx, outbox, governance, overrides = {}) {
  return {
    pluginVersion: PLUGIN_VERSION,
    ts: new Date().toISOString(),
    connectionState: 'disconnected',
    capabilities: exmind.getCapabilities(),
    sseConnected: false,
    port: exmindPort,
    conversationId: ctx.conversationId,
    conversationTitle: ctx.conversationTitle || '',
    workspacePath: ctx.workspacePath,
    bindingMode: ctx.bindingMode,
    binding: ctx.binding,
    workspaceDefault: ctx.wsDefault,
    isViewingBoundTarget: ctx.isViewingBoundTarget,
    outboxCount: outbox.length,
    outbox,
    sessionsCount: store.listSessions().length,
    governance,
    ...overrides,
  };
}

async function buildViewState({ conversationId, projectId, sheetId, sinceRevision, truncateNodes = false } = {}) {
  const ctx = await resolveBindingContext({ conversationId, projectId, sheetId });
  const outbox = ctx.conversationId ? store.getOutbox(ctx.conversationId) : [];
  const governance = store.getGovernanceSettings();

  const [snapRes, liveProjects] = await Promise.all([
    exmind.getMapSnapshot({
      projectId: ctx.targetProjectId || undefined,
      sheetId: ctx.targetSheetId || undefined,
      sinceRevision,
    }),
    exmind.listProjectsLive(),
  ]);

  if (snapRes.ok && snapRes.notModified) {
    return makeBaseViewState(ctx, outbox, governance, {
      connectionState: 'online',
      notModified: true,
      revision: snapRes.revision,
      capabilities: snapRes.capabilities,
      sseConnected: exmind.isSseConnected(),
    });
  }

  if (snapRes.ok) {
    const projects =
      liveProjects.ok && Array.isArray(liveProjects.data?.projects)
        ? liveProjects.data.projects.map((p) => ({
            id: p.id,
            name: p.name,
            nodeCount: p.nodeCount ?? null,
            projectRevision: p.projectRevision ?? 1,
          }))
        : [];
    const nodes = Array.isArray(snapRes.nodes) ? snapRes.nodes : [];
    const finalNodes = truncateNodes ? nodes.slice(0, PREVIEW_NODE_LIMIT) : nodes;

    return makeBaseViewState(ctx, outbox, governance, {
      connectionState: 'online',
      legacyServer: Boolean(snapRes.legacyServer),
      capabilities: snapRes.capabilities,
      sseConnected: exmind.isSseConnected(),
      projects,
      snapshot: {
        ...snapRes,
        nodes: finalNodes,
        nodesTruncated: finalNodes.length < nodes.length,
      },
    });
  }

  if (snapRes.code !== 'EXMIND_OFFLINE') {
    return makeBaseViewState(ctx, outbox, governance, {
      connectionState: 'online',
      capabilities: snapRes.capabilities || exmind.getCapabilities(),
      sseConnected: exmind.isSseConnected(),
      error: snapRes.error,
      errorCode: snapRes.code,
      projects: [],
      snapshot: null,
    });
  }

  const diskProjects = exmind.readOfflineProjectList();
  const diskSnap = exmind.readOfflineSnapshot({
    projectId: ctx.targetProjectId || undefined,
    sheetId: ctx.targetSheetId || undefined,
  });

  if (diskSnap.ok) {
    const nodes = Array.isArray(diskSnap.nodes) ? diskSnap.nodes : [];
    const finalNodes = truncateNodes ? nodes.slice(0, PREVIEW_NODE_LIMIT) : nodes;
    return makeBaseViewState(ctx, outbox, governance, {
      connectionState: 'degraded_readonly',
      offlineReason: snapRes.error,
      projects: diskProjects,
      snapshot: {
        ...diskSnap,
        nodes: finalNodes,
        nodesTruncated: finalNodes.length < nodes.length,
      },
    });
  }

  return makeBaseViewState(ctx, outbox, governance, {
    connectionState: 'disconnected',
    offlineReason: snapRes.error,
    error: diskSnap.error,
    projects: diskProjects,
    snapshot: null,
  });
}

function asToolResponse(payload, isError = false) {
  return {
    content: [{ type: 'text', text: isCodex && payload?.snapshot ? outlineText(payload) : JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

function toolDefinitions() {
  const tools = [
    {
      name: 'open_mindmap',
      title: 'ExMind 导图',
      description: '打开 ExMind 侧边栏思维导图视图，展示当前对话绑定的导图、节点进度与离线状态。',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string' },
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          focusNodeId: { type: 'string' },
        },
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'ExMind 导图', hideFloatingComposer: true },
            { type: 'global', title: 'ExMind 导图' },
          ],
        },
      },
    },
    {
      name: 'list_projects',
      title: '列出 ExMind 项目',
      description: '列出 ExMind 所有导图项目及当前活动画布大纲（离线时自动降级为只读本地快照）。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'get_node_context',
      title: '读取节点上下文',
      description: '读取指定项目/画布/节点的完整上下文（支持跨项目寻址）。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          nodeId: { type: 'string' },
        },
      },
    },
    {
      name: 'find_binding_by_session',
      title: '按会话检索绑定',
      description: '跨所有项目与画布检索指定 sessionId 或 workspacePath 的绑定节点。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          workspacePath: { type: 'string' },
          activeOnly: { type: 'boolean' },
        },
      },
    },
    {
      name: 'bind_harness_session',
      title: '绑定会话到节点',
      description: '将当前对话绑定到指定 ExMind 项目/画布/节点（支持冲突保护与离线补传队列）。',
      inputSchema: {
        type: 'object',
        required: ['harnessName', 'sessionId'],
        properties: {
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          nodeId: { type: 'string' },
          expectedRevision: { type: 'integer' },
          forceTakeover: { type: 'boolean' },
          harnessName: { type: 'string' },
          sessionId: { type: 'string' },
          sessionTitle: {
            type: 'string',
            description: '人类可读的对话/任务标题（强烈建议填写，留空时插件将自动提取会话标题或首条提问）',
          },
          status: { type: 'string', enum: ['running', 'waiting', 'done', 'error', 'idle'] },
          summary: { type: 'string' },
          workspacePath: { type: 'string' },
          resumeCommand: { type: 'string' },
          todos: { type: 'array', items: { type: 'object' } },
        },
      },
    },
    {
      name: 'update_harness_todos',
      title: '更新任务 TodoList',
      description: '刷新当前绑定节点的 Todo 进度与简短摘要（未传目标坐标时自动沿用会话绑定）。',
      inputSchema: {
        type: 'object',
        required: ['todos'],
        properties: {
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          nodeId: { type: 'string' },
          expectedRevision: { type: 'integer' },
          harnessName: { type: 'string' },
          sessionId: { type: 'string' },
          sessionTitle: {
            type: 'string',
            description: '人类可读的对话/任务标题（强烈建议填写，留空时插件将自动提取会话标题或首条提问）',
          },
          status: { type: 'string', enum: ['running', 'waiting', 'done', 'error', 'idle'] },
          summary: { type: 'string' },
          todos: { type: 'array', items: { type: 'object' } },
        },
      },
    },
    {
      name: 'report_harness_result',
      title: '回写任务最终结果',
      description: '任务完成/阻塞时回写最终状态与摘要，可选同步勾选节点完成与追加备注。',
      inputSchema: {
        type: 'object',
        required: ['status'],
        properties: {
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          nodeId: { type: 'string' },
          expectedRevision: { type: 'integer' },
          sessionId: { type: 'string' },
          status: { type: 'string', enum: ['done', 'error', 'waiting', 'running', 'idle'] },
          summary: { type: 'string' },
          markNodeDone: { type: 'boolean' },
          appendToNote: { type: 'boolean' },
        },
      },
    },
    {
      name: 'add_child_nodes',
      title: '批量新增子节点',
      description: '在指定项目/画布/父节点下批量新增子节点（自动跳过同名重复项）。',
      inputSchema: {
        type: 'object',
        required: ['nodes'],
        properties: {
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          parentNodeId: { type: 'string' },
          expectedRevision: { type: 'integer' },
          sessionId: { type: 'string' },
          nodes: { type: 'array', items: { type: 'object' } },
        },
      },
    },
    {
      name: 'update_nodes',
      title: '批量更新与重排节点',
      description:
        '在同一画布按顺序原子批量改名、移动子树、调整同级顺序或折叠。必须先读取 get_node_context 获取 projectRevision 作为 expectedRevision；任一项无效则整批不生效。',
      inputSchema: {
        type: 'object',
        required: ['projectId', 'sheetId', 'expectedRevision', 'updates'],
        properties: {
          projectId: { type: 'string', minLength: 1 },
          sheetId: { type: 'string', minLength: 1 },
          expectedRevision: {
            type: 'integer',
            description: '目标项目的 projectRevision（非全局 revision）',
          },
          updates: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['nodeId'],
              minProperties: 2,
              additionalProperties: false,
              properties: {
                nodeId: { type: 'string', minLength: 1 },
                title: { type: 'string', minLength: 1 },
                parentId: {
                  type: 'string',
                  description: '新父节点 ID；换父级且未指定 index 时追加到末尾',
                },
                index: {
                  type: 'integer',
                  minimum: 0,
                  description: '移出原位置后的 0-based 插入位置；省略 parentId 时表示同级重排',
                },
                isCollapsed: { type: 'boolean' },
              },
            },
          },
        },
      },
    },
    {
      name: 'unbind_harness_session',
      title: '解除节点会话绑定',
      description: '解除指定节点上的外部 AI 会话绑定并清理本地会话记录。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          nodeId: { type: 'string' },
          expectedRevision: { type: 'integer' },
          sessionId: { type: 'string' },
        },
      },
    },
    // ── App-only tools ──
    {
      name: 'app_get_view_state',
      title: '获取侧边栏视图状态（仅 UI）',
      description: '按三层优先级解析当前对话绑定的导图并返回快照、能力与补传队列。',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string' },
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          sinceRevision: { type: 'integer' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_wait_for_change',
      title: '等待导图变更（仅 UI 长轮询）',
      description: '通过 Bridge SSE 订阅即时唤醒，无变更时按 timeoutMs 心跳返回。',
      inputSchema: {
        type: 'object',
        properties: {
          sinceRevision: { type: 'integer' },
          timeoutMs: { type: 'integer' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_set_workspace_default',
      title: '设置工作区默认导图（仅 UI）',
      description: '将工作区目录与指定 ExMind 项目/画布建立默认映射。',
      inputSchema: {
        type: 'object',
        required: ['workspacePath', 'projectId'],
        properties: {
          workspacePath: { type: 'string' },
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          projectName: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_focus_desktop_node',
      title: '在 ExMind 桌面端定位节点（仅 UI）',
      description: '通知 ExMind 桌面端切换项目/画布并高亮指定节点。',
      inputSchema: {
        type: 'object',
        required: ['nodeId'],
        properties: {
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          nodeId: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_toggle_node_done',
      title: '切换节点任务完成态（仅 UI）',
      description: '在侧边栏直接勾选/取消导图节点任务完成状态。',
      inputSchema: {
        type: 'object',
        required: ['nodeId'],
        properties: {
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          nodeId: { type: 'string' },
          isDone: { type: 'boolean' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_replay_outbox',
      title: '补传离线队列（仅 UI）',
      description: 'ExMind 重连后顺序补传未同步写入；遇到节点删除或冲突时停止并明确报错。',
      inputSchema: {
        type: 'object',
        required: ['conversationId'],
        properties: {
          conversationId: { type: 'string' },
          forceTakeover: { type: 'boolean' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_discard_outbox',
      title: '丢弃离线队列项（仅 UI）',
      description: '移除指定或全部离线队列记录。',
      inputSchema: {
        type: 'object',
        required: ['conversationId'],
        properties: {
          conversationId: { type: 'string' },
          entryId: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_list_conversations',
      title: '列出已知会话（仅 UI）',
      description: '列出 PLUGIN_DATA 中记录的 Antigravity 对话及其 ExMind 绑定摘要。',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_bind_conversation',
      title: '绑定对话到节点（仅 UI）',
      description: '将指定对话绑定到 ExMind 节点（支持冲突检测与强制接管）。',
      inputSchema: {
        type: 'object',
        required: ['conversationId', 'nodeId'],
        properties: {
          conversationId: { type: 'string' },
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          nodeId: { type: 'string' },
          sessionTitle: { type: 'string' },
          workspacePath: { type: 'string' },
          forceTakeover: { type: 'boolean' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_unbind_conversation',
      title: '解除对话绑定（仅 UI）',
      description: '解除指定对话与 ExMind 节点的绑定关系。',
      inputSchema: {
        type: 'object',
        required: ['conversationId'],
        properties: {
          conversationId: { type: 'string' },
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          nodeId: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_add_child_node',
      title: '新增子节点（仅 UI）',
      description: '在指定父节点下新增一个子节点或可执行任务。',
      inputSchema: {
        type: 'object',
        required: ['parentNodeId', 'title'],
        properties: {
          projectId: { type: 'string' },
          sheetId: { type: 'string' },
          parentNodeId: { type: 'string' },
          title: { type: 'string' },
          isTask: { type: 'boolean' },
          note: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_get_governance_settings',
      title: '读取同步治理策略（仅 UI）',
      description: '读取 Hook 提醒强度模式（gentle/strict/off）与阈值。',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_update_governance_settings',
      title: '更新同步治理策略（仅 UI）',
      description: '更新 Hook 提醒强度模式（gentle/strict/off）与里程碑阈值。',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['gentle', 'strict', 'off'] },
          milestoneWriteThreshold: { type: 'integer' },
          milestoneMinutesThreshold: { type: 'integer' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'app_report_bound_status',
      title: '快捷回写当前绑定节点状态（仅 UI）',
      description: '供用户一键将当前对话绑定节点标记为完成或等待，并在离线时入队。',
      inputSchema: {
        type: 'object',
        required: ['conversationId', 'status'],
        properties: {
          conversationId: { type: 'string' },
          status: { type: 'string', enum: ['done', 'waiting', 'error', 'running', 'idle'] },
          summary: { type: 'string' },
          markNodeDone: { type: 'boolean' },
          appendToNote: { type: 'boolean' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
  ];
  if (isCodex) {
    for (const tool of tools) {
      if (tool.name === 'open_mindmap') {
        tool._meta = { ui: { resourceUri: APP_URI }, 'openai/outputTemplate': APP_URI };
        tool.description = '查看 ExMind 交互导图或文字大纲，包含节点编号与进度。';
      }
      if (tool.name === 'bind_harness_session') {
        delete tool.inputSchema.required;
        tool.inputSchema.properties.harnessName = { type: 'string', const: 'Codex' };
      }
      if (tool.name === 'app_replay_outbox') delete tool.inputSchema.required;
      if (tool.inputSchema.properties?.sessionTitle) {
        tool.inputSchema.properties.sessionTitle.description = '自动读取 Codex 对话标题。请留空，任务描述请填入 summary。';
      }
      if (['app_replay_outbox', 'app_set_workspace_default'].includes(tool.name)) {
        tool._meta.ui.visibility = ['model', 'app'];
        tool.title = tool.title.replace('（仅 UI）', '');
      }
      tool.description = tool.description.replace('Antigravity', 'Codex').replace('PLUGIN_DATA', '本地插件目录');
    }
  }
  return tools;
}

async function handleProxiedWrite(toolName, rawArgs) {
  if (isCodex && toolName !== 'add_child_nodes') {
    if (!String(rawArgs.sessionId || '').trim()) {
      return asToolResponse({ ok: false, code: 'SESSION_REQUIRED', error: '请信任 ExMind 钩子或提供当前 Codex sessionId。' }, true);
    }
    if (toolName === 'bind_harness_session' || toolName === 'update_harness_todos') {
      rawArgs = { ...rawArgs, harnessName: 'Codex' };
    }
  }
  const resolvedArgs = resolveTargetFromSession(rawArgs);
  const sessionId = resolveConversationId(resolvedArgs.sessionId);
  const shouldAutoFillTitle =
    sessionId &&
    (isCodex
      ? toolName === 'bind_harness_session' || toolName === 'update_harness_todos'
      : toolName === 'bind_harness_session' &&
        (typeof resolvedArgs.sessionTitle !== 'string' || !resolvedArgs.sessionTitle.trim()));
  if (shouldAutoFillTitle) {
    const autoTitle = await resolveSessionTitleFor(sessionId, resolvedArgs.sessionTitle);
    if (autoTitle) resolvedArgs.sessionTitle = autoTitle;
  }
  const res = await exmind.callMcpTool(toolName, resolvedArgs);

  if (res.ok !== false) {
    persistSyncedBinding(sessionId, toolName, resolvedArgs, res);
    return asToolResponse(res);
  }

  if (res.code === 'EXMIND_OFFLINE' && sessionId && toolName !== 'add_child_nodes') {
    const queued = store.enqueueOutbox(sessionId, {
      toolName,
      args: resolvedArgs,
      lastError: res.error,
    });
    if (toolName === 'bind_harness_session') {
      persistSyncedBinding(sessionId, toolName, resolvedArgs, null, {
        syncAction: 'bind_queued',
        resetWriteCounter: false,
      });
    }
    return asToolResponse(
      {
        ...res,
        queuedInOutbox: true,
        outboxEntryId: queued?.id || null,
        outboxCount: store.getOutbox(sessionId).length,
      },
      true,
    );
  }

  return asToolResponse(res, true);
}

const toolHandlers = {
  open_mindmap: async (rawArgs) => {
    const view = await buildViewState({
      conversationId: rawArgs.conversationId,
      projectId: rawArgs.projectId,
      sheetId: rawArgs.sheetId,
      truncateNodes: true,
    });
    return asToolResponse({
      ...view,
      invokedWithEmptyArgs: Object.keys(rawArgs).length === 0,
      focusNodeId: rawArgs.focusNodeId || null,
    });
  },

  list_projects: async () => {
    const live = await exmind.callMcpTool('list_projects', {});
    if (live.ok !== false) return asToolResponse(live);
    if (live.code === 'EXMIND_OFFLINE') {
      return asToolResponse({
        ok: true,
        offlineReadOnly: true,
        offlineReason: live.error,
        projects: exmind.readOfflineProjectList(),
        _notice: 'ExMind 桌面端当前未启动，已返回本地只读项目索引。',
      });
    }
    return asToolResponse(live, true);
  },

  get_node_context: async (rawArgs) => {
    const res = await exmind.callMcpTool('get_node_context', resolveTargetFromSession(rawArgs));
    return asToolResponse(res, res.ok === false);
  },

  find_binding_by_session: async (rawArgs) => {
    const health = await exmind.checkHealth();
    if (health.online && health.capabilities.supportsBindingsQuery) {
      const res = await exmind.findBindings(rawArgs);
      return asToolResponse(res, res.ok === false);
    }
    const localSession = rawArgs.sessionId ? store.getSessionState(rawArgs.sessionId) : null;
    if (localSession?.binding) {
      return asToolResponse({
        ok: true,
        source: 'local_state_store',
        offlineFallback: !health.online,
        bindings: [
          {
            projectId: localSession.binding.projectId,
            projectName: localSession.binding.projectName,
            sheetId: localSession.binding.sheetId,
            sheetTitle: localSession.binding.sheetTitle,
            nodeId: localSession.binding.primaryNodeId,
            harness: {
              sessionId: localSession.conversationId,
              status: localSession.binding.status,
              summary: localSession.binding.summary,
            },
          },
        ],
      });
    }
    return asToolResponse({
      ok: true,
      source: health.online ? 'legacy_empty' : 'local_state_store',
      bindings: [],
    });
  },

  bind_harness_session: (rawArgs) => handleProxiedWrite('bind_harness_session', rawArgs),
  update_harness_todos: (rawArgs) => handleProxiedWrite('update_harness_todos', rawArgs),
  report_harness_result: (rawArgs) => handleProxiedWrite('report_harness_result', rawArgs),
  add_child_nodes: (rawArgs) => handleProxiedWrite('add_child_nodes', rawArgs),
  update_nodes: async (rawArgs) => {
    const health = await exmind.checkHealth();
    if (!health.online) {
      return asToolResponse(
        {
          ok: false,
          code: 'EXMIND_OFFLINE',
          error: health.error || 'ExMind 桌面端当前未启动或端口不可达',
          recoveryHint: 'update_nodes 依赖乐观锁，离线时不会写入补传队列；请先启动 ExMind 桌面端后重试。',
        },
        true,
      );
    }
    if (!health.capabilities.supportsUpdateNodes) {
      return asToolResponse(
        {
          ok: false,
          code: 'UNSUPPORTED',
          error: '当前 ExMind 桌面端版本不支持 update_nodes，请升级桌面端',
        },
        true,
      );
    }
    const payload = {};
    if (rawArgs.projectId !== undefined) payload.projectId = rawArgs.projectId;
    if (rawArgs.sheetId !== undefined) payload.sheetId = rawArgs.sheetId;
    if (rawArgs.expectedRevision !== undefined) payload.expectedRevision = rawArgs.expectedRevision;
    if (rawArgs.updates !== undefined) payload.updates = rawArgs.updates;
    const res = await exmind.callMcpTool('update_nodes', payload);
    if (
      res.ok === false &&
      res.code === 'RPC_ERROR' &&
      /Unknown tool:\s*update_nodes/i.test(String(res.error || ''))
    ) {
      return asToolResponse(
        {
          ok: false,
          code: 'UNSUPPORTED',
          error: '当前 ExMind 桌面端版本不支持 update_nodes，请升级桌面端',
        },
        true,
      );
    }
    return asToolResponse(res, res.ok === false);
  },
  unbind_harness_session: (rawArgs) => handleProxiedWrite('unbind_harness_session', rawArgs),

  app_get_view_state: async (rawArgs) =>
    asToolResponse(
      await buildViewState({
        conversationId: rawArgs.conversationId,
        projectId: rawArgs.projectId,
        sheetId: rawArgs.sheetId,
        sinceRevision: rawArgs.sinceRevision,
        truncateNodes: false,
      }),
    ),

  app_wait_for_change: async (rawArgs, extra) =>
    asToolResponse(
      await exmind.waitForRevisionChange(
        rawArgs.sinceRevision ?? 0,
        rawArgs.timeoutMs ?? 15000,
        extra?.signal,
      ),
    ),

  app_set_workspace_default: async (rawArgs) => {
    const saved = store.setWorkspaceDefault(rawArgs.workspacePath, {
      projectId: rawArgs.projectId,
      sheetId: rawArgs.sheetId,
      projectName: rawArgs.projectName,
    });
    return asToolResponse({ ok: Boolean(saved), workspaceDefault: saved }, !saved);
  },

  app_focus_desktop_node: async (rawArgs) => {
    const res = await exmind.focusNode(rawArgs);
    return asToolResponse(res, res.ok === false);
  },

  app_toggle_node_done: async (rawArgs) => {
    const res = await exmind.toggleNodeDone(rawArgs);
    return asToolResponse(res, res.ok === false);
  },

  app_replay_outbox: async (rawArgs) => {
    const conversationId = String(rawArgs.conversationId || '').trim();
    if (isCodex && !conversationId) return asToolResponse({ ok: false, code: 'SESSION_REQUIRED' }, true);
    const entries = store.getOutbox(conversationId);
    if (entries.length === 0) {
      return asToolResponse({ ok: true, replayedCount: 0, remainingCount: 0, entries: [] });
    }
    const remaining = [];
    let replayedCount = 0;
    let stoppedError = null;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const replayArgs =
        rawArgs.forceTakeover && entry.toolName === 'bind_harness_session'
          ? { ...entry.args, forceTakeover: true }
          : entry.args;
      if (isCodex && ['bind_harness_session', 'update_harness_todos'].includes(entry.toolName)) {
        const title = await resolveSessionTitleFor(replayArgs.sessionId || conversationId, replayArgs.sessionTitle);
        if (title) replayArgs.sessionTitle = title;
      }
      const res = await exmind.callMcpTool(entry.toolName, replayArgs);
      if (res.ok !== false) {
        replayedCount += 1;
        persistSyncedBinding(conversationId, entry.toolName, replayArgs, res, {
          syncAction: `replay:${entry.toolName}`,
          resetWriteCounter: true,
        });
      } else {
        stoppedError = {
          entryId: entry.id,
          toolName: entry.toolName,
          code: res.code || 'REPLAY_FAILED',
          error: res.error || '补传失败',
          existingHarness: res.existingHarness || null,
        };
        remaining.push({ ...entry, lastError: res.error || res.code || '补传失败' });
        remaining.push(...entries.slice(i + 1));
        break;
      }
    }
    store.replaceOutbox(conversationId, remaining);
    return asToolResponse(
      { ok: !stoppedError, replayedCount, remainingCount: remaining.length, stoppedError, entries: remaining },
      Boolean(stoppedError),
    );
  },

  app_discard_outbox: async (rawArgs) => {
    const conversationId = String(rawArgs.conversationId || '').trim();
    const entryId = typeof rawArgs.entryId === 'string' ? rawArgs.entryId.trim() : '';
    const entries = store.getOutbox(conversationId);
    const next = entryId ? entries.filter((e) => e.id !== entryId) : [];
    store.replaceOutbox(conversationId, next);
    return asToolResponse({ ok: true, remainingCount: next.length, entries: next });
  },

  app_list_conversations: async () => {
    const sessions = store.listSessions();
    const enriched = await Promise.all(
      sessions.map(async (s, idx) => {
        if (!isCodex && (s.sessionTitle || idx >= 10)) return s;
        const resolved = await resolveSessionTitleFor(s.conversationId, '');
        return resolved ? { ...s, sessionTitle: resolved } : s;
      }),
    );
    return asToolResponse({
      ok: true,
      activeConversationId: resolveConversationId(),
      sessions: enriched,
    });
  },

  app_bind_conversation: async (rawArgs) => {
    const conversationId = String(rawArgs.conversationId || '').trim();
    const nodeId = String(rawArgs.nodeId || '').trim();
    if (!conversationId || !nodeId) {
      return asToolResponse({ ok: false, error: '缺少 conversationId 或 nodeId' }, true);
    }
    const sessionTitle = await resolveSessionTitleFor(conversationId, rawArgs.sessionTitle || '');
    const bindArgs = {
      ...(rawArgs.projectId ? { projectId: rawArgs.projectId } : {}),
      ...(rawArgs.sheetId ? { sheetId: rawArgs.sheetId } : {}),
      nodeId,
      harnessName: isCodex ? 'Codex' : 'Antigravity',
      sessionId: conversationId,
      ...(sessionTitle ? { sessionTitle } : {}),
      ...(rawArgs.workspacePath ? { workspacePath: rawArgs.workspacePath } : {}),
      status: 'running',
      ...(rawArgs.forceTakeover ? { forceTakeover: true } : {}),
    };
    const res = await exmind.callMcpTool('bind_harness_session', bindArgs);
    if (res.ok !== false) {
      const saved = persistSyncedBinding(conversationId, 'bind_harness_session', bindArgs, res, {
        syncAction: 'app_bind_conversation',
      });
      return asToolResponse({ ...res, binding: saved });
    }
    if (res.code === 'EXMIND_OFFLINE') {
      const queued = store.enqueueOutbox(conversationId, {
        toolName: 'bind_harness_session',
        args: bindArgs,
        lastError: res.error,
      });
      const saved = persistSyncedBinding(conversationId, 'bind_harness_session', bindArgs, null, {
        syncAction: 'app_bind_queued',
        resetWriteCounter: false,
      });
      return asToolResponse(
        { ...res, binding: saved, queuedInOutbox: true, outboxEntryId: queued?.id || null, outboxCount: store.getOutbox(conversationId).length },
        true,
      );
    }
    return asToolResponse(res, true);
  },

  app_unbind_conversation: async (rawArgs) => {
    const conversationId = String(rawArgs.conversationId || '').trim();
    const session = conversationId ? store.getSessionState(conversationId) : null;
    const binding = session?.binding || null;
    const unbindArgs = {
      ...(rawArgs.projectId || binding?.projectId ? { projectId: rawArgs.projectId || binding.projectId } : {}),
      ...(rawArgs.sheetId || binding?.sheetId ? { sheetId: rawArgs.sheetId || binding.sheetId } : {}),
      ...(rawArgs.nodeId || binding?.primaryNodeId ? { nodeId: rawArgs.nodeId || binding.primaryNodeId } : {}),
      sessionId: conversationId,
    };
    const res = await exmind.callMcpTool('unbind_harness_session', unbindArgs);
    if (res.ok !== false && conversationId) {
      store.clearSessionBinding(conversationId);
    }
    return asToolResponse(res, res.ok === false);
  },

  app_add_child_node: async (rawArgs) => {
    const title = String(rawArgs.title || '').trim();
    const parentNodeId = String(rawArgs.parentNodeId || '').trim();
    if (!title || !parentNodeId) {
      return asToolResponse({ ok: false, error: '缺少 parentNodeId 或 title' }, true);
    }
    const res = await exmind.callMcpTool('add_child_nodes', {
      ...(rawArgs.projectId ? { projectId: rawArgs.projectId } : {}),
      ...(rawArgs.sheetId ? { sheetId: rawArgs.sheetId } : {}),
      parentNodeId,
      nodes: [{ title, isTask: Boolean(rawArgs.isTask), isDone: false, ...(rawArgs.note ? { note: String(rawArgs.note) } : {}) }],
    });
    return asToolResponse(res, res.ok === false);
  },

  app_get_governance_settings: async () =>
    asToolResponse({ ok: true, settings: store.getGovernanceSettings() }),

  app_update_governance_settings: async (rawArgs) =>
    asToolResponse({
      ok: true,
      settings: store.updateGovernanceSettings({
        mode: rawArgs.mode,
        milestoneWriteThreshold: rawArgs.milestoneWriteThreshold,
        milestoneMinutesThreshold: rawArgs.milestoneMinutesThreshold,
      }),
    }),

  app_report_bound_status: async (rawArgs) => {
    const conversationId = String(rawArgs.conversationId || '').trim();
    const session = conversationId ? store.getSessionState(conversationId) : null;
    const binding = session?.binding || null;
    if (!conversationId || !binding?.primaryNodeId) {
      return asToolResponse({ ok: false, error: '当前对话未绑定任务节点' }, true);
    }
    const reportArgs = {
      ...(binding.projectId ? { projectId: binding.projectId } : {}),
      ...(binding.sheetId ? { sheetId: binding.sheetId } : {}),
      nodeId: binding.primaryNodeId,
      sessionId: conversationId,
      status: String(rawArgs.status || 'done'),
      ...(rawArgs.summary ? { summary: String(rawArgs.summary) } : {}),
      markNodeDone: Boolean(rawArgs.markNodeDone),
      appendToNote: Boolean(rawArgs.appendToNote),
    };
    const res = await exmind.callMcpTool('report_harness_result', reportArgs);
    if (res.ok !== false) {
      const saved = persistSyncedBinding(conversationId, 'report_harness_result', reportArgs, res, {
        syncAction: 'app_report_bound_status',
      });
      return asToolResponse({ ...res, binding: saved });
    }
    if (res.code === 'EXMIND_OFFLINE') {
      const queued = store.enqueueOutbox(conversationId, {
        toolName: 'report_harness_result',
        args: reportArgs,
        lastError: res.error,
      });
      const saved = persistSyncedBinding(conversationId, 'report_harness_result', reportArgs, null, {
        syncAction: 'app_report_bound_status_queued',
      });
      return asToolResponse(
        { ...res, binding: saved, queuedInOutbox: true, outboxEntryId: queued?.id || null, outboxCount: store.getOutbox(conversationId).length },
        true,
      );
    }
    return asToolResponse(res, true);
  },
};

const server = new Server(
  { name: 'exmind-bridge', version: PLUGIN_VERSION },
  { capabilities: { tools: {}, resources: {} } },
);

server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'ExMind Sidebar Mind Map',
      description: isCodex ? 'ExMind Codex 思维导图与任务进度' : 'ExMind Antigravity 侧边栏思维导图与任务状态协同视图。',
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params?.uri !== APP_URI) {
    throw new Error(`Unknown resource URI: ${request.params?.uri}`);
  }
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME_TYPE,
        text: readSidebarHtml(),
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: toolDefinitions(),
}));

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const toolName = String(request.params?.name || '');
  const rawArgs =
    request.params?.arguments && typeof request.params.arguments === 'object'
      ? request.params.arguments
      : {};
  const handler = toolHandlers[toolName];
  if (!handler) {
    return asToolResponse({ ok: false, error: `Unknown tool: ${toolName}` }, true);
  }
  return handler(rawArgs, extra);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stdin.once('end', () => exmind.close());
  process.stdin.once('close', () => exmind.close());
  process.once('SIGTERM', () => exmind.close());
  process.once('SIGINT', () => exmind.close());
}

main().catch((err) => {
  exmind.close();
  process.stderr.write(`[exmind-bridge] fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
