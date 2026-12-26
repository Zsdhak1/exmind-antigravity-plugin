import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { renderNodeDrawer } from './drawer.ts';
import { createGraphController } from './graph-renderer.ts';
import { iconRefresh, iconSearch } from './icons.ts';
import { renderOutlineView } from './outline-renderer.ts';
import {
  filterVisibleNodes,
  formatRelativeTime,
  getAncestorIds,
  getTodoCounts,
  stripInlineMarkdown,
} from './tree-layout.ts';
import type {
  FilterMode,
  NodeAttachment,
  SessionSummary,
  SnapshotNode,
  ViewMode,
  ViewState,
} from './types.ts';

declare const __EXMIND_CODEX__: boolean;
const app = new App({ name: 'ExMind 导图', version: __EXMIND_CODEX__ ? '0.1.3' : '0.3.0-m2' }, {});
const root = document.getElementById('app') as HTMLDivElement;

const toggleAuxPaneSchema = {
  safeParse(data: unknown) {
    return {
      success: true as const,
      data: (data && typeof data === 'object' ? data : {}) as { isError?: boolean },
    };
  },
} as unknown as Parameters<typeof app.request>[1];

const FILTER_ITEMS: Array<{ id: FilterMode; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'bound', label: '本对话' },
  { id: 'running', label: '进行中' },
  { id: 'undone', label: '未完成' },
  { id: 'error', label: '异常' },
];

// ── UI State ──
let state: ViewState = {};
let activeConversationId = '';
let selectedProjectId = '';
let selectedSheetId = '';
let selectedNodeId: string | null = null;
let viewMode: ViewMode = window.innerWidth < 360 ? 'outline' : 'graph';
let filterMode: FilterMode = 'all';
let searchQuery = '';
let relatedBranchOnly = false;
const collapsedIds = new Set<string>();

let loading = false;
let busy = false;
let pollActive = false;
let pollLoopRunning = false;
let lastSyncAt: string | null = null;
let toastText = '';
let toastTone: 'info' | 'ok' | 'warn' | 'err' = 'info';
let toastTimer: number | null = null;

let pendingBindConfirm = false;
let pendingTakeover: { nodeId: string; message: string } | null = null;
let replayConflict = false;
let addChildOpen = false;
let todosExpanded = false;
let sessionPopoverOpen = false;
let sessionsList: SessionSummary[] = [];

// ── Persistent DOM Shell (preserves SVG pan/zoom & input focus across updates) ──
const shellEl = document.createElement('div');
shellEl.className = 'shell';
// The MCP SDK measures intrinsic document height. A 100vh shell alone
// reports the host's small initial iframe height back to the host.
function setCanvasMode(mode = 'inline') {
  if (!__EXMIND_CODEX__) return;
  shellEl.style.minHeight = mode === 'inline' ? '560px' : '';
  document.body.style.height = mode === 'inline' ? 'auto' : '';
  document.documentElement.style.overflowY = mode === 'inline' ? 'auto' : '';
  document.body.style.overflowY = mode === 'inline' ? 'auto' : '';
}
setCanvasMode();

const headerWrap = document.createElement('div');
headerWrap.className = 'chrome';

const topBarEl = document.createElement('div');
topBarEl.className = 'topbar';

const bindingBarEl = document.createElement('div');
bindingBarEl.className = 'binding-bar';

const alertBarEl = document.createElement('div');
alertBarEl.className = 'alert-bar';

const filterBarEl = document.createElement('div');
filterBarEl.className = 'filter-bar';

const searchBoxEl = document.createElement('div');
searchBoxEl.className = 'search-box';
const searchInputEl = document.createElement('input');
searchInputEl.type = 'search';
searchInputEl.className = 'search-input';
searchInputEl.placeholder = '搜索节点或备注';
searchInputEl.setAttribute('aria-label', '搜索导图节点');
searchInputEl.addEventListener('input', () => {
  searchQuery = searchInputEl.value;
  renderContentOnly();
});
searchBoxEl.append(iconSearch(12), searchInputEl);

const filterPillsEl = document.createElement('div');
filterPillsEl.className = 'filter-pills';

const branchBtn = document.createElement('button');
branchBtn.type = 'button';
branchBtn.className = 'pill-btn';
branchBtn.textContent = '仅看相关';
branchBtn.onclick = () => {
  relatedBranchOnly = !relatedBranchOnly;
  render();
};

const filterRowEl = document.createElement('div');
filterRowEl.className = 'filter-row';
filterRowEl.append(searchBoxEl, branchBtn);
filterBarEl.append(filterRowEl, filterPillsEl);

const sessionPopoverEl = document.createElement('div');
sessionPopoverEl.className = 'session-popover';
sessionPopoverEl.style.display = 'none';

headerWrap.append(topBarEl, bindingBarEl, sessionPopoverEl, alertBarEl, filterBarEl);

const toastEl = document.createElement('div');
toastEl.className = 'toast';
toastEl.style.display = 'none';

const mainEl = document.createElement('div');
mainEl.className = 'main-stage';

const graphHostEl = document.createElement('div');
graphHostEl.className = 'stage-layer';

const outlineHostEl = document.createElement('div');
outlineHostEl.className = 'stage-layer outline-host';

const emptyHostEl = document.createElement('div');
emptyHostEl.className = 'stage-empty';

mainEl.append(graphHostEl, outlineHostEl, emptyHostEl);

const drawerHostEl = document.createElement('div');
drawerHostEl.className = 'drawer-host';
drawerHostEl.style.display = 'none';

