import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildBreadcrumb,
  computeFitTransform,
  computeFocusTransform,
  computeTreeLayout,
  filterVisibleNodes,
} from '../ui/src/tree-layout.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(__dirname, '..');
const bridgePath = join(pluginRoot, 'dist', 'bridge.cjs');
const sidebarHtmlPath = join(pluginRoot, 'dist', 'ui', 'sidebar.html');

function generateTree(totalCount) {
  const nodes = [];
  const childrenMap = new Map();
  const root = {
    id: 'root',
    parentId: null,
    childrenIds: [],
    depth: 0,
    title: 'Root Map',
    isTask: false,
    isDone: false,
  };
  nodes.push(root);
  childrenMap.set('root', root.childrenIds);

  for (let i = 1; i < totalCount; i += 1) {
    const parentIdx = Math.floor((i - 1) / 4);
    const parent = nodes[parentIdx];
    const id = `n_${i}`;
    const node = {
      id,
      parentId: parent.id,
      childrenIds: [],
      depth: parent.depth + 1,
      title: `Node ${i} 任务节点`,
      isTask: i % 2 === 0,
      isDone: i % 6 === 0,
      ...(i === 5
        ? {
            harness: {
              sessionId: 'conv-bound',
              status: 'running',
              todos: [
                { title: 'Step 1', isDone: true, status: 'done' },
                { title: 'Step 2', isDone: false, status: 'in_progress' },
              ],
            },
          }
        : {}),
      ...(i === 7 ? { harness: { sessionId: 'conv-err', status: 'error' } } : {}),
    };
    parent.childrenIds.push(id);
    nodes.push(node);
    childrenMap.set(id, node.childrenIds);
  }
  return nodes;
}

function measureP95(fn, runs = 20) {
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1)];
}

class StdioMcpClient {
  constructor(args) {
    this.proc = spawn(process.execPath, [bridgePath, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer } = this.pending.get(msg.id);
          clearTimeout(timer);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
          else res(msg.result);
        }
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (c) => {
      this.stderr += c;
    });
  }

  request(method, params = {}, timeoutMs = 5000) {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`Timeout waiting for ${method} (stderr=${this.stderr})`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async close() {
    if (this.proc.exitCode !== null) return;
    this.proc.stdin.end();
    await new Promise((r) => {
      const t = setTimeout(() => {
        this.proc.kill('SIGTERM');
        r();
      }, 800);
      this.proc.once('exit', () => {
        clearTimeout(t);
        r();
      });
    });
  }
}

function createMockServer() {
  let rev = 1;
  let seq = 1;
  const nodes = {
    root: { id: 'root', parentId: null, childrenIds: ['a1', 'a2'], title: 'Project A', isTask: false, isDone: false },
    a1: { id: 'a1', parentId: 'root', childrenIds: [], title: 'Node A1', isTask: true, isDone: false, note: 'detail note' },
    a2: { id: 'a2', parentId: 'root', childrenIds: [], title: 'Node A2', isTask: true, isDone: false },
  };

  function writeJson(res, code, data) {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  function readBody(req) {
    return new Promise((r) => {
      let b = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { b += c; });
      req.on('end', () => r(b));
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      return writeJson(res, 200, {
        ok: true,
        service: 'exmind-local-mcp',
        version: '1.2.0',
        capabilities: ['multi_project', 'multi_sheet', 'snapshot_304', 'sse_events', 'find_bindings', 'focus_node', 'node_toggle_done'],
        revision: rev,
        activeProjectId: 'proj_a',
        activeSheetId: 'sheet_1',
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/projects') {
      return writeJson(res, 200, {
        ok: true,
        revision: rev,
        activeProjectId: 'proj_a',
        activeProjectName: 'Project A',
        projects: [{ id: 'proj_a', name: 'Project A', nodeCount: Object.keys(nodes).length }],
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/map/snapshot') {
      const list = Object.values(nodes).map((n) => ({ ...n, depth: n.parentId ? 1 : 0 }));
      return writeJson(res, 200, {
        ok: true,
        source: 'live_desktop',
        projectId: 'proj_a',
        projectName: 'Project A',
        sheetId: 'sheet_1',
        sheetTitle: '画布 1',
        sheets: [{ id: 'sheet_1', title: '画布 1', nodeCount: list.length }],
        rootNodeId: 'root',
        revision: rev,
        projectRevision: rev,
        snapshotRevision: rev,
        nodeCount: list.length,
        nodes: list,
      });
    }
    if (req.method === 'POST' && url.pathname === '/mcp') {
      const rpc = JSON.parse(await readBody(req));
      const tool = rpc.params?.name;
      const args = rpc.params?.arguments || {};
      let payload = { ok: false, error: `unsupported ${tool}` };
      if (tool === 'bind_harness_session') {
        const node = nodes[args.nodeId || 'root'];
        if (!node) payload = { ok: false, code: 'NODE_NOT_FOUND', error: 'missing' };
        else if (node.harness && node.harness.sessionId !== args.sessionId && node.harness.status === 'running' && !args.forceTakeover) {
          payload = { ok: false, code: 'SESSION_CONFLICT', error: 'occupied', existingHarness: node.harness };
        } else {
          rev += 1;
          node.harness = { harnessName: args.harnessName, sessionId: args.sessionId, status: args.status || 'running', todos: [] };
          payload = { ok: true, projectId: 'proj_a', sheetId: 'sheet_1', nodeId: node.id, revision: rev, harness: node.harness };
        }
      } else if (tool === 'unbind_harness_session') {
        const node = nodes[args.nodeId || 'root'];
        if (node) delete node.harness;
        rev += 1;
        payload = { ok: true, projectId: 'proj_a', sheetId: 'sheet_1', nodeId: args.nodeId, revision: rev };
      } else if (tool === 'add_child_nodes') {
        const parent = nodes[args.parentNodeId || 'root'];
        const added = [];
        for (const item of args.nodes || []) {
          const id = `new_${seq++}`;
          nodes[id] = { id, parentId: parent.id, childrenIds: [], title: item.title, isTask: Boolean(item.isTask), isDone: false, note: item.note || '' };
          parent.childrenIds.push(id);
          added.push(id);
        }
        rev += 1;
        payload = { ok: true, projectId: 'proj_a', sheetId: 'sheet_1', parentNodeId: parent.id, addedCount: added.length, createdNodeIds: added, revision: rev };
      } else if (tool === 'get_node_context') {
        const node = nodes[args.nodeId || 'root'];
        payload = node
          ? { ok: true, projectId: 'proj_a', sheetId: 'sheet_1', nodeId: node.id, title: node.title, note: node.note || '' }
          : { ok: false, code: 'NODE_NOT_FOUND', error: 'missing' };
      }
      return writeJson(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: payload.ok === false },
      });
    }
    writeJson(res, 404, { ok: false });
  });

  return {
    listen: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))),
    close: () => new Promise((r) => server.close(() => r())),
  };
}

