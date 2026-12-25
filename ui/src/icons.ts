// Uniform 1.5px stroke monochrome SVG icons (zero Emoji, zero innerHTML).

const SVG_NS = 'http://www.w3.org/2000/svg';

function createIcon(
  size: number,
  className: string,
  elements: Array<{ tag: 'path' | 'rect' | 'circle' | 'line'; attrs: Record<string, string | number> }>,
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className ? `ico ${className}` : 'ico');

  for (const item of elements) {
    const node = document.createElementNS(SVG_NS, item.tag);
    for (const [k, v] of Object.entries(item.attrs)) {
      node.setAttribute(k, String(v));
    }
    svg.appendChild(node);
  }
  return svg;
}

export function iconRefresh(size = 13): SVGSVGElement {
  return createIcon(size, 'ico-refresh', [
    { tag: 'path', attrs: { d: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9' } },
    { tag: 'path', attrs: { d: 'M13.5 3.5V6.5H10.5' } },
  ]);
}

export function iconClose(size = 13): SVGSVGElement {
  return createIcon(size, 'ico-close', [
    { tag: 'path', attrs: { d: 'M4 4l8 8' } },
    { tag: 'path', attrs: { d: 'M12 4l-8 8' } },
  ]);
}

export function iconPaperclip(size = 12): SVGSVGElement {
  return createIcon(size, 'ico-paperclip', [
    {
      tag: 'path',
      attrs: {
        d: 'M10.8 4.8L5.7 9.9a1.6 1.6 0 0 1-2.3-2.3l5.5-5.5a2.8 2.8 0 1 1 4 4L7.2 11.8a4 4 0 1 1-5.6-5.6l5-5',
      },
    },
  ]);
}

export function iconChevron(collapsed: boolean, size = 12): SVGSVGElement {
  return createIcon(size, collapsed ? 'ico-chevron is-collapsed' : 'ico-chevron', [
    { tag: 'path', attrs: { d: collapsed ? 'M6 4l4 4-4 4' : 'M4 6l4 4 4-4' } },
  ]);
}

export function iconCheckBox(done: boolean, size = 14): SVGSVGElement {
  const parts: Array<{ tag: 'path' | 'rect'; attrs: Record<string, string | number> }> = [
    {
      tag: 'rect',
      attrs: { x: 2.25, y: 2.25, width: 11.5, height: 11.5, rx: 3 },
    },
  ];
  if (done) {
    parts.push({ tag: 'path', attrs: { d: 'M5.2 8.2l1.9 1.9 3.7-3.9' } });
  }
  return createIcon(size, done ? 'ico-check is-done' : 'ico-check', parts);
}

export function iconSearch(size = 12): SVGSVGElement {
  return createIcon(size, 'ico-search', [
    { tag: 'circle', attrs: { cx: 7, cy: 7, r: 4.25 } },
    { tag: 'path', attrs: { d: 'M10.2 10.2L13.2 13.2' } },
  ]);
}

export function iconPlus(size = 12): SVGSVGElement {
  return createIcon(size, 'ico-plus', [
    { tag: 'path', attrs: { d: 'M8 3.5v9' } },
    { tag: 'path', attrs: { d: 'M3.5 8h9' } },
  ]);
}

export function iconMinus(size = 12): SVGSVGElement {
  return createIcon(size, 'ico-minus', [
    { tag: 'path', attrs: { d: 'M3.5 8h9' } },
  ]);
}

export function iconCrosshair(size = 12): SVGSVGElement {
  return createIcon(size, 'ico-crosshair', [
    { tag: 'circle', attrs: { cx: 8, cy: 8, r: 4.25 } },
    { tag: 'path', attrs: { d: 'M8 2v2' } },
    { tag: 'path', attrs: { d: 'M8 12v2' } },
    { tag: 'path', attrs: { d: 'M2 8h2' } },
    { tag: 'path', attrs: { d: 'M12 8h2' } },
  ]);
}

export function iconFit(size = 12): SVGSVGElement {
  return createIcon(size, 'ico-fit', [
    { tag: 'path', attrs: { d: 'M2.5 6V3.5a1 1 0 0 1 1-1H6' } },
    { tag: 'path', attrs: { d: 'M10 2.5h2.5a1 1 0 0 1 1 1V6' } },
    { tag: 'path', attrs: { d: 'M13.5 10v2.5a1 1 0 0 1-1 1H10' } },
    { tag: 'path', attrs: { d: 'M6 13.5H3.5a1 1 0 0 1-1-1V10' } },
  ]);
}