shellEl.append(headerWrap, toastEl, mainEl, drawerHostEl);
root.replaceChildren(shellEl);

const graphController = createGraphController();
graphController.mount(graphHostEl);

// ── Helpers ──
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showToast(text: string, tone: 'info' | 'ok' | 'warn' | 'err' = 'info', durationMs = 3500) {
  toastText = text;
  toastTone = tone;
  toastEl.className = `toast tone-${tone}`;
  toastEl.textContent = text;
  toastEl.style.display = 'flex';
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (durationMs > 0) {
    toastTimer = window.setTimeout(() => {
      toastText = '';
      toastEl.style.display = 'none';
      toastTimer = null;
    }, durationMs);
  }
}

function getAllNodes(): SnapshotNode[] {
  return Array.isArray(state.snapshot?.nodes) ? state.snapshot!.nodes! : [];
}

function getSelectedNode(): SnapshotNode | null {
  if (!selectedNodeId) return null;
  return getAllNodes().find((n) => n.id === selectedNodeId) || null;
}

function getEffectiveBoundNodeId(): string | null {
  const b = state.binding;
  const snap = state.snapshot;
  if (!b?.primaryNodeId || !snap) return null;
  if (b.projectId && snap.projectId && b.projectId !== snap.projectId) return null;
  if (b.sheetId && snap.sheetId && b.sheetId !== snap.sheetId) return null;
  return getAllNodes().some((n) => n.id === b.primaryNodeId) ? b.primaryNodeId : null;
}

function getActiveConversationId(): string {
  return activeConversationId || state.conversationId || '';
}

function toFileUri(localPath: string): string | null {
  const trimmed = localPath.trim();
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) return trimmed;
  const normalized = trimmed.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `file:///${normalized.split('/').map((seg, i) => (i === 0 ? seg : encodeURIComponent(seg))).join('/')}`;
  }
  if (normalized.startsWith('/')) {
    return `file://${normalized.split('/').map(encodeURIComponent).join('/')}`;
  }
  return null;
}

