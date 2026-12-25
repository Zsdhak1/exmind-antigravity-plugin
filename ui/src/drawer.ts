import { iconCheckBox, iconClose, iconPaperclip } from './icons.ts';
import {
  buildBreadcrumb,
  formatRelativeTime,
  getTodoCounts,
  stripInlineMarkdown,
} from './tree-layout.ts';
import type { NodeAttachment, SnapshotNode } from './types.ts';

export interface DrawerOptions {
  allNodes: SnapshotNode[];
  node: SnapshotNode | null;
  isOnline: boolean;
  isLegacyServer: boolean;
  conversationId: string;
  boundNodeId: string | null;
  canServerTools: boolean;
  canUpdateContext: boolean;
  canSendMessage: boolean;
  busy: boolean;
  pendingBindConfirm: boolean;
  pendingTakeover: { nodeId: string; message: string } | null;
  addChildOpen: boolean;
  todosExpanded: boolean;
  onClose: () => void;
  onToggleDone: (node: SnapshotNode) => void;
  onAttachContext: (node: SnapshotNode) => void;
  onSendAdvance: (node: SnapshotNode) => void;
  onBindHere: (node: SnapshotNode, forceTakeover?: boolean) => void;
  onCancelBindConfirm: () => void;
  onUnbindHere: (node: SnapshotNode) => void;
  onFocusDesktop: (node: SnapshotNode) => void;
  onOpenAttachment: (att: NodeAttachment) => void;
  onToggleAddChild: () => void;
  onSubmitAddChild: (parent: SnapshotNode, title: string, isTask: boolean) => void;
  onToggleTodosExpanded: () => void;
}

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

function statusBadgeTone(status?: string): 'ok' | 'warn' | 'err' | 'info' | 'muted' {
  switch (status) {
    case 'running':
      return 'info';
    case 'waiting':
      return 'warn';
    case 'done':
      return 'ok';
    case 'error':
      return 'err';
    default:
      return 'muted';
  }
}

function statusLabel(status?: string): string {
  switch (status) {
    case 'running':
      return '进行中';
    case 'waiting':
      return '等待中';
    case 'done':
      return '已达成';
    case 'error':
      return '异常';
    default:
      return '空闲';
  }
}

