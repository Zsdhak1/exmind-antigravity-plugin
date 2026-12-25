import { iconCrosshair, iconFit, iconMinus, iconPlus } from './icons.ts';
import {
  computeFitTransform,
  computeFocusTransform,
  computeTreeLayout,
  getAncestorIds,
  getTodoCounts,
  isHarnessActive,
  stripInlineMarkdown,
  truncateText,
} from './tree-layout.ts';
import type { CameraTransform, SnapshotNode, TreeLayoutResult } from './types.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

export interface GraphRenderOptions {
  allNodes: SnapshotNode[];
  visibleNodes: SnapshotNode[];
  rootNodeId: string;
  selectedNodeId: string | null;
  boundNodeId: string | null;
  conversationId: string;
  matchedIds: Set<string>;
  hasQuery: boolean;
  collapsedIds: Set<string>;
  canToggleDone: boolean;
  onSelectNode: (nodeId: string) => void;
  onToggleCollapse: (nodeId: string) => void;
  onToggleDone: (node: SnapshotNode) => void;
  onFocusBound: () => void;
}

export interface GraphController {
  mount: (container: HTMLElement) => void;
  update: (opts: GraphRenderOptions) => void;
  focusNode: (nodeId: string, scale?: number) => boolean;
  fitAll: () => void;
  resetCameraFlag: () => void;
}

function statusStrokeColor(status?: string): string {
  switch (status) {
    case 'running':
      return 'var(--ex-accent, #2e63ff)';
    case 'waiting':
      return 'var(--ex-warn, #b7791f)';
    case 'done':
      return 'var(--ex-ok, #2f855a)';
    case 'error':
      return 'var(--ex-err, #c53030)';
    default:
      return '';
  }
}