function applyThemeFromContext() {
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

function expandAncestors(nodeId: string) {
  for (const aid of getAncestorIds(getAllNodes(), nodeId)) {
    collapsedIds.delete(aid);
  }
}

function focusNodeInView(nodeId: string) {
  expandAncestors(nodeId);
  selectedNodeId = nodeId;
  render();
  if (viewMode === 'graph') {
    graphController.focusNode(nodeId, 1);
  } else {
    queueMicrotask(() => {
      const target = outlineHostEl.querySelector(`[data-node-id="${CSS.escape(nodeId)}"]`) as HTMLElement | null;
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }
}

function syncNodeCollapseDefaults(nodes: SnapshotNode[]) {
  if (collapsedIds.size > 0) return;
  if (nodes.length > 80) {
    for (const n of nodes) {
      if (n.depth >= 2 && Array.isArray(n.childrenIds) && n.childrenIds.length > 0) {
        collapsedIds.add(n.id);
      }
    }
  }
}

// ── Rendering ──
function renderTopBar() {
  const caps = app.getHostCapabilities();
  const canTools = Boolean(caps?.serverTools);
  const conn = state.connectionState || 'disconnected';
  const snap = state.snapshot;
  const projects = state.projects || [];

  topBarEl.replaceChildren();

  const connDot = el('span', `conn-badge conn-${conn === 'online' ? 'ok' : conn === 'degraded_readonly' ? 'warn' : 'err'}`);
  connDot.textContent =
    conn === 'online'
      ? state.legacyServer
        ? 'v1.1 兼容'
        : state.sseConnected
          ? '已连接'
          : '在线'
      : conn === 'degraded_readonly'
        ? '离线快照'
        : '未连接';
  connDot.title =
    conn === 'online'
      ? `已连接 ExMind 桌面端 (rev #${snap?.revision ?? 0}${lastSyncAt ? ` · ${formatRelativeTime(lastSyncAt)}同步` : ''})`
      : state.offlineReason || state.error || 'ExMind 桌面端未连接';
  topBarEl.appendChild(connDot);

  if (projects.length > 0) {
    const projSel = el('select', 'compact-select') as HTMLSelectElement;
    projSel.title = '切换导图项目';
    projSel.disabled = !canTools || Boolean(state.legacyServer) || loading;
    for (const p of projects) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      if (p.id === (selectedProjectId || snap?.projectId)) opt.selected = true;
      projSel.appendChild(opt);
    }
    projSel.onchange = () => {
      selectedProjectId = projSel.value;
      selectedSheetId = '';
      selectedNodeId = null;
      collapsedIds.clear();
      graphController.resetCameraFlag();
      void refreshState();
    };
    topBarEl.appendChild(projSel);
  } else if (snap?.projectName) {
    topBarEl.appendChild(el('span', 'topbar-name', snap.projectName));
  }

  const sheets = snap?.sheets || [];
  if (sheets.length > 1) {
    const sheetSel = el('select', 'compact-select sheet-select') as HTMLSelectElement;
    sheetSel.title = '切换画布';
    sheetSel.disabled = !canTools || loading;
    for (const s of sheets) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.title;
      if (s.id === (selectedSheetId || snap?.sheetId)) opt.selected = true;
      sheetSel.appendChild(opt);
    }
    sheetSel.onchange = () => {
      selectedSheetId = sheetSel.value;
      selectedNodeId = null;
      collapsedIds.clear();
      graphController.resetCameraFlag();
      void refreshState();
    };
    topBarEl.appendChild(sheetSel);
  }

  const spacer = el('div', 'spacer');
  topBarEl.appendChild(spacer);

  const modeGroup = el('div', 'seg-group');
  const gBtn = el('button', `seg-btn${viewMode === 'graph' ? ' active' : ''}`, '导图');
  gBtn.type = 'button';
  gBtn.onclick = () => {
    viewMode = 'graph';
    render();
  };
  const oBtn = el('button', `seg-btn${viewMode === 'outline' ? ' active' : ''}`, '大纲');
  oBtn.type = 'button';
  oBtn.onclick = () => {
    viewMode = 'outline';
    render();
  };
  modeGroup.append(gBtn, oBtn);
  topBarEl.appendChild(modeGroup);

  const refreshBtn = el('button', 'icon-btn');
  refreshBtn.type = 'button';
  refreshBtn.disabled = loading || !canTools;
  refreshBtn.appendChild(iconRefresh(13));
  refreshBtn.title = `刷新（rev #${snap?.revision ?? 0}${lastSyncAt ? ` · ${formatRelativeTime(lastSyncAt)}` : ''}）`;
  refreshBtn.onclick = () => void refreshState();
  topBarEl.appendChild(refreshBtn);
}

const syncModes = {
  gentle: { label: '自动提醒（推荐）', hint: '提醒助手更新任务进度，结束时提醒它汇报结果。' },
  strict: { label: '强制检查', hint: '在已关联导图的工作区，首次修改代码前检查任务绑定。未绑定时暂停一次。' },
  off: { label: '关闭提醒', hint: '不再提醒助手同步进度，你仍可手动更新任务。' },
};

function renderBindingBar() {
  const caps = app.getHostCapabilities();
  const canTools = Boolean(caps?.serverTools);
  const snap = state.snapshot;
  const bound = state.binding;
  const localBoundId = getEffectiveBoundNodeId();
  const localBoundNode = localBoundId ? getAllNodes().find((n) => n.id === localBoundId) || null : null;
  const isViewingBound = state.isViewingBoundTarget !== false;

  bindingBarEl.replaceChildren();

  if (bound?.primaryNodeId) {
    const status = localBoundNode?.harness?.status || bound.status || 'idle';
    const dot = el('span', `status-dot tone-${status === 'running' ? 'info' : status === 'waiting' ? 'warn' : status === 'done' ? 'ok' : status === 'error' ? 'err' : 'muted'}`);
    bindingBarEl.appendChild(dot);

    const infoWrap = el('div', 'binding-info');
    const titleText = localBoundNode
      ? stripInlineMarkdown(localBoundNode.title || localBoundNode.id)
      : `${bound.projectName || bound.projectId || ''} → ${bound.primaryNodeId}`;
    const line1 = el('div', 'binding-title');
    line1.appendChild(el('span', 'binding-name', titleText));

    if (localBoundNode) {
      const { done, total } = getTodoCounts(localBoundNode);
      if (total > 0) {
        const miniTrack = el('span', 'mini-track');
        const miniFill = el('span', `mini-fill tone-${status === 'done' ? 'ok' : status === 'error' ? 'err' : 'info'}`);
        miniFill.style.width = `${Math.round((done / total) * 100)}%`;
        miniTrack.appendChild(miniFill);
        line1.append(miniTrack, el('span', 'muted num', `${done}/${total}`));
      }
      const rel = formatRelativeTime(localBoundNode.harness?.updatedAt || lastSyncAt);
      line1.appendChild(el('span', 'muted num', rel));
    }
    infoWrap.appendChild(line1);

    if (localBoundNode) {
      const { inProgressTitle } = getTodoCounts(localBoundNode);
      if (inProgressTitle) {
        const curEl = el('div', 'binding-sub', `进行中：${inProgressTitle}`);
        curEl.title = inProgressTitle;
        infoWrap.appendChild(curEl);
      }
    }
    bindingBarEl.appendChild(infoWrap);

    if (!isViewingBound && bound.projectId) {
      const backBtn = el('button', 'btn btn-primary btn-xs', '回到绑定导图');
      backBtn.type = 'button';
      backBtn.onclick = () => {
        selectedProjectId = bound.projectId || '';
        selectedSheetId = bound.sheetId || '';
        selectedNodeId = bound.primaryNodeId || null;
        graphController.resetCameraFlag();
        void refreshState();
      };
      bindingBarEl.appendChild(backBtn);
    } else if (localBoundId) {
      if (status === 'running' && canTools && getActiveConversationId()) {
        const doneBtn = el('button', 'btn btn-xs', '标完成');
        doneBtn.type = 'button';
        doneBtn.disabled = busy;
        doneBtn.title = '一键回写当前绑定节点为已完成';
        doneBtn.onclick = () => void reportBoundStatus('done', true);
        const waitBtn = el('button', 'btn btn-xs', '标等待');
        waitBtn.type = 'button';
        waitBtn.disabled = busy;
        waitBtn.title = '一键标记当前绑定节点为等待确认';
        waitBtn.onclick = () => void reportBoundStatus('waiting', false);
        bindingBarEl.append(doneBtn, waitBtn);
      }
      const locBtn = el('button', 'btn btn-xs', '定位');
      locBtn.type = 'button';
      locBtn.onclick = () => focusNodeInView(localBoundId);
      bindingBarEl.appendChild(locBtn);
    }
  } else {
    const modeLabel =
      state.bindingMode === 'workspace_default'
        ? `默认导图：${snap?.projectName || state.workspaceDefault?.projectName || ''}`
        : '未绑定节点';
    const labelEl = el('span', 'binding-name muted', modeLabel);
    bindingBarEl.appendChild(labelEl);
    bindingBarEl.appendChild(el('div', 'spacer'));

    if (canTools && state.workspacePath && snap?.projectId) {
      const isAlreadyDefault =
        state.workspaceDefault?.projectId === snap.projectId &&
        (!state.workspaceDefault?.sheetId || state.workspaceDefault.sheetId === snap.sheetId);
      if (!isAlreadyDefault) {
        const defBtn = el('button', 'btn btn-xs', '设为默认');
        defBtn.type = 'button';
        defBtn.disabled = busy;
        defBtn.title = `将 ${state.workspacePath} 默认关联到「${snap.projectName}」`;
        defBtn.onclick = () => void setWorkspaceDefault();
        bindingBarEl.appendChild(defBtn);
      }
    }
  }

  if (canTools) {
    const govSel = el('select', 'compact-select gov-select') as HTMLSelectElement;
    const syncLabel = el('label', 'sync-label', '进度同步');
    govSel.setAttribute('aria-label', '进度同步');
    govSel.disabled = busy;
    const currentMode = state.governance?.mode || 'gentle';
    syncLabel.title = syncModes[currentMode].hint;
    for (const [val, { label, hint }] of Object.entries(syncModes)) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      opt.title = hint;
      if (val === currentMode) opt.selected = true;
      govSel.appendChild(opt);
    }
    govSel.onchange = () => void updateGovernanceMode(govSel.value as 'gentle' | 'strict' | 'off');
    syncLabel.appendChild(govSel);
    bindingBarEl.appendChild(syncLabel);

    const sessBtn = el('button', 'btn btn-xs', sessionPopoverOpen ? '收起会话' : `会话${state.sessionsCount ? ` (${state.sessionsCount})` : ''}`);
    sessBtn.type = 'button';
    sessBtn.onclick = () => void toggleSessionPopover();
    bindingBarEl.appendChild(sessBtn);
  }
}

