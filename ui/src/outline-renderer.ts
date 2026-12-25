import { iconCheckBox, iconChevron } from './icons.ts';
import {
  getTodoCounts,
  isHarnessActive,
  stripInlineMarkdown,
} from './tree-layout.ts';
import type { SnapshotNode } from './types.ts';

export interface OutlineRenderOptions {
  visibleNodes: SnapshotNode[];
  selectedNodeId: string | null;
  boundNodeId: string | null;
  conversationId: string;
  matchedIds: Set<string>;
  hasQuery: boolean;
  hasChildren: Set<string>;
  collapsedIds: Set<string>;
  canToggleDone: boolean;
  onSelectNode: (nodeId: string) => void;
  onToggleCollapse: (nodeId: string) => void;
  onToggleDone: (node: SnapshotNode) => void;
}

function statusDotClass(status?: string): string {
  switch (status) {
    case 'running':
      return 'status-dot tone-info';
    case 'waiting':
      return 'status-dot tone-warn';
    case 'done':
      return 'status-dot tone-ok';
    case 'error':
      return 'status-dot tone-err';
    default:
      return 'status-dot tone-muted';
  }
}

export function renderOutlineView(container: HTMLElement, opts: OutlineRenderOptions): void {
  const wrap = document.createElement('div');
  wrap.className = 'outline-list';

  if (opts.visibleNodes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'outline-empty';
    empty.textContent = '无匹配节点';
    wrap.appendChild(empty);
    container.replaceChildren(wrap);
    return;
  }

  for (const node of opts.visibleNodes) {
    const isSelected = opts.selectedNodeId === node.id;
    const isBound = Boolean(opts.boundNodeId && node.id === opts.boundNodeId);
    const isMatch = opts.hasQuery && opts.matchedIds.has(node.id);
    const isOtherActive = Boolean(
      !isBound &&
        node.harness &&
        isHarnessActive(node) &&
        opts.conversationId &&
        node.harness.sessionId &&
        node.harness.sessionId !== opts.conversationId,
    );

    const row = document.createElement('div');
    row.className = [
      'outline-row',
      isSelected ? 'selected' : '',
      isBound ? 'bound' : '',
      isMatch ? 'match' : '',
    ]
      .filter(Boolean)
      .join(' ');
    row.dataset.nodeId = node.id;
    row.style.paddingLeft = `${8 + Math.min(node.depth, 7) * 16}px`;

    const hasKid = opts.hasChildren.has(node.id);
    const twisty = document.createElement('span');
    twisty.className = hasKid ? 'twisty clickable' : 'twisty';
    if (hasKid) {
      twisty.appendChild(iconChevron(opts.collapsedIds.has(node.id), 12));
      twisty.onclick = (e) => {
        e.stopPropagation();
        opts.onToggleCollapse(node.id);
      };
    } else {
      const dot = document.createElement('span');
      dot.className = 'twisty-dot';
      twisty.appendChild(dot);
    }
    row.appendChild(twisty);

    if (node.isTask) {
      const chk = document.createElement('button');
      chk.type = 'button';
      chk.className = `outline-chk${node.isDone ? ' done' : ''}`;
      chk.disabled = !opts.canToggleDone;
      chk.title = node.isDone ? '标记未完成' : '标记完成';
      chk.appendChild(iconCheckBox(Boolean(node.isDone), 14));
      chk.onclick = (e) => {
        e.stopPropagation();
        if (opts.canToggleDone) opts.onToggleDone(node);
      };
      row.appendChild(chk);
    }

    const title = document.createElement('span');
    title.className = `outline-title${node.isDone ? ' done' : ''}`;
    const clean = stripInlineMarkdown(node.title || node.rawTitle || node.id);
    title.textContent = clean || '未命名节点';
    title.title = `${clean} (${node.id})`;
    row.appendChild(title);

    const meta = document.createElement('span');
    meta.className = 'outline-meta num';
    if (node.harness) {
      const dot = document.createElement('span');
      dot.className = statusDotClass(node.harness.status);
      meta.appendChild(dot);
      const { done, total } = getTodoCounts(node);
      if (total > 0) {
        const count = document.createElement('span');
        count.textContent = `${done}/${total}`;
        meta.appendChild(count);
      }
    } else if (node.taskProgress && node.taskProgress.total > 0) {
      const count = document.createElement('span');
      count.textContent = `${node.taskProgress.done}/${node.taskProgress.total}`;
      meta.appendChild(count);
    }
    if (isBound) {
      const tag = document.createElement('span');
      tag.className = 'badge badge-info';
      tag.textContent = '本对话';
      meta.appendChild(tag);
    } else if (isOtherActive) {
      const tag = document.createElement('span');
      tag.className = 'badge badge-muted';
      tag.textContent = '他会话';
      meta.appendChild(tag);
    }

    if (meta.childElementCount > 0) {
      row.appendChild(meta);
    }

    row.onclick = () => opts.onSelectNode(node.id);
    wrap.appendChild(row);
  }

  container.replaceChildren(wrap);
}
