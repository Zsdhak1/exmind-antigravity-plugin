// Pure tree filtering, O(N) horizontal layout, and camera helpers (zero DOM dependencies).

import type {
  CameraTransform,
  FilterMode,
  LayoutEdge,
  LayoutNode,
  SnapshotNode,
  TreeBounds,
  TreeLayoutResult,
} from './types.ts';

const ROOT_WIDTH = 190;
const NODE_WIDTH = 172;
const BASE_HEIGHT = 44;
const HARNESS_HEIGHT = 60;
const H_GAP = 44;
const V_GAP = 12;

export function stripInlineMarkdown(text: string): string {
  return String(text || '')
    .replace(/<[^>]+>/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function truncateText(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function getTodoCounts(node: SnapshotNode): { done: number; total: number; inProgressTitle: string } {
  const h = node.harness;
  if (!h) return { done: 0, total: 0, inProgressTitle: '' };
  if (Array.isArray(h.todos) && h.todos.length > 0) {
    let done = 0;
    let inProgressTitle = '';
    for (const item of h.todos) {
      const itemDone = item.isDone === true || item.status === 'done';
      if (itemDone) done += 1;
      else if (!inProgressTitle && item.status === 'in_progress') {
        inProgressTitle = item.title || '';
      }
    }
    if (!inProgressTitle) {
      const firstOpen = h.todos.find((t) => !(t.isDone === true || t.status === 'done'));
      if (firstOpen) inProgressTitle = firstOpen.title || '';
    }
    return { done, total: h.todos.length, inProgressTitle };
  }
  const total = typeof h.totalTodos === 'number' ? h.totalTodos : 0;
  const done = typeof h.doneTodos === 'number' ? h.doneTodos : 0;
  return { done, total, inProgressTitle: '' };
}

export function isHarnessActive(node: SnapshotNode): boolean {
  const status = node.harness?.status;
  return status === 'running' || status === 'waiting';
}

export function formatRelativeTime(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  const diffSec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (diffSec < 10) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay} 天前`;
}

export function buildNodeIndex(nodes: SnapshotNode[]): Map<string, SnapshotNode> {
  const map = new Map<string, SnapshotNode>();
  for (const n of nodes) {
    map.set(n.id, n);
  }
  return map;
}

export function buildChildrenIndex(nodes: SnapshotNode[]): Map<string, SnapshotNode[]> {
  const nodeMap = buildNodeIndex(nodes);
  const childrenMap = new Map<string, SnapshotNode[]>();

  for (const n of nodes) {
    if (Array.isArray(n.childrenIds) && n.childrenIds.length > 0) {
      const resolved: SnapshotNode[] = [];
      for (const cid of n.childrenIds) {
        const child = nodeMap.get(cid);
        if (child) resolved.push(child);
      }
      if (resolved.length > 0) {
        childrenMap.set(n.id, resolved);
      }
    }
  }

  // Fill any parent->child links missing from childrenIds (legacy server snapshots).
  for (const n of nodes) {
    if (!n.parentId || !nodeMap.has(n.parentId)) continue;
    let list = childrenMap.get(n.parentId);
    if (!list) {
      list = [];
      childrenMap.set(n.parentId, list);
    }
    if (!list.some((c) => c.id === n.id)) {
      list.push(n);
    }
  }

  return childrenMap;
}

export function getAncestorIds(nodes: SnapshotNode[], targetId?: string | null): Set<string> {
  const result = new Set<string>();
  if (!targetId) return result;
  const nodeMap = buildNodeIndex(nodes);
  let cur = nodeMap.get(targetId)?.parentId || null;
  let guard = 0;
  while (cur && guard < 128 && !result.has(cur)) {
    result.add(cur);
    cur = nodeMap.get(cur)?.parentId || null;
    guard += 1;
  }
  return result;
}

export function getSubtreeIds(nodes: SnapshotNode[], rootId: string): Set<string> {
  const result = new Set<string>();
  const childrenMap = buildChildrenIndex(nodes);
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (result.has(id)) continue;
    result.add(id);
    const children = childrenMap.get(id);
    if (children) {
      for (const c of children) stack.push(c.id);
    }
  }
  return result;
}

export function buildBreadcrumb(nodes: SnapshotNode[], targetId?: string | null): SnapshotNode[] {
  if (!targetId) return [];
  const nodeMap = buildNodeIndex(nodes);
  const chain: SnapshotNode[] = [];
  const seen = new Set<string>();
  let cur = nodeMap.get(targetId) || null;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentId ? nodeMap.get(cur.parentId) || null : null;
  }
  return chain;
}

export function matchesFilter(
  node: SnapshotNode,
  filter: FilterMode,
  boundNodeId?: string | null,
  conversationId?: string,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'bound':
      if (boundNodeId && node.id === boundNodeId) return true;
      return Boolean(
        conversationId &&
          node.harness?.sessionId &&
          node.harness.sessionId === conversationId,
      );
    case 'running':
      return node.harness?.status === 'running' || node.harness?.status === 'waiting';
    case 'undone':
      return Boolean(node.isTask && !node.isDone);
    case 'error':
      return node.harness?.status === 'error';
    default:
      return true;
  }
}

export function filterVisibleNodes(
  nodes: SnapshotNode[],
  options: {
    query: string;
    filter: FilterMode;
    boundNodeId?: string | null;
    conversationId?: string;
    relatedBranchOnly: boolean;
    collapsedIds: Set<string>;
  },
): {
  visibleNodes: SnapshotNode[];
  matchedIds: Set<string>;
  hasChildren: Set<string>;
} {
  const nodeMap = buildNodeIndex(nodes);
  const hasChildren = new Set<string>();
  for (const n of nodes) {
    if (n.parentId && nodeMap.has(n.parentId)) {
      hasChildren.add(n.parentId);
    }
    if (Array.isArray(n.childrenIds) && n.childrenIds.length > 0) {
      hasChildren.add(n.id);
    }
  }

  const query = options.query.trim().toLowerCase();
  const hasQuery = query.length > 0;
  const hasFilter = options.filter !== 'all';

  let allowedSet: Set<string> | null = null;
  if (options.relatedBranchOnly) {
    const anchors = new Set<string>();
    if (options.boundNodeId && nodeMap.has(options.boundNodeId)) {
      anchors.add(options.boundNodeId);
    }
    for (const n of nodes) {
      if (
        options.conversationId &&
        n.harness?.sessionId &&
        n.harness.sessionId === options.conversationId
      ) {
        anchors.add(n.id);
      } else if (anchors.size === 0 && isHarnessActive(n)) {
        anchors.add(n.id);
      }
    }
    if (anchors.size > 0) {
      allowedSet = new Set<string>();
      for (const anchorId of anchors) {
        allowedSet.add(anchorId);
        for (const aid of getAncestorIds(nodes, anchorId)) allowedSet.add(aid);
        for (const sid of getSubtreeIds(nodes, anchorId)) allowedSet.add(sid);
      }
    }
  }

  const matchedIds = new Set<string>();
  const keepForQueryOrFilter = new Set<string>();

  if (hasQuery || hasFilter) {
    for (const n of nodes) {
      if (allowedSet && !allowedSet.has(n.id)) continue;
      const filterOk = matchesFilter(n, options.filter, options.boundNodeId, options.conversationId);
      if (!filterOk) continue;
      const cleanTitle = stripInlineMarkdown(n.title || n.rawTitle || '').toLowerCase();
      const noteText = String(n.note || '').toLowerCase();
      const sessionTitle = String(n.harness?.sessionTitle || '').toLowerCase();
      const queryOk =
        !hasQuery ||
        cleanTitle.includes(query) ||
        noteText.includes(query) ||
        sessionTitle.includes(query) ||
        n.id.toLowerCase().includes(query);
      if (queryOk) {
        matchedIds.add(n.id);
        keepForQueryOrFilter.add(n.id);
        for (const aid of getAncestorIds(nodes, n.id)) {
          keepForQueryOrFilter.add(aid);
        }
      }
    }
  }

  const ignoreCollapse = hasQuery || hasFilter;
  const visibleNodes: SnapshotNode[] = [];
  for (const n of nodes) {
    if (allowedSet && !allowedSet.has(n.id)) continue;
    if ((hasQuery || hasFilter) && !keepForQueryOrFilter.has(n.id)) continue;
    if (!ignoreCollapse) {
      let hidden = false;
      let cur = n.parentId;
      const seen = new Set<string>();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (options.collapsedIds.has(cur)) {
          hidden = true;
          break;
        }
        cur = nodeMap.get(cur)?.parentId || null;
      }
      if (hidden) continue;
    }
    visibleNodes.push(n);
  }

  return { visibleNodes, matchedIds, hasChildren };
}

function countHiddenDescendants(
  nodeId: string,
  allChildrenMap: Map<string, SnapshotNode[]>,
): number {
  let count = 0;
  const visited = new Set<string>([nodeId]);
  const stack = [...(allChildrenMap.get(nodeId) || [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    count += 1;
    const kids = allChildrenMap.get(cur.id);
    if (kids) {
      for (const k of kids) stack.push(k);
    }
  }
  return count;
}

export function computeTreeLayout(
  visibleNodes: SnapshotNode[],
  rootNodeId: string,
  options: {
    allNodes?: SnapshotNode[];
    collapsedIds?: Set<string>;
    highlightedPathIds?: Set<string>;
  } = {},
): TreeLayoutResult {
  const nodeMap = new Map<string, LayoutNode>();
  const layoutNodes: LayoutNode[] = [];
  const edges: LayoutEdge[] = [];

  if (visibleNodes.length === 0) {
    return {
      nodes: layoutNodes,
      edges,
      nodeMap,
      bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 },
    };
  }

  const allNodes = options.allNodes || visibleNodes;
  const collapsedIds = options.collapsedIds || new Set<string>();
  const highlighted = options.highlightedPathIds || new Set<string>();
  const allChildrenMap = buildChildrenIndex(allNodes);
  const visibleMap = buildNodeIndex(visibleNodes);
  const visibleChildrenMap = buildChildrenIndex(visibleNodes);

  const effectiveRootId = visibleMap.has(rootNodeId) ? rootNodeId : visibleNodes[0].id;
  const visited = new Set<string>();
  let cursorY = 0;

  function placeSubtree(node: SnapshotNode, depth: number): LayoutNode {
    visited.add(node.id);
    const width = depth === 0 ? ROOT_WIDTH : NODE_WIDTH;
    const { total: todoTotal } = getTodoCounts(node);
    const height = todoTotal > 0 ? HARNESS_HEIGHT : BASE_HEIGHT;
    const x = depth === 0 ? 0 : ROOT_WIDTH + H_GAP + (depth - 1) * (NODE_WIDTH + H_GAP);

    const visibleKids = (visibleChildrenMap.get(node.id) || []).filter((c) => !visited.has(c.id));
    const totalAllKids = (allChildrenMap.get(node.id) || []).length;
    const hiddenDescendantCount =
      collapsedIds.has(node.id) && totalAllKids > 0
        ? countHiddenDescendants(node.id, allChildrenMap)
        : 0;

    let y = 0;
    const placedKids: LayoutNode[] = [];
    if (visibleKids.length === 0) {
      y = cursorY;
      cursorY += height + V_GAP;
    } else {
      for (const kid of visibleKids) {
        placedKids.push(placeSubtree(kid, depth + 1));
      }
      const firstKid = placedKids[0];
      const lastKid = placedKids[placedKids.length - 1];
      const kidsMidY = (firstKid.y + lastKid.y + lastKid.height) / 2;
      y = kidsMidY - height / 2;
    }

    const laid: LayoutNode = {
      node,
      x,
      y,
      width,
      height,
      depth,
      hasChildren: totalAllKids > 0 || visibleKids.length > 0,
      hiddenDescendantCount,
    };
    layoutNodes.push(laid);
    nodeMap.set(node.id, laid);

    for (const kid of placedKids) {
      const x1 = laid.x + laid.width;
      const y1 = laid.y + laid.height / 2;
      const x2 = kid.x;
      const y2 = kid.y + kid.height / 2;
      const mx = (x1 + x2) / 2;
      edges.push({
        fromId: laid.node.id,
        toId: kid.node.id,
        path: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`,
        isHighlighted: highlighted.has(laid.node.id) && highlighted.has(kid.node.id),
      });
    }

    return laid;
  }

  const rootNode = visibleMap.get(effectiveRootId)!;
  placeSubtree(rootNode, 0);

  // Place any detached visible nodes cleanly below the main tree.
  for (const n of visibleNodes) {
    if (!visited.has(n.id)) {
      placeSubtree(n, n.parentId && visibleMap.has(n.parentId) ? 1 : 0);
    }
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const l of layoutNodes) {
    if (l.x < minX) minX = l.x;
    if (l.y < minY) minY = l.y;
    if (l.x + l.width > maxX) maxX = l.x + l.width;
    if (l.y + l.height > maxY) maxY = l.y + l.height;
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 0;
    maxY = 0;
  }

  const bounds: TreeBounds = {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };

  return { nodes: layoutNodes, edges, nodeMap, bounds };
}

export function computeFocusTransform(
  target: LayoutNode,
  viewportWidth: number,
  viewportHeight: number,
  scale = 1,
): CameraTransform {
  const safeScale = Math.max(0.25, Math.min(2.2, scale));
  const cx = target.x + target.width / 2;
  const cy = target.y + target.height / 2;
  return {
    x: viewportWidth / 2 - cx * safeScale,
    y: viewportHeight / 2 - cy * safeScale,
    scale: safeScale,
  };
}

export function computeFitTransform(
  bounds: TreeBounds,
  viewportWidth: number,
  viewportHeight: number,
  padding = 24,
): CameraTransform {
  if (bounds.width <= 0 || bounds.height <= 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return { x: padding, y: padding, scale: 1 };
  }
  const availW = Math.max(40, viewportWidth - padding * 2);
  const availH = Math.max(40, viewportHeight - padding * 2);
  const scale = Math.max(0.35, Math.min(1.15, Math.min(availW / bounds.width, availH / bounds.height)));
  const cx = bounds.minX + bounds.width / 2;
  const cy = bounds.minY + bounds.height / 2;
  return {
    x: viewportWidth / 2 - cx * scale,
    y: viewportHeight / 2 - cy * scale,
    scale,
  };
}