function renderSessionPopover() {
  if (!sessionPopoverOpen) {
    sessionPopoverEl.style.display = 'none';
    return;
  }
  sessionPopoverEl.style.display = 'flex';
  sessionPopoverEl.replaceChildren();

  if (sessionsList.length === 0) {
    sessionPopoverEl.appendChild(el('div', 'muted', '暂无历史对话记录。'));
    return;
  }

  const currentId = getActiveConversationId();
  for (const sess of sessionsList) {
    const item = el('button', `session-item${sess.conversationId === currentId ? ' active' : ''}`);
    item.type = 'button';
    const titleLabel = sess.sessionTitle?.trim() || `${sess.conversationId.slice(0, 12)}…`;
    item.title = sess.sessionTitle?.trim()
      ? `${sess.sessionTitle.trim()} (${sess.conversationId})`
      : sess.conversationId;
    const left = el('span', 'session-id', titleLabel);
    const right = el(
      'span',
      'muted',
      sess.binding?.projectName || sess.binding?.primaryNodeId || formatRelativeTime(sess.lastSeenAt),
    );
    item.append(left, right);
    item.onclick = () => {
      activeConversationId = sess.conversationId;
      selectedProjectId = sess.binding?.projectId || '';
      selectedSheetId = sess.binding?.sheetId || '';
      selectedNodeId = sess.binding?.primaryNodeId || null;
      sessionPopoverOpen = false;
      graphController.resetCameraFlag();
      void refreshState();
    };
    sessionPopoverEl.appendChild(item);
  }
}

function renderAlertBar() {
  const conn = state.connectionState || 'disconnected';
  const outboxCount = state.outboxCount ?? 0;
  const show = conn !== 'online' || Boolean(state.legacyServer) || outboxCount > 0;

  if (!show) {
    alertBarEl.style.display = 'none';
    alertBarEl.replaceChildren();
    return;
  }

  alertBarEl.style.display = 'flex';
  alertBarEl.replaceChildren();

  if (conn === 'degraded_readonly') {
    alertBarEl.appendChild(el('span', 'alert-txt warn', '桌面端未连接，当前为只读快照'));
  } else if (conn === 'disconnected') {
    alertBarEl.appendChild(el('span', 'alert-txt err', state.error || '无法连接桌面端，且无本地快照'));
  } else if (state.legacyServer) {
    alertBarEl.appendChild(el('span', 'alert-txt info', '桌面端 v1.1.0，升级后支持跨项目与自动推送'));
  }

  if (outboxCount > 0) {
    alertBarEl.appendChild(el('span', 'badge badge-warn', `待补传 ${outboxCount}`));
    const replayBtn = el('button', 'btn btn-primary btn-xs', '一键补传');
    replayBtn.type = 'button';
    replayBtn.disabled = busy || conn !== 'online' || !getActiveConversationId();
    replayBtn.onclick = () => void replayOutbox(false);
    alertBarEl.appendChild(replayBtn);

    if (replayConflict) {
      const forceBtn = el('button', 'btn btn-danger btn-xs', '强制接管补传');
      forceBtn.type = 'button';
      forceBtn.disabled = busy || conn !== 'online' || !getActiveConversationId();
      forceBtn.onclick = () => void replayOutbox(true);
      alertBarEl.appendChild(forceBtn);
    }

    const dropBtn = el('button', 'btn btn-xs', '丢弃');
    dropBtn.type = 'button';
    dropBtn.disabled = busy || !getActiveConversationId();
    dropBtn.onclick = () => void discardOutbox();
    alertBarEl.appendChild(dropBtn);
  }
}