test('M2 Tree Layout Correctness, Filters & 200/1000-Node Performance SLO', () => {
  const nodes200 = generateTree(200);
  const nodes1000 = generateTree(1000);

  const p95_200 = measureP95(() => computeTreeLayout(nodes200, 'root'));
  const p95_1000 = measureP95(() => computeTreeLayout(nodes1000, 'root'));
  console.log(`[Layout P95] 200 nodes=${p95_200.toFixed(2)}ms | 1000 nodes=${p95_1000.toFixed(2)}ms`);

  assert.ok(p95_200 < 15, `200-node layout P95 too slow: ${p95_200.toFixed(2)}ms`);
  assert.ok(p95_1000 < 50, `1000-node layout P95 too slow: ${p95_1000.toFixed(2)}ms`);

  const layout = computeTreeLayout(nodes200, 'root');
  assert.equal(layout.nodes.length, 200);
  for (const item of layout.nodes) {
    assert.ok(Number.isFinite(item.x) && Number.isFinite(item.y), 'Coordinates must be finite');
  }

  // Verify leaf Y intervals never overlap.
  const leaves = layout.nodes.filter((l) => !l.hasChildren).sort((a, b) => a.y - b.y);
  for (let i = 1; i < leaves.length; i += 1) {
    assert.ok(
      leaves[i].y >= leaves[i - 1].y + leaves[i - 1].height - 0.01,
      `Leaf overlap between ${leaves[i - 1].node.id} and ${leaves[i].node.id}`,
    );
  }

  // Verify focus transform centers target node within <= 1px of viewport center.
  const target = layout.nodeMap.get('n_5');
  assert.ok(target);
  const cam = computeFocusTransform(target, 480, 360, 1);
  const screenCx = (target.x + target.width / 2) * cam.scale + cam.x;
  const screenCy = (target.y + target.height / 2) * cam.scale + cam.y;
  assert.ok(Math.abs(screenCx - 240) <= 1, `Center X drift: ${screenCx}`);
  assert.ok(Math.abs(screenCy - 180) <= 1, `Center Y drift: ${screenCy}`);

  const fitCam = computeFitTransform(layout.bounds, 480, 360, 24);
  assert.ok(fitCam.scale >= 0.35 && fitCam.scale <= 1.15);

  // Verify breadcrumb chain.
  const crumb = buildBreadcrumb(nodes200, 'n_5');
  assert.equal(crumb[0].id, 'root');
  assert.equal(crumb[crumb.length - 1].id, 'n_5');

  // Verify filters preserve ancestors and relatedBranchOnly hides unrelated nodes.
  const qRes = filterVisibleNodes(nodes200, {
    query: 'Node 5',
    filter: 'all',
    boundNodeId: 'n_5',
    conversationId: 'conv-bound',
    relatedBranchOnly: false,
    collapsedIds: new Set(['root']),
  });
  assert.ok(qRes.matchedIds.has('n_5'));
  assert.ok(qRes.visibleNodes.some((n) => n.id === 'root'));

  const runRes = filterVisibleNodes(nodes200, {
    query: '',
    filter: 'running',
    boundNodeId: 'n_5',
    conversationId: 'conv-bound',
    relatedBranchOnly: false,
    collapsedIds: new Set(),
  });
  assert.ok(runRes.matchedIds.has('n_5'));
  assert.ok(!runRes.matchedIds.has('n_7'));

  const errRes = filterVisibleNodes(nodes200, {
    query: '',
    filter: 'error',
    boundNodeId: 'n_5',
    conversationId: 'conv-bound',
    relatedBranchOnly: false,
    collapsedIds: new Set(),
  });
  assert.ok(errRes.matchedIds.has('n_7'));

  const undoneRes = filterVisibleNodes(nodes200, {
    query: '',
    filter: 'undone',
    boundNodeId: 'n_5',
    conversationId: 'conv-bound',
    relatedBranchOnly: false,
    collapsedIds: new Set(),
  });
  assert.ok(undoneRes.matchedIds.has('n_2'));

  const boundRes = filterVisibleNodes(nodes200, {
    query: '',
    filter: 'bound',
    boundNodeId: 'n_5',
    conversationId: 'conv-bound',
    relatedBranchOnly: false,
    collapsedIds: new Set(),
  });
  assert.deepEqual(Array.from(boundRes.matchedIds), ['n_5']);

  const branchRes = filterVisibleNodes(nodes200, {
    query: '',
    filter: 'all',
    boundNodeId: 'n_5',
    conversationId: 'conv-bound',
    relatedBranchOnly: true,
    collapsedIds: new Set(),
  });
  assert.ok(branchRes.visibleNodes.length < nodes200.length);
  assert.ok(branchRes.visibleNodes.some((n) => n.id === 'n_5'));
  assert.ok(!branchRes.visibleNodes.some((n) => n.id === 'n_7'));
});