export function createGraphController(): GraphController {
  let host: HTMLElement | null = null;
  let wrapper: HTMLDivElement | null = null;
  let svg: SVGSVGElement | null = null;
  let viewportG: SVGGElement | null = null;
  let zoomLabel: HTMLSpanElement | null = null;
  let boundBtn: HTMLButtonElement | null = null;

  let camera: CameraTransform = { x: 24, y: 24, scale: 1 };
  let hasInitialCamera = false;
  let lastLayout: TreeLayoutResult | null = null;
  let lastOpts: GraphRenderOptions | null = null;

  let pointerActive = false;
  let activePointerId: number | null = null;
  let downX = 0;
  let downY = 0;
  let camStartX = 0;
  let camStartY = 0;
  let moved = false;
  let downTargetNodeId: string | null = null;
  let downAction: 'select' | 'toggle-done' | 'toggle-collapse' | null = null;

  function applyTransform() {
    if (!viewportG) return;
    viewportG.setAttribute(
      'transform',
      `translate(${camera.x.toFixed(1)} ${camera.y.toFixed(1)}) scale(${camera.scale.toFixed(3)})`,
    );
    if (zoomLabel) {
      zoomLabel.textContent = `${Math.round(camera.scale * 100)}%`;
    }
  }

  function getViewportSize(): { width: number; height: number } {
    const rect = wrapper?.getBoundingClientRect();
    return {
      width: rect && rect.width > 40 ? rect.width : 420,
      height: rect && rect.height > 40 ? rect.height : 320,
    };
  }

  function zoomBy(factor: number, anchorX?: number, anchorY?: number) {
    const { width, height } = getViewportSize();
    const ax = anchorX ?? width / 2;
    const ay = anchorY ?? height / 2;
    const nextScale = Math.max(0.25, Math.min(2.2, camera.scale * factor));
    const ratio = nextScale / camera.scale;
    camera = {
      x: ax - (ax - camera.x) * ratio,
      y: ay - (ay - camera.y) * ratio,
      scale: nextScale,
    };
    applyTransform();
  }

  function fitAll() {
    if (!lastLayout) return;
    const { width, height } = getViewportSize();
    camera = computeFitTransform(lastLayout.bounds, width, height, 24);
    hasInitialCamera = true;
    applyTransform();
  }

  function focusNode(nodeId: string, scale = 1): boolean {
    if (!lastLayout) return false;
    const target = lastLayout.nodeMap.get(nodeId);
    if (!target) return false;
    const { width, height } = getViewportSize();
    camera = computeFocusTransform(target, width, height, scale);
    hasInitialCamera = true;
    applyTransform();
    return true;
  }

  function ensureMounted(container: HTMLElement) {
    if (host === container && wrapper) return;
    host = container;
    wrapper = document.createElement('div');
    wrapper.className = 'graph-wrap';

    svg = svgEl('svg', {
      class: 'graph-svg',
      role: 'img',
      'aria-label': 'ExMind 思维导图',
    });
    viewportG = svgEl('g', { class: 'graph-viewport' });
    svg.appendChild(viewportG);

    const resetPointerState = (pointerId?: number) => {
      pointerActive = false;
      activePointerId = null;
      moved = false;
      downTargetNodeId = null;
      downAction = null;
      wrapper!.classList.remove('panning');
      if (pointerId !== undefined) {
        try {
          svg!.releasePointerCapture(pointerId);
        } catch {
          // ignore release error
        }
      }
    };

    svg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const targetEl = e.target as Element | null;
      const actionEl = targetEl?.closest?.('[data-action]') as Element | null;
      const nodeEl = targetEl?.closest?.('[data-node-id]') as Element | null;

      if (actionEl) {
        const rawAction = actionEl.getAttribute('data-action');
        downAction =
          rawAction === 'toggle-done' || rawAction === 'toggle-collapse'
            ? rawAction
            : 'select';
        downTargetNodeId =
          actionEl.getAttribute('data-node-id') ||
          nodeEl?.getAttribute('data-node-id') ||
          null;
      } else if (nodeEl) {
        downAction = 'select';
        downTargetNodeId = nodeEl.getAttribute('data-node-id') || null;
      } else {
        downAction = null;
        downTargetNodeId = null;
      }

      pointerActive = true;
      activePointerId = e.pointerId;
      moved = false;
      downX = e.clientX;
      downY = e.clientY;
      camStartX = camera.x;
      camStartY = camera.y;
      try {
        svg!.setPointerCapture(e.pointerId);
      } catch {
        // ignore capture error
      }
    });

    svg.addEventListener('pointermove', (e) => {
      if (!pointerActive || e.pointerId !== activePointerId) return;
      const dx = e.clientX - downX;
      const dy = e.clientY - downY;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      wrapper!.classList.add('panning');
      camera = { ...camera, x: camStartX + dx, y: camStartY + dy };
      applyTransform();
    });

    svg.addEventListener('pointerup', (e) => {
      if (!pointerActive || e.pointerId !== activePointerId) return;
      const wasMoved = moved;
      const action = downAction;
      const nodeId = downTargetNodeId;
      resetPointerState(e.pointerId);

      if (wasMoved || !nodeId || !lastOpts) return;
      if (action === 'toggle-collapse') {
        lastOpts.onToggleCollapse(nodeId);
      } else if (action === 'toggle-done') {
        if (lastOpts.canToggleDone) {
          const targetNode = lastOpts.allNodes.find((n) => n.id === nodeId);
          if (targetNode) lastOpts.onToggleDone(targetNode);
        }
      } else {
        lastOpts.onSelectNode(nodeId);
      }
    });

    svg.addEventListener('pointercancel', (e) => {
      if (!pointerActive || e.pointerId !== activePointerId) return;
      resetPointerState(e.pointerId);
    });

    svg.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = svg!.getBoundingClientRect();
        const ax = e.clientX - rect.left;
        const ay = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
        zoomBy(factor, ax, ay);
      },
      { passive: false },
    );

    const hud = document.createElement('div');
    hud.className = 'graph-hud';

    const zoomOut = document.createElement('button');
    zoomOut.type = 'button';
    zoomOut.className = 'hud-btn';
    zoomOut.appendChild(iconMinus(12));
    zoomOut.title = '缩小';
    zoomOut.onclick = () => zoomBy(1 / 1.2);

    zoomLabel = document.createElement('span');
    zoomLabel.className = 'hud-zoom num';
    zoomLabel.textContent = '100%';

    const zoomIn = document.createElement('button');
    zoomIn.type = 'button';
    zoomIn.className = 'hud-btn';
    zoomIn.appendChild(iconPlus(12));
    zoomIn.title = '放大';
    zoomIn.onclick = () => zoomBy(1.2);

    const fitBtn = document.createElement('button');
    fitBtn.type = 'button';
    fitBtn.className = 'hud-btn';
    fitBtn.append(iconFit(12), document.createTextNode('适应'));
    fitBtn.title = '适应全部节点';
    fitBtn.onclick = () => fitAll();

    boundBtn = document.createElement('button');
    boundBtn.type = 'button';
    boundBtn.className = 'hud-btn hud-btn-primary';
    boundBtn.append(iconCrosshair(12), document.createTextNode('定位'));
    boundBtn.title = '定位当前对话绑定节点';
    boundBtn.onclick = () => lastOpts?.onFocusBound();

    hud.append(zoomOut, zoomLabel, zoomIn, fitBtn, boundBtn);
    wrapper.append(svg, hud);
    container.replaceChildren(wrapper);
  }

  function update(opts: GraphRenderOptions) {
    lastOpts = opts;
    if (!wrapper || !viewportG) return;

    const highlightedPathIds = new Set<string>();
    if (opts.boundNodeId) {
      highlightedPathIds.add(opts.boundNodeId);
      for (const aid of getAncestorIds(opts.allNodes, opts.boundNodeId)) {
        highlightedPathIds.add(aid);
      }
    }

    const layout = computeTreeLayout(opts.visibleNodes, opts.rootNodeId, {
      allNodes: opts.allNodes,
      collapsedIds: opts.collapsedIds,
      highlightedPathIds,
    });
    lastLayout = layout;

    if (boundBtn) {
      boundBtn.style.display = opts.boundNodeId ? 'inline-flex' : 'none';
    }

    const frag = document.createDocumentFragment();

    // Empty notice
    if (layout.nodes.length === 0) {
      const empty = svgEl('text', {
        x: 24,
        y: 44,
        class: 'g-empty-text',
      });
      empty.textContent = '无匹配节点';
      frag.appendChild(empty);
      viewportG.replaceChildren(frag);
      applyTransform();
      return;
    }

    // 1. Edges
    const edgesG = svgEl('g', { class: 'graph-edges' });
    for (const edge of layout.edges) {
      edgesG.appendChild(
        svgEl('path', {
          d: edge.path,
          class: edge.isHighlighted ? 'g-edge g-edge-highlight' : 'g-edge',
        }),
      );
    }
    frag.appendChild(edgesG);

    // 2. Nodes
    const nodesG = svgEl('g', { class: 'graph-nodes' });
    for (const item of layout.nodes) {
      const { node, x, y, width, height, depth, hasChildren, hiddenDescendantCount } = item;
      const isSelected = opts.selectedNodeId === node.id;
      const isBound = Boolean(opts.boundNodeId && node.id === opts.boundNodeId);
      const isOtherActive = Boolean(
        !isBound &&
          node.harness &&
          isHarnessActive(node) &&
          opts.conversationId &&
          node.harness.sessionId &&
          node.harness.sessionId !== opts.conversationId,
      );
      const isMatch = opts.hasQuery && opts.matchedIds.has(node.id);
      const statusColor = statusStrokeColor(node.harness?.status);
      const { done: todoDone, total: todoTotal } = getTodoCounts(node);

      const classes = ['g-node'];
      if (depth === 0) classes.push('g-node-root');
      if (isSelected) classes.push('g-node-selected');
      if (isBound) classes.push('g-node-bound');
      if (isMatch) classes.push('g-node-match');
      if (isOtherActive) classes.push('g-node-other');

      const g = svgEl('g', {
        class: classes.join(' '),
        transform: `translate(${x} ${y})`,
        'data-node-id': node.id,
      });

      g.appendChild(
        svgEl('rect', {
          x: 0,
          y: 0,
          width,
          height,
          rx: depth === 0 ? 12 : 10,
          class: 'g-node-rect',
        }),
      );

      // Left status strip for nodes with harness status.
      if (statusColor) {
        g.appendChild(
          svgEl('rect', {
            x: 1,
            y: 8,
            width: 3,
            height: height - 16,
            rx: 1.5,
            fill: statusColor,
          }),
        );
      }

      // Optional clickable task checkbox.
      let textStartX = statusColor ? 12 : 10;
      if (node.isTask) {
        const chkG = svgEl('g', {
          class: opts.canToggleDone ? 'g-checkbox clickable' : 'g-checkbox',
          transform: `translate(${textStartX} ${todoTotal > 0 ? 11 : (height - 14) / 2})`,
          'data-action': 'toggle-done',
          'data-node-id': node.id,
        });
        chkG.appendChild(
          svgEl('rect', {
            x: 0,
            y: 0,
            width: 14,
            height: 14,
            rx: 3.5,
            class: node.isDone ? 'g-chk-box done' : 'g-chk-box',
          }),
        );
        if (node.isDone) {
          const tick = svgEl('path', {
            d: 'M 3 7 L 6 10 L 11 4',
            class: 'g-chk-tick',
          });
          chkG.appendChild(tick);
        }
        g.appendChild(chkG);
        textStartX += 20;
      }

      const maxChars = Math.max(8, Math.floor((width - textStartX - 10) / 11.5));
      const cleanTitle = stripInlineMarkdown(node.title || node.rawTitle || node.id);
      const label = svgEl('text', {
        x: textStartX,
        y: todoTotal > 0 ? 22 : height / 2 + 4,
        class: node.isDone ? 'g-node-title done' : 'g-node-title',
      });
      label.textContent = truncateText(cleanTitle || '(无标题)', maxChars);
      const titleTip = svgEl('title');
      titleTip.textContent = cleanTitle || node.id;
      g.appendChild(titleTip);
      g.appendChild(label);

      // Harness todo progress bar inside card.
      if (todoTotal > 0) {
        const barW = width - textStartX - 42;
        const ratio = Math.max(0, Math.min(1, todoDone / todoTotal));
        const barY = 40;
        g.appendChild(
          svgEl('rect', {
            x: textStartX,
            y: barY,
            width: Math.max(24, barW),
            height: 4,
            rx: 2,
            class: 'g-prog-track',
          }),
        );
        if (ratio > 0) {
          g.appendChild(
            svgEl('rect', {
              x: textStartX,
              y: barY,
              width: Math.max(4, Math.max(24, barW) * ratio),
              height: 4,
              rx: 2,
              fill: statusColor || 'var(--ex-accent, #2e63ff)',
            }),
          );
        }
        const countTxt = svgEl('text', {
          x: width - 8,
          y: 45,
          'text-anchor': 'end',
          class: 'g-prog-text',
        });
        countTxt.textContent = `${todoDone}/${todoTotal}`;
        g.appendChild(countTxt);
      }

      // Badge on top-right edge for bound / other-session nodes.
      if (isBound || isOtherActive) {
        const pillText = isBound ? '本对话' : '他会话';
        const pillW = 38;
        const pill = svgEl('g', {
          transform: `translate(${width - pillW - 4} -9)`,
        });
        pill.appendChild(
          svgEl('rect', {
            x: 0,
            y: 0,
            width: pillW,
            height: 16,
            rx: 8,
            class: isBound ? 'g-pill-bound' : 'g-pill-other',
          }),
        );
        const pt = svgEl('text', {
          x: pillW / 2,
          y: 11.5,
          'text-anchor': 'middle',
          class: isBound ? 'g-pill-bound-txt' : 'g-pill-other-txt',
        });
        pt.textContent = pillText;
        pill.appendChild(pt);
        g.appendChild(pill);
      }

      // Collapse / expand toggle button on right edge.
      if (hasChildren) {
        const collapsed = opts.collapsedIds.has(node.id);
        const toggleG = svgEl('g', {
          class: 'g-collapse',
          transform: `translate(${width + 11} ${height / 2})`,
          'data-action': 'toggle-collapse',
          'data-node-id': node.id,
        });
        toggleG.appendChild(
          svgEl('circle', {
            cx: 0,
            cy: 0,
            r: collapsed ? 9.5 : 8,
            class: collapsed ? 'g-collapse-bg collapsed' : 'g-collapse-bg',
          }),
        );
        const txt = svgEl('text', {
          x: 0,
          y: 3.5,
          'text-anchor': 'middle',
          class: 'g-collapse-txt',
        });
        txt.textContent = collapsed ? (hiddenDescendantCount > 0 ? `+${Math.min(hiddenDescendantCount, 99)}` : '+') : '−';
        toggleG.appendChild(txt);
        g.appendChild(toggleG);
      }

      nodesG.appendChild(g);
    }

    frag.appendChild(nodesG);
    viewportG.replaceChildren(frag);

    if (!hasInitialCamera) {
      if (opts.boundNodeId && layout.nodeMap.has(opts.boundNodeId)) {
        focusNode(opts.boundNodeId, 1);
      } else {
        fitAll();
      }
    } else {
      applyTransform();
    }
  }

  return {
    mount: ensureMounted,
    update,
    focusNode,
    fitAll,
    resetCameraFlag: () => {
      hasInitialCamera = false;
    },
  };
}