function renderFilterBar() {
  filterPillsEl.replaceChildren();
  for (const item of FILTER_ITEMS) {
    const pill = el('button', `pill-btn${filterMode === item.id ? ' active' : ''}`, item.label);
    pill.type = 'button';
    pill.onclick = () => {
      filterMode = item.id;
      renderContentOnly();
      renderFilterBar();
    };
    filterPillsEl.appendChild(pill);
  }
  branchBtn.className = `pill-btn${relatedBranchOnly ? ' active' : ''}`;
}

function renderContentOnly() {
  const snap = state.snapshot;
  const allNodes = getAllNodes();
  const caps = app.getHostCapabilities();
  const canTools = Boolean(caps?.serverTools);
  const isOnline = state.connectionState === 'online';
  const boundNodeId = getEffectiveBoundNodeId();
  const convId = getActiveConversationId();

  if (!snap || allNodes.length === 0) {
    graphHostEl.style.display = 'none';
    outlineHostEl.style.display = 'none';
    emptyHostEl.style.display = 'flex';
    emptyHostEl.textContent = loading ? '正在加载导图…' : state.error || state.offlineReason || '暂无可展示的思维导图数据。';
    renderNodeDrawer(drawerHostEl, {
      allNodes: [],
      node: null,
      isOnline,
      isLegacyServer: Boolean(state.legacyServer),
      conversationId: convId,
      boundNodeId: null,
      canServerTools: canTools,
      canUpdateContext: Boolean(caps?.updateModelContext),
      canSendMessage: Boolean(caps?.message),
      busy,
      pendingBindConfirm: false,
      pendingTakeover: null,
      addChildOpen: false,
      todosExpanded: false,
      onClose: () => {},
      onToggleDone: () => {},
      onAttachContext: () => {},
      onSendAdvance: () => {},
      onBindHere: () => {},
      onCancelBindConfirm: () => {},
      onUnbindHere: () => {},
      onFocusDesktop: () => {},
      onOpenAttachment: () => {},
      onToggleAddChild: () => {},
      onSubmitAddChild: () => {},
      onToggleTodosExpanded: () => {},
    });
    return;
  }

  emptyHostEl.style.display = 'none';
  const { visibleNodes, matchedIds, hasChildren } = filterVisibleNodes(allNodes, {
    query: searchQuery,
    filter: filterMode,
    boundNodeId,
    conversationId: convId,
    relatedBranchOnly,
    collapsedIds,
  });
  const hasQuery = searchQuery.trim().length > 0 || filterMode !== 'all';

  if (viewMode === 'graph') {
    graphHostEl.style.display = 'block';
    outlineHostEl.style.display = 'none';
    graphController.update({
      allNodes,
      visibleNodes,
      rootNodeId: snap.rootNodeId || allNodes[0].id,
      selectedNodeId,
      boundNodeId,
      conversationId: convId,
      matchedIds,
      hasQuery,
      collapsedIds,
      canToggleDone: isOnline && canTools && !busy,
      onSelectNode: (nid) => {
        selectedNodeId = nid;
        pendingBindConfirm = false;
        pendingTakeover = null;
        addChildOpen = false;
        renderContentOnly();
      },
      onToggleCollapse: (nid) => {
        if (collapsedIds.has(nid)) collapsedIds.delete(nid);
        else collapsedIds.add(nid);
        renderContentOnly();
      },
      onToggleDone: (n) => void toggleNodeDone(n),
      onFocusBound: () => {
        if (boundNodeId) focusNodeInView(boundNodeId);
      },
    });
  } else {
    graphHostEl.style.display = 'none';
    outlineHostEl.style.display = 'block';
    renderOutlineView(outlineHostEl, {
      visibleNodes,
      selectedNodeId,
      boundNodeId,
      conversationId: convId,
      matchedIds,
      hasQuery,
      hasChildren,
      collapsedIds,
      canToggleDone: isOnline && canTools && !busy,
      onSelectNode: (nid) => {
        selectedNodeId = nid;
        pendingBindConfirm = false;
        pendingTakeover = null;
        addChildOpen = false;
        renderContentOnly();
      },
      onToggleCollapse: (nid) => {
        if (collapsedIds.has(nid)) collapsedIds.delete(nid);
        else collapsedIds.add(nid);
        renderContentOnly();
      },
      onToggleDone: (n) => void toggleNodeDone(n),
    });
  }

  renderNodeDrawer(drawerHostEl, {
    allNodes,
    node: getSelectedNode(),
    isOnline,
    isLegacyServer: Boolean(state.legacyServer),
    conversationId: convId,
    boundNodeId,
    canServerTools: canTools,
    canUpdateContext: Boolean(caps?.updateModelContext),
    canSendMessage: Boolean(caps?.message),
    busy,
    pendingBindConfirm,
    pendingTakeover,
    addChildOpen,
    todosExpanded,
    onClose: () => {
      selectedNodeId = null;
      pendingBindConfirm = false;
      pendingTakeover = null;
      addChildOpen = false;
      renderContentOnly();
    },
    onToggleDone: (n) => void toggleNodeDone(n),
    onAttachContext: (n) => void attachNodeContext(n),
    onSendAdvance: (n) => void sendAdvanceMessage(n),
    onBindHere: (n, forceTakeover = false) => {
      if (!forceTakeover && state.binding?.primaryNodeId && state.binding.primaryNodeId !== n.id && !pendingBindConfirm) {
        pendingBindConfirm = true;
        renderContentOnly();
        return;
      }
      pendingBindConfirm = false;
      void bindConversationToNode(n, forceTakeover);
    },
    onCancelBindConfirm: () => {
      pendingBindConfirm = false;
      renderContentOnly();
    },
    onUnbindHere: (n) => void unbindConversationFromNode(n),
    onFocusDesktop: (n) => void focusDesktopNode(n),
    onOpenAttachment: (att) => void openAttachmentInAuxPane(att),
    onToggleAddChild: () => {
      addChildOpen = !addChildOpen;
      renderContentOnly();
    },
    onSubmitAddChild: (parent, title, isTask) => void submitAddChild(parent, title, isTask),
    onToggleTodosExpanded: () => {
      todosExpanded = !todosExpanded;
      renderContentOnly();
    },
  });
}