test('M2 Bridge App Tools E2E (bind, conflict, takeover, unbind, add child, list, detail)', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m2-bridge-'));
  const mock = createMockServer();
  const port = await mock.listen();
  const client = new StdioMcpClient([`--data-dir=${tempDir}`, `--exmind-port=${port}`]);
  t.after(async () => {
    await client.close();
    await mock.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  client.notify('notifications/initialized');

  const bind1 = await client.request('tools/call', {
    name: 'app_bind_conversation',
    arguments: { conversationId: 'conv-1', projectId: 'proj_a', sheetId: 'sheet_1', nodeId: 'a1' },
  });
  assert.equal(bind1.structuredContent.ok, true);

  const conflict = await client.request('tools/call', {
    name: 'app_bind_conversation',
    arguments: { conversationId: 'conv-2', projectId: 'proj_a', sheetId: 'sheet_1', nodeId: 'a1' },
  });
  assert.equal(conflict.structuredContent.ok, false);
  assert.equal(conflict.structuredContent.code, 'SESSION_CONFLICT');

  const takeover = await client.request('tools/call', {
    name: 'app_bind_conversation',
    arguments: { conversationId: 'conv-2', projectId: 'proj_a', sheetId: 'sheet_1', nodeId: 'a1', forceTakeover: true },
  });
  assert.equal(takeover.structuredContent.ok, true);

  const listRes = await client.request('tools/call', { name: 'app_list_conversations', arguments: {} });
  assert.ok(listRes.structuredContent.sessions.length >= 2);

  const addRes = await client.request('tools/call', {
    name: 'app_add_child_node',
    arguments: { projectId: 'proj_a', sheetId: 'sheet_1', parentNodeId: 'a1', title: 'M2 新建子节点', isTask: true },
  });
  assert.equal(addRes.structuredContent.ok, true);
  assert.equal(addRes.structuredContent.addedCount, 1);

  const viewRes = await client.request('tools/call', {
    name: 'app_get_view_state',
    arguments: { conversationId: 'conv-2' },
  });
  assert.ok(viewRes.structuredContent.snapshot.nodes.some((n) => n.title === 'M2 新建子节点'));

  const unbindRes = await client.request('tools/call', {
    name: 'app_unbind_conversation',
    arguments: { conversationId: 'conv-2' },
  });
  assert.equal(unbindRes.structuredContent.ok, true);
});

test('M2 Single-File UI Bundle Integrity & CSP Audit', () => {
  const html = readFileSync(sidebarHtmlPath, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');
  console.log(`[UI Bundle] ${(bytes / 1024).toFixed(1)} KiB`);
  assert.ok(bytes > 10 * 1024 && bytes < 1.5 * 1024 * 1024, `Unexpected sidebar.html size: ${bytes}`);
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:\/\//i);
  assert.doesNotMatch(html, /<link[^>]+href=["']https?:\/\//i);
  assert.match(html, /--color-background-primary/);
  assert.match(html, /graph-svg/);
  assert.match(html, /outline-list/);
  assert.match(html, /updateModelContext/);
  assert.match(html, /data-node-id/);
  assert.match(html, /data-action/);
  assert.match(html, /tabular-nums/);
  assert.doesNotMatch(html, /if\s*\(\s*dragMoved\s*\)\s*return/);
  assert.doesNotMatch(html, /[📎✅⚠️🔥🚀✨]/u);
});