export function renderNodeDrawer(container: HTMLElement, opts: DrawerOptions): void {
  const node = opts.node;
  if (!node) {
    container.replaceChildren();
    container.style.display = 'none';
    return;
  }

  container.style.display = 'flex';
  const drawer = el('div', 'drawer');

  // ── Header: Breadcrumb + Title + Close ──
  const head = el('div', 'drawer-head');
  const titleWrap = el('div', 'drawer-title-wrap');

  const crumbs = buildBreadcrumb(opts.allNodes, node.id);
  if (crumbs.length > 1) {
    const crumbText = crumbs
      .slice(0, -1)
      .map((c) => stripInlineMarkdown(c.title || c.id))
      .join(' / ');
    const crumbEl = el('div', 'drawer-crumb', crumbText);
    crumbEl.title = crumbText;
    titleWrap.appendChild(crumbEl);
  }

  const titleRow = el('div', 'drawer-title-row');
  if (node.isTask) {
    const chk = el('button', `outline-chk${node.isDone ? ' done' : ''}`);
    chk.type = 'button';
    chk.disabled = !opts.isOnline || !opts.canServerTools || opts.busy;
    chk.title = node.isDone ? '标记未完成' : '标记完成';
    chk.appendChild(iconCheckBox(Boolean(node.isDone), 14));
    chk.onclick = () => opts.onToggleDone(node);
    titleRow.appendChild(chk);
  }
  const cleanTitle = stripInlineMarkdown(node.title || node.rawTitle || node.id);
  titleRow.appendChild(el('span', 'drawer-title', cleanTitle || '未命名节点'));
  titleWrap.appendChild(titleRow);
  head.appendChild(titleWrap);

  const closeBtn = el('button', 'icon-btn');
  closeBtn.type = 'button';
  closeBtn.title = '收起详情';
  closeBtn.appendChild(iconClose(13));
  closeBtn.onclick = () => opts.onClose();
  head.appendChild(closeBtn);
  drawer.appendChild(head);

  // ── Harness Status Panel ──
  if (node.harness) {
    const h = node.harness;
    const hCard = el('div', 'drawer-harness');
    const hTop = el('div', 'drawer-harness-top');
    const badge = el('span', `badge badge-${statusBadgeTone(h.status)}`, statusLabel(h.status));
    hTop.appendChild(badge);
    const label = h.sessionTitle || h.harnessName || h.sessionId || '';
    const sessionEl = el('span', 'drawer-session-label', label);
    sessionEl.title = `${h.harnessName || ''} ${h.sessionId || ''}`.trim();
    hTop.appendChild(sessionEl);
    hTop.appendChild(el('span', 'muted num', formatRelativeTime(h.updatedAt)));
    hCard.appendChild(hTop);

    const { done, total, inProgressTitle } = getTodoCounts(node);
    if (total > 0) {
      const progRow = el('div', 'prog-row');
      const track = el('div', 'prog-track');
      const fill = el('div', `prog-fill tone-${statusBadgeTone(h.status)}`);
      fill.style.width = `${Math.round((done / total) * 100)}%`;
      track.appendChild(fill);
      progRow.appendChild(track);
      progRow.appendChild(el('span', 'muted num', `${done}/${total}`));
      hCard.appendChild(progRow);
    }
    if (inProgressTitle) {
      const cur = el('div', 'drawer-current-todo', `当前步骤 · ${inProgressTitle}`);
      cur.title = inProgressTitle;
      hCard.appendChild(cur);
    }
    if (h.summary) {
      hCard.appendChild(el('div', 'drawer-summary', h.summary));
    }
    if (Array.isArray(h.todos) && h.todos.length > 0) {
      const toggleTodos = el(
        'button',
        'link-btn num',
        opts.todosExpanded ? '收起待办' : `展开待办 (${h.todos.length})`,
      );
      toggleTodos.type = 'button';
      toggleTodos.onclick = () => opts.onToggleTodosExpanded();
      hCard.appendChild(toggleTodos);

      if (opts.todosExpanded) {
        const list = el('div', 'todo-list');
        for (const todo of h.todos) {
          const isDone = todo.isDone === true || todo.status === 'done';
          const isInProg = !isDone && todo.status === 'in_progress';
          const row = el('div', `todo-item${isDone ? ' done' : isInProg ? ' active' : ''}`);
          if (isInProg) {
            row.appendChild(el('span', 'status-dot tone-info'));
          } else {
            row.appendChild(iconCheckBox(isDone, 12));
          }
          row.appendChild(el('span', '', todo.title));
          list.appendChild(row);
        }
        hCard.appendChild(list);
      }
    }
    drawer.appendChild(hCard);
  }

  // ── Note ──
  if (node.note && node.note.trim()) {
    drawer.appendChild(el('div', 'drawer-note', node.note.trim()));
  }

  // ── Attachments (monochrome vector icon, zero Emoji) ──
  if (Array.isArray(node.attachments) && node.attachments.length > 0) {
    const attRow = el('div', 'att-row');
    for (const att of node.attachments) {
      const chip = el('button', 'chip-btn');
      chip.type = 'button';
      chip.title = att.localPath || att.webFallbackUrl || att.name;
      chip.disabled = !att.localPath;
      chip.append(iconPaperclip(12), el('span', '', att.name));
      chip.onclick = () => opts.onOpenAttachment(att);
      attRow.appendChild(chip);
    }
    drawer.appendChild(attRow);
  }

  // ── Conflict / Rebind Confirmation Banners ──
  if (opts.pendingTakeover && opts.pendingTakeover.nodeId === node.id) {
    const warn = el('div', 'inline-alert warn');
    warn.appendChild(el('span', '', opts.pendingTakeover.message));
    const forceBtn = el('button', 'btn btn-danger', '强制接管');
    forceBtn.type = 'button';
    forceBtn.disabled = opts.busy;
    forceBtn.onclick = () => opts.onBindHere(node, true);
    warn.appendChild(forceBtn);
    drawer.appendChild(warn);
  } else if (opts.pendingBindConfirm) {
    const info = el('div', 'inline-alert info');
    info.appendChild(el('span', '', '确认将本对话改绑到此节点'));
    const okBtn = el('button', 'btn btn-primary', '确认改绑');
    okBtn.type = 'button';
    okBtn.disabled = opts.busy;
    okBtn.onclick = () => opts.onBindHere(node, false);
    const cancelBtn = el('button', 'btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.onclick = () => opts.onCancelBindConfirm();
    info.append(okBtn, cancelBtn);
    drawer.appendChild(info);
  }

  // ── Action Bar (capability-gated) ──
  const actions = el('div', 'btn-row');
  const isBoundHere = Boolean(opts.boundNodeId && opts.boundNodeId === node.id);

  if (opts.canUpdateContext) {
    const ctxBtn = el('button', 'btn btn-primary', '引用到对话');
    ctxBtn.type = 'button';
    ctxBtn.onclick = () => opts.onAttachContext(node);
    actions.appendChild(ctxBtn);
  }

  if (opts.canSendMessage) {
    const runBtn = el('button', 'btn', '推进节点');
    runBtn.type = 'button';
    runBtn.onclick = () => opts.onSendAdvance(node);
    actions.appendChild(runBtn);
  }

  if (opts.canServerTools && opts.conversationId) {
    if (isBoundHere) {
      const unbindBtn = el('button', 'btn', '解除绑定');
      unbindBtn.type = 'button';
      unbindBtn.disabled = opts.busy || !opts.isOnline;
      unbindBtn.onclick = () => opts.onUnbindHere(node);
      actions.appendChild(unbindBtn);
    } else {
      const bindBtn = el('button', 'btn', opts.boundNodeId ? '改绑到此' : '绑定对话');
      bindBtn.type = 'button';
      bindBtn.disabled = opts.busy;
      bindBtn.onclick = () => opts.onBindHere(node, false);
      actions.appendChild(bindBtn);
    }
  }

  if (opts.canServerTools) {
    const focusBtn = el('button', 'btn', '桌面定位');
    focusBtn.type = 'button';
    focusBtn.disabled = opts.busy || !opts.isOnline || opts.isLegacyServer;
    focusBtn.title = opts.isLegacyServer ? '桌面端 v1.2.0 支持定位' : '在 ExMind 桌面端高亮此节点';
    focusBtn.onclick = () => opts.onFocusDesktop(node);
    actions.appendChild(focusBtn);

    const addBtn = el('button', 'btn', '新增子节点');
    addBtn.type = 'button';
    addBtn.disabled = opts.busy || !opts.isOnline;
    addBtn.onclick = () => opts.onToggleAddChild();
    actions.appendChild(addBtn);
  }

  drawer.appendChild(actions);

  // ── Inline Add Child Form ──
  if (opts.addChildOpen) {
    const form = el('form', 'add-child-form');
    const input = el('input', 'text-input') as HTMLInputElement;
    input.type = 'text';
    input.placeholder = '输入子节点标题';
    input.required = true;

    const chkLabel = el('label', 'chk-inline');
    const taskChk = el('input') as HTMLInputElement;
    taskChk.type = 'checkbox';
    taskChk.checked = true;
    chkLabel.append(taskChk, el('span', '', '任务'));

    const submitBtn = el('button', 'btn btn-primary', '添加');
    submitBtn.type = 'submit';
    submitBtn.disabled = opts.busy;

    form.onsubmit = (e) => {
      e.preventDefault();
      const title = input.value.trim();
      if (!title) return;
      opts.onSubmitAddChild(node, title, taskChk.checked);
    };
    form.append(input, chkLabel, submitBtn);
    drawer.appendChild(form);
    queueMicrotask(() => input.focus());
  }

  container.replaceChildren(drawer);
}