function render() {
  renderTopBar();
  renderBindingBar();
  renderSessionPopover();
  renderAlertBar();
  renderFilterBar();
  renderContentOnly();
}

// ── Actions ──
async function refreshState({ silent = false, useSinceRevision = false } = {}) {
  if (loading || !app.getHostCapabilities()?.serverTools) return;
  loading = true;
  let shouldRenderContent = !silent;
  if (!silent) renderTopBar();
  try {
    const convId = getActiveConversationId();
    const res = await app.callServerTool({
      name: 'app_get_view_state',
      arguments: {
        ...(convId ? { conversationId: convId } : {}),
        ...(selectedProjectId ? { projectId: selectedProjectId } : {}),
        ...(selectedSheetId ? { sheetId: selectedSheetId } : {}),
        ...(useSinceRevision && state.snapshot?.snapshotRevision ? { sinceRevision: state.snapshot.snapshotRevision } : {}),
      },
    });
    if (res.structuredContent && typeof res.structuredContent === 'object') {
      const incoming = res.structuredContent as ViewState;
      lastSyncAt = new Date().toISOString();
      if (!incoming.notModified) {
        shouldRenderContent = true;
        const prevProjectId = state.snapshot?.projectId || '';
        state = incoming;
        if (!activeConversationId && incoming.conversationId) {
          activeConversationId = incoming.conversationId;
        }
        if (incoming.snapshot?.projectId) {
          selectedProjectId = incoming.snapshot.projectId;
          if (prevProjectId && prevProjectId !== incoming.snapshot.projectId) {
            collapsedIds.clear();
            graphController.resetCameraFlag();
          }
        }
        if (incoming.snapshot?.sheetId) selectedSheetId = incoming.snapshot.sheetId;
        if (incoming.snapshot?.nodes) syncNodeCollapseDefaults(incoming.snapshot.nodes);
        if (selectedNodeId && !getAllNodes().some((n) => n.id === selectedNodeId)) {
          selectedNodeId = null;
        }
        if ((incoming.outboxCount ?? 0) === 0) replayConflict = false;
      }
    }
  } catch (err) {
    shouldRenderContent = true;
    showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`, 'err');
  } finally {
    loading = false;
    if (shouldRenderContent) {
      render();
    } else if (!silent) {
      renderTopBar();
    }
  }
}

async function startChangeLoop() {
  if (pollLoopRunning) return;
  pollLoopRunning = true;
  pollActive = true;
  while (pollActive) {
    if (document.hidden || !app.getHostCapabilities()?.serverTools) {
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    const sinceRevision = state.snapshot?.revision ?? state.revision ?? 0;
    try {
      const res = await app.callServerTool({
        name: 'app_wait_for_change',
        arguments: { sinceRevision, timeoutMs: 18000 },
      });
      const sc = (res.structuredContent || {}) as { changed?: boolean; online?: boolean };
      if (sc.changed || (sc.online === false && state.connectionState === 'online')) {
        await refreshState({ silent: true });
      }
    } catch {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  pollLoopRunning = false;
}

async function toggleSessionPopover() {
  sessionPopoverOpen = !sessionPopoverOpen;
  if (sessionPopoverOpen && app.getHostCapabilities()?.serverTools) {
    try {
      const res = await app.callServerTool({ name: 'app_list_conversations', arguments: {} });
      const sc = (res.structuredContent || {}) as { sessions?: SessionSummary[] };
      sessionsList = Array.isArray(sc.sessions) ? sc.sessions : [];
    } catch {
      sessionsList = [];
    }
  }
  renderSessionPopover();
  renderBindingBar();
}

async function setWorkspaceDefault() {
  const snap = state.snapshot;
  if (!state.workspacePath || !snap?.projectId) return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_set_workspace_default',
      arguments: {
        workspacePath: state.workspacePath,
        projectId: snap.projectId,
        sheetId: snap.sheetId,
        projectName: snap.projectName,
      },
    });
    const sc = (res.structuredContent || {}) as { ok?: boolean };
    if (sc.ok) {
      showToast(`已设为工作区默认导图：${snap.projectName}`, 'ok');
      await refreshState({ silent: true });
    }
  } finally {
    busy = false;
    render();
  }
}

async function attachNodeContext(node: SnapshotNode) {
  const snap = state.snapshot;
  const projectName = snap?.projectName || 'ExMind';
  const cleanTitle = stripInlineMarkdown(node.title || node.id);
  const label = `ExMind: ${cleanTitle.slice(0, 22)}`;
  const lines = [
    `[ExMind 节点引用] 项目「${projectName}」 / 画布「${snap?.sheetTitle || '画布 1'}」 / 节点「${cleanTitle}」`,
    `projectId=${snap?.projectId || ''} sheetId=${snap?.sheetId || ''} nodeId=${node.id}`,
  ];
  if (node.isTask) lines.push(`任务状态：${node.isDone ? '已完成' : '未完成'}`);
  if (node.harness) {
    const { done, total } = getTodoCounts(node);
    lines.push(`Harness：${node.harness.status || 'idle'}${total > 0 ? ` (${done}/${total})` : ''}${node.harness.summary ? ` · ${node.harness.summary}` : ''}`);
  }
  if (node.note?.trim()) lines.push(`备注：${node.note.trim()}`);
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: lines.join('\n'),
          ...(__EXMIND_CODEX__ ? {} : { _meta: { 'com.google.antigravity/ui': { label, description: `nodeId=${node.id}` } } }),
        },
      ],
    });
    showToast(`已引用到对话框：${label}`, 'ok');
  } catch (err) {
    showToast(`引用失败：${err instanceof Error ? err.message : String(err)}`, 'err');
  }
}

async function sendAdvanceMessage(node: SnapshotNode) {
  const snap = state.snapshot;
  const cleanTitle = stripInlineMarkdown(node.title || node.id);
  const msg = `请承接并推进 ExMind 节点「${cleanTitle}」（projectId="${snap?.projectId || ''}", sheetId="${snap?.sheetId || ''}", nodeId="${node.id}"）。开始前先读取上下文并绑定当前会话，推进里程碑时同步更新 todos，完成后回写最终结论。`;
  try {
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: msg }],
    });
    showToast(`已发送推进指令：${cleanTitle}`, 'ok');
  } catch (err) {
    showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`, 'err');
  }
}

async function bindConversationToNode(node: SnapshotNode, forceTakeover: boolean) {
  const convId = getActiveConversationId();
  const snap = state.snapshot;
  if (!convId || !snap) return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_bind_conversation',
      arguments: {
        conversationId: convId,
        projectId: snap.projectId,
        sheetId: snap.sheetId,
        nodeId: node.id,
        sessionTitle: state.conversationTitle || undefined,
        workspacePath: state.workspacePath || undefined,
        forceTakeover,
      },
    });
    const sc = (res.structuredContent || {}) as {
      ok?: boolean;
      code?: string;
      error?: string;
      queuedInOutbox?: boolean;
    };
    if (sc.ok) {
      pendingTakeover = null;
      showToast(`已绑定本对话 → ${stripInlineMarkdown(node.title)}`, 'ok');
      await refreshState({ silent: true });
    } else if (sc.code === 'SESSION_CONFLICT') {
      pendingTakeover = {
        nodeId: node.id,
        message: sc.error || '该节点已被其他活跃会话占用，是否强制接管？',
      };
    } else if (sc.queuedInOutbox) {
      pendingTakeover = null;
      showToast('ExMind 离线，绑定请求已暂存到待补传队列', 'warn');
      await refreshState({ silent: true });
    } else {
      showToast(`绑定失败：${sc.error || sc.code || '未知错误'}`, 'err');
    }
  } finally {
    busy = false;
    render();
  }
}

async function unbindConversationFromNode(node: SnapshotNode) {
  const convId = getActiveConversationId();
  const snap = state.snapshot;
  if (!convId) return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_unbind_conversation',
      arguments: {
        conversationId: convId,
        projectId: snap?.projectId,
        sheetId: snap?.sheetId,
        nodeId: node.id,
      },
    });
    const sc = (res.structuredContent || {}) as { ok?: boolean; error?: string };
    if (sc.ok) {
      showToast('已解除本对话绑定', 'info');
      await refreshState({ silent: true });
    } else {
      showToast(`解绑失败：${sc.error || '未知错误'}`, 'err');
    }
  } finally {
    busy = false;
    render();
  }
}

async function toggleNodeDone(node: SnapshotNode) {
  const snap = state.snapshot;
  if (!snap || state.connectionState !== 'online') return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_toggle_node_done',
      arguments: {
        projectId: snap.projectId,
        sheetId: snap.sheetId,
        nodeId: node.id,
        isDone: !node.isDone,
      },
    });
    const sc = (res.structuredContent || {}) as { ok?: boolean; error?: string };
    if (!sc.ok) {
      showToast(`更新状态失败：${sc.error || '未知错误'}`, 'err');
    }
    await refreshState({ silent: true });
  } finally {
    busy = false;
    render();
  }
}

async function focusDesktopNode(node: SnapshotNode) {
  const snap = state.snapshot;
  if (!snap) return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_focus_desktop_node',
      arguments: { projectId: snap.projectId, sheetId: snap.sheetId, nodeId: node.id },
    });
    const sc = (res.structuredContent || {}) as { ok?: boolean; error?: string };
    showToast(
      sc.ok ? `已在 ExMind 桌面端定位：${stripInlineMarkdown(node.title)}` : `定位失败：${sc.error || '未知错误'}`,
      sc.ok ? 'ok' : 'err',
    );
  } finally {
    busy = false;
    render();
  }
}

async function submitAddChild(parent: SnapshotNode, title: string, isTask: boolean) {
  const snap = state.snapshot;
  if (!snap) return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_add_child_node',
      arguments: {
        projectId: snap.projectId,
        sheetId: snap.sheetId,
        parentNodeId: parent.id,
        title,
        isTask,
      },
    });
    const sc = (res.structuredContent || {}) as { ok?: boolean; addedCount?: number; error?: string };
    if (sc.ok) {
      collapsedIds.delete(parent.id);
      addChildOpen = false;
      showToast(sc.addedCount === 0 ? '已存在同名子节点，已自动跳过' : `已新增子节点：${title}`, 'ok');
      await refreshState({ silent: true });
    } else {
      showToast(`新增失败：${sc.error || '未知错误'}`, 'err');
    }
  } finally {
    busy = false;
    render();
  }
}

async function openAttachmentInAuxPane(att: NodeAttachment) {
  if (__EXMIND_CODEX__) {
    showToast(att.localPath || att.name, 'ok');
    return;
  }
  const uri = att.localPath ? toFileUri(att.localPath) : null;
  if (!uri) {
    showToast('无法解析附件路径', 'warn');
    return;
  }
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      toggleAuxPaneSchema,
    );
    if (res?.isError) {
      showToast('当前视图不支持打开本地文件附件', 'warn');
    } else {
      showToast(`已在侧边栏打开：${att.name}`, 'ok');
    }
  } catch (err) {
    showToast(`打开附件失败：${err instanceof Error ? err.message : String(err)}`, 'err');
  }
}

async function replayOutbox(forceTakeover: boolean) {
  const convId = getActiveConversationId();
  if (!convId) return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_replay_outbox',
      arguments: { conversationId: convId, forceTakeover },
    });
    const sc = (res.structuredContent || {}) as {
      ok?: boolean;
      replayedCount?: number;
      remainingCount?: number;
      stoppedError?: { code?: string; error?: string };
    };
    if (sc.ok) {
      replayConflict = false;
      showToast(`已补传 ${sc.replayedCount ?? 0} 条`, 'ok');
    } else {
      replayConflict = sc.stoppedError?.code === 'SESSION_CONFLICT';
      showToast(
        `补传中断（剩 ${sc.remainingCount ?? 0} 条）：${sc.stoppedError?.code || ''} ${sc.stoppedError?.error || ''}`,
        'warn',
        5500,
      );
    }
    await refreshState({ silent: true });
  } finally {
    busy = false;
    render();
  }
}

async function updateGovernanceMode(mode: 'gentle' | 'strict' | 'off') {
  busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_update_governance_settings',
      arguments: { mode },
    });
    const sc = (res.structuredContent || {}) as {
      ok?: boolean;
      settings?: ViewState['governance'];
    };
    if (sc.ok && sc.settings) {
      state = { ...state, governance: sc.settings };
      showToast(syncModes[mode].hint, 'ok');
    } else {
      showToast('进度同步设置未保存，请重试。', 'err');
    }
  } catch {
    showToast('进度同步设置未保存，请检查连接。', 'err');
  } finally {
    busy = false;
    render();
  }
}

async function reportBoundStatus(status: 'done' | 'waiting', markNodeDone: boolean) {
  const convId = getActiveConversationId();
  if (!convId) return;
  busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_report_bound_status',
      arguments: {
        conversationId: convId,
        status,
        markNodeDone,
        summary: status === 'done' ? '用户在侧边栏手动标记完成' : '用户在侧边栏标记为等待确认',
      },
    });
    const sc = (res.structuredContent || {}) as {
      ok?: boolean;
      queuedInOutbox?: boolean;
      error?: string;
    };
    if (sc.ok) {
      showToast(status === 'done' ? '已标为完成并同步导图' : '已标为等待确认', 'ok');
    } else if (sc.queuedInOutbox) {
      showToast('ExMind 离线，状态已暂存到待补传队列', 'warn');
    } else {
      showToast(`更新失败：${sc.error || '未知错误'}`, 'err');
    }
    await refreshState({ silent: true });
  } finally {
    busy = false;
    render();
  }
}

async function discardOutbox() {
  const convId = getActiveConversationId();
  if (!convId) return;
  busy = true;
  render();
  try {
    await app.callServerTool({
      name: 'app_discard_outbox',
      arguments: { conversationId: convId },
    });
    replayConflict = false;
    showToast('已清空待补传队列', 'info');
    await refreshState({ silent: true });
  } finally {
    busy = false;
    render();
  }
}

// ── Keyboard & Visibility ──
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    searchInputEl.focus();
    searchInputEl.select();
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && app.getHostCapabilities()?.serverTools) {
    void refreshState({ silent: true, useSinceRevision: true });
  }
});

// ── MCP App Handlers (MUST register BEFORE app.connect()) ──
app.ontoolinput = ({ arguments: args }) => {
  const incomingConv = typeof args?.conversationId === 'string' ? args.conversationId.trim() : '';
  if (incomingConv) activeConversationId = incomingConv;
};

app.ontoolresult = (result) => {
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    state = result.structuredContent as ViewState;
    lastSyncAt = new Date().toISOString();
    if (!activeConversationId && state.conversationId) {
      activeConversationId = state.conversationId;
    }
    if (state.snapshot?.projectId) selectedProjectId = state.snapshot.projectId;
    if (state.snapshot?.sheetId) selectedSheetId = state.snapshot.sheetId;
    if (state.snapshot?.nodes) syncNodeCollapseDefaults(state.snapshot.nodes);
    if (!selectedNodeId && state.binding?.primaryNodeId) {
      selectedNodeId = state.binding.primaryNodeId;
    }
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.displayMode) setCanvasMode(ctx.displayMode);
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  render();
};

async function boot() {
  render();
  try {
    await app.connect();
    setCanvasMode(app.getHostContext()?.displayMode);
    applyThemeFromContext();
    render();
    if (!state.snapshot && app.getHostCapabilities()?.serverTools) {
      await refreshState({ silent: true });
    }
    void startChangeLoop();
  } catch (err) {
    showToast(`宿主连接失败：${err instanceof Error ? err.message : String(err)}`, 'err', 0);
    render();
  }
}

void boot();
