import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(__dirname, '..');
const bridgePath = join(pluginRoot, 'dist', 'bridge.cjs');
const hookPath = join(pluginRoot, 'hooks', 'exmind-hook.mjs');
const hooksJsonPath = join(pluginRoot, 'hooks.json');

class StdioMcpClient {
  constructor(args, extraEnv = {}) {
    this.proc = spawn(process.execPath, [bridgePath, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv },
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
          if (msg.error) {
            rej(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
          } else {
            res(msg.result);
          }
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

function runHook(payload, dataDir) {
  const res = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, PLUGIN_DATA: dataDir },
    timeout: 5000,
  });
  assert.equal(res.status, 0, `Hook exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function createMockExMindServer({ legacy = false, supportsUpdateNodes = true, bootId = 'boot_1', initialRevision = 1, activeProjectId = 'proj_b' } = {}) {
  let revision = initialRevision;
  let currentActiveProjectId = activeProjectId;
  const sseClients = new Set();
  const recordedCalls = [];
  const projects = {
    proj_a: {
      id: 'proj_a',
      name: '项目 A',
      activeSheetId: 'sheet_1',
      sheets: [
        {
          id: 'sheet_1',
          title: '画布 1',
          rootNodeId: 'root',
          nodes: {
            root: { id: 'root', parentId: null, childrenIds: ['a1', 'a2'], title: '项目 A', isTask: false, isDone: false },
            a1: { id: 'a1', parentId: 'root', childrenIds: [], title: '任务 A1', isTask: true, isDone: false },
            a2: { id: 'a2', parentId: 'root', childrenIds: [], title: '任务 A2', isTask: true, isDone: false },
          },
        },
      ],
    },
    proj_b: {
      id: 'proj_b',
      name: '项目 B',
      activeSheetId: 'sheet_1',
      sheets: [
        {
          id: 'sheet_1',
          title: '画布 1',
          rootNodeId: 'root',
          nodes: {
            root: { id: 'root', parentId: null, childrenIds: ['b1'], title: '项目 B', isTask: false, isDone: false },
            b1: { id: 'b1', parentId: 'root', childrenIds: [], title: '任务 B1', isTask: true, isDone: false },
          },
        },
      ],
    },
  };

  function emitSse(eventData) {
    revision += 1;
    const payload = { ...eventData, revision };
    const frame = `event: change\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(sseClients)) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
    return revision;
  }

  function readBody(req) {
    return new Promise((resolveBody) => {
      let buf = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { buf += c; });
      req.on('end', () => resolveBody(buf));
    });
  }

  function writeJson(res, code, data) {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/health') {
      if (legacy) {
        return writeJson(res, 200, {
          ok: true,
          service: 'exmind-local-mcp',
          version: '1.1.0',
          activeProjectId: currentActiveProjectId,
          selectedNodeId: 'root',
        });
      }
      return writeJson(res, 200, {
        ok: true,
        service: 'exmind-local-mcp',
        version: '1.2.0',
        bootId,
        capabilities: [
          'multi_project',
          'multi_sheet',
          'snapshot_304',
          'sse_events',
          'find_bindings',
          'focus_node',
          'node_toggle_done',
          ...(supportsUpdateNodes ? ['update_nodes'] : []),
        ],
        revision,
        activeProjectId: currentActiveProjectId,
        activeSheetId: 'sheet_1',
        selectedNodeId: 'root',
      });
    }

    if (req.method === 'GET' && path === '/api/projects') {
      const active = projects.proj_b.sheets[0];
      return writeJson(res, 200, {
        ok: true,
        ...(legacy ? {} : { revision }),
        activeProjectId: 'proj_b',
        activeProjectName: '项目 B',
        projects: Object.values(projects).map((p) => ({ id: p.id, name: p.name, nodeCount: 3 })),
        activeOutline: Object.values(active.nodes).map((n) => ({
          id: n.id,
          parentId: n.parentId,
          depth: n.parentId ? 1 : 0,
          title: n.title,
          isTask: n.isTask,
          isDone: n.isDone,
          ...(n.harness ? { harness: n.harness } : {}),
        })),
      });
    }

    if (!legacy && req.method === 'GET' && path === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ bootId, revision })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (!legacy && req.method === 'GET' && path === '/api/map/snapshot') {
      const pid = url.searchParams.get('projectId') || 'proj_b';
      const sid = url.searchParams.get('sheetId') || 'sheet_1';
      const proj = projects[pid];
      if (!proj) return writeJson(res, 404, { ok: false, code: 'PROJECT_NOT_FOUND', error: 'no project' });
      const sheet = proj.sheets.find((s) => s.id === sid);
      if (!sheet) return writeJson(res, 404, { ok: false, code: 'SHEET_NOT_FOUND', error: 'no sheet' });
      const nodes = Object.values(sheet.nodes).map((n) => ({
        ...n,
        depth: n.parentId ? 1 : 0,
      }));
      return writeJson(res, 200, {
        ok: true,
        source: 'live_desktop',
        projectId: pid,
        projectName: proj.name,
        sheetId: sid,
        sheetTitle: sheet.title,
        sheets: proj.sheets.map((s) => ({ id: s.id, title: s.title, nodeCount: Object.keys(s.nodes).length })),
        rootNodeId: sheet.rootNodeId,
        revision,
        projectRevision: revision,
        snapshotRevision: revision,
        nodeCount: nodes.length,
        nodes,
      });
    }

    if (!legacy && req.method === 'GET' && path === '/api/bindings') {
      const sessionId = url.searchParams.get('sessionId') || '';
      const bindings = [];
      for (const proj of Object.values(projects)) {
        for (const sheet of proj.sheets) {
          for (const node of Object.values(sheet.nodes)) {
            if (!node.harness) continue;
            if (sessionId && node.harness.sessionId !== sessionId) continue;
            bindings.push({ projectId: proj.id, sheetId: sheet.id, nodeId: node.id, harness: node.harness });
          }
        }
      }
      return writeJson(res, 200, { ok: true, revision, bindings });
    }

    if (req.method === 'POST' && path === '/mcp') {
      const rpc = JSON.parse(await readBody(req));
      const toolName = rpc.params?.name;
      const args = rpc.params?.arguments || {};
      recordedCalls.push({ toolName, args });
      const pid = args.projectId || 'proj_b';
      const sid = args.sheetId || 'sheet_1';
      const proj = projects[pid];
      const sheet = proj?.sheets.find((s) => s.id === sid);
      const nid = args.nodeId || 'root';
      const node = sheet?.nodes[nid];
      let payload = { ok: false, code: 'NODE_NOT_FOUND', error: `missing ${pid}/${nid}` };

      if (toolName === 'bind_harness_session' && node) {
        if (
          node.harness &&
          node.harness.sessionId !== args.sessionId &&
          node.harness.status === 'running' &&
          !args.forceTakeover
        ) {
          payload = { ok: false, code: 'SESSION_CONFLICT', error: 'occupied', existingHarness: node.harness };
        } else {
          node.harness = {
            harnessName: args.harnessName || 'Antigravity',
            sessionId: args.sessionId || '',
            ...(args.sessionTitle ? { sessionTitle: args.sessionTitle } : {}),
            status: args.status || 'running',
            todos: args.todos || [],
          };
          const rev = emitSse({ type: 'harness_updated', projectId: pid, sheetId: sid, nodeId: nid });
          payload = { ok: true, projectId: pid, sheetId: sid, nodeId: nid, revision: rev, harness: node.harness };
        }
      } else if (toolName === 'update_harness_todos' && node) {
        node.harness = {
          ...(node.harness || {}),
          sessionId: args.sessionId || node.harness?.sessionId || '',
          ...(typeof args.sessionTitle === 'string' && args.sessionTitle.trim()
            ? { sessionTitle: args.sessionTitle.trim() }
            : {}),
          status: args.status || node.harness?.status || 'running',
          todos: args.todos || [],
        };
        const rev = emitSse({ type: 'harness_updated', projectId: pid, sheetId: sid, nodeId: nid });
        payload = { ok: true, projectId: pid, sheetId: sid, nodeId: nid, revision: rev, harness: node.harness };
      } else if (toolName === 'update_nodes') {
        if (!supportsUpdateNodes) {
          return writeJson(res, 200, {
            jsonrpc: '2.0',
            id: rpc.id,
            error: { code: -32601, message: 'Unknown tool: update_nodes' },
          });
        }
        if (!sheet) {
          payload = { ok: false, code: 'SHEET_NOT_FOUND', error: `missing ${pid}/${sid}` };
        } else {
          const updatedNodeIds = [];
          for (const u of args.updates || []) {
            const target = sheet.nodes[u.nodeId];
            if (target && typeof u.title === 'string') target.title = u.title;
            if (target && typeof u.isCollapsed === 'boolean') target.isCollapsed = u.isCollapsed;
            updatedNodeIds.push(u.nodeId);
          }
          const rev = emitSse({ type: 'nodes_updated', projectId: pid, sheetId: sid });
          payload = { ok: true, projectId: pid, sheetId: sid, updatedNodeIds, revision: rev, projectRevision: rev };
        }
      } else if (toolName === 'report_harness_result' && node) {
        node.harness = { ...(node.harness || {}), status: args.status, summary: args.summary };
        if (args.markNodeDone) { node.isTask = true; node.isDone = true; }
        const rev = emitSse({ type: 'harness_updated', projectId: pid, sheetId: sid, nodeId: nid });
        payload = { ok: true, projectId: pid, sheetId: sid, nodeId: nid, revision: rev, harness: node.harness };
      } else if (toolName === 'unbind_harness_session' && node) {
        delete node.harness;
        const rev = emitSse({ type: 'harness_updated', projectId: pid, sheetId: sid, nodeId: nid });
        payload = { ok: true, projectId: pid, sheetId: sid, nodeId: nid, revision: rev };
      }

      return writeJson(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id,
        result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: payload.ok === false },
      });
    }

    writeJson(res, 404, { ok: false, error: 'not found' });
  });

  return {
    projects,
    recordedCalls,
    emitSse,
    setActiveProjectId: (id) => { currentActiveProjectId = id; },
    listen: (port = 0) => new Promise((r) => server.listen(port, '127.0.0.1', () => r(server.address().port))),
    close: () => new Promise((r) => {
      for (const c of sseClients) c.end();
      sseClients.clear();
      server.close(() => r());
    }),
  };
}

test('M1 Hook Tightening & Per-Conversation Isolation', (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m1-hook-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));

  const hooksCfg = JSON.parse(readFileSync(hooksJsonPath, 'utf8'));
  const def = hooksCfg['exmind-sync-hooks'];
  assert.ok(def, 'Must define exmind-sync-hooks');
  assert.ok(Array.isArray(def.PreInvocation), 'M3 defines throttled PreInvocation');
  for (const group of [...(def.PreToolUse || []), ...(def.PostToolUse || [])]) {
    assert.notEqual(group.matcher, '*', 'Must not use wildcard matcher');
    assert.doesNotMatch(group.matcher, /\bread_file\b|\bsearch_web\b|\bupdate_focus\b/);
  }

  // Unrelated built-in tool / other MCP server -> zero disk writes
  assert.deepEqual(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'conv-unrelated', toolCall: { name: 'read_file', args: {} } }, tempDir),
    {},
  );
  assert.deepEqual(
    runHook({ hookEventName: 'PreToolUse', conversationId: 'conv-unrelated', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'other_mcp', ToolName: 'foo' } } }, tempDir),
    {},
  );
  assert.equal(existsSync(join(tempDir, 'sessions')), false, 'Unrelated calls must not touch disk');

  // Stop without flag -> zero disk writes
  assert.deepEqual(
    runHook({ hookEventName: 'Stop', conversationId: 'conv-unrelated', terminationReason: 'NO_TOOL_CALL' }, tempDir),
    {},
  );
  assert.equal(existsSync(join(tempDir, 'sessions')), false);

  // 3 concurrent conversations calling exmind_bridge/bind_harness_session get isolated files & auto-injected args
  for (const cid of ['conv-1', 'conv-2', 'conv-3']) {
    const out = runHook(
      {
        hookEventName: 'PreToolUse',
        conversationId: cid,
        workspacePaths: [`G:\\ws\\${cid}`],
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'exmind_bridge', ToolName: 'bind_harness_session', Arguments: { harnessName: 'Antigravity' } },
        },
      },
      tempDir,
    );
    assert.deepEqual(out, {
      decision: 'allow',
      overwrite: {
        Arguments: {
          harnessName: 'Antigravity',
          sessionId: cid,
          workspacePath: `G:\\ws\\${cid}`,
        },
      },
    });
  }
  const files = readdirSync(join(tempDir, 'hook-state')).sort();
  assert.deepEqual(files, ['conv-1.json', 'conv-2.json', 'conv-3.json']);
  assert.equal(existsSync(join(tempDir, 'sessions')), false, 'Hook must never write to Bridge sessions/');
});

test('M1 Bridge 3-Session Multi-Project Concurrency & SSE Long-Poll Wakeup', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m1-bridge-'));
  const mock = createMockExMindServer();
  const port = await mock.listen(0);
  const client = new StdioMcpClient([`--data-dir=${tempDir}`, `--exmind-port=${port}`]);
  t.after(async () => {
    await client.close();
    await mock.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  client.notify('notifications/initialized');

  // Bind 3 conversations concurrently across 2 projects & 3 nodes
  await Promise.all([
    client.request('tools/call', { name: 'bind_harness_session', arguments: { projectId: 'proj_a', nodeId: 'a1', harnessName: 'Antigravity', sessionId: 'c1' } }),
    client.request('tools/call', { name: 'bind_harness_session', arguments: { projectId: 'proj_a', nodeId: 'a2', harnessName: 'Antigravity', sessionId: 'c2' } }),
    client.request('tools/call', { name: 'bind_harness_session', arguments: { projectId: 'proj_b', nodeId: 'b1', harnessName: 'Antigravity', sessionId: 'c3' } }),
  ]);

  // Update todos omitting projectId/nodeId -> Bridge resolves each conversation's own binding with 0 cross-talk!
  await Promise.all([
    client.request('tools/call', { name: 'update_harness_todos', arguments: { sessionId: 'c1', todos: [{ title: 't-c1', isDone: true }] } }),
    client.request('tools/call', { name: 'update_harness_todos', arguments: { sessionId: 'c2', todos: [{ title: 't-c2', isDone: false }] } }),
    client.request('tools/call', { name: 'update_harness_todos', arguments: { sessionId: 'c3', todos: [{ title: 't-c3', isDone: true }] } }),
  ]);

  assert.equal(mock.projects.proj_a.sheets[0].nodes.a1.harness.todos[0].title, 't-c1');
  assert.equal(mock.projects.proj_a.sheets[0].nodes.a2.harness.todos[0].title, 't-c2');
  assert.equal(mock.projects.proj_b.sheets[0].nodes.b1.harness.todos[0].title, 't-c3');

  // View state resolves exact bound target for c1 (proj_a, even though desktop activeProject is proj_b)
  const viewRes = await client.request('tools/call', { name: 'app_get_view_state', arguments: { conversationId: 'c1' } });
  assert.equal(viewRes.structuredContent.bindingMode, 'bound');
  assert.equal(viewRes.structuredContent.snapshot.projectId, 'proj_a');

  // SSE instant wakeup check (< 500ms)
  const currentRev = viewRes.structuredContent.snapshot.revision;
  const waitPromise = client.request('tools/call', {
    name: 'app_wait_for_change',
    arguments: { sinceRevision: currentRev, timeoutMs: 8000 },
  });
  await new Promise((r) => setTimeout(r, 80));
  const started = performance.now();
  mock.emitSse({ type: 'project_updated', projectId: 'proj_a' });
  const wakeRes = await waitPromise;
  const wakeMs = performance.now() - started;
  assert.equal(wakeRes.structuredContent.changed, true);
  assert.ok(wakeMs < 500, `SSE wakeup too slow: ${wakeMs.toFixed(0)}ms`);
  console.log(`[SSE Wakeup] ${wakeMs.toFixed(1)}ms`);
});

test('M1 Fault Injection: Offline Disk Fallback -> Outbox Queue -> Replay & Conflict Guard', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m1-fault-'));
  const diskDir = join(tempDir, 'ExMindData');
  mkdirSync(join(diskDir, 'projects'), { recursive: true });
  writeFileSync(join(diskDir, 'index.json'), JSON.stringify({
    lastActiveProjectId: 'proj_a',
    projects: [{ id: 'proj_a', name: '项目 A', nodeCount: 3 }],
  }));
  writeFileSync(join(diskDir, 'projects', 'proj_a.json'), JSON.stringify({
    id: 'proj_a',
    name: '项目 A',
    rootNodeId: 'root',
    nodes: {
      root: { id: 'root', parentId: null, childrenIds: ['a1'], title: '项目 A' },
      a1: { id: 'a1', parentId: 'root', childrenIds: [], title: '任务 A1', isTask: true, isDone: false },
    },
  }));

  const mock = createMockExMindServer();
  const port = await mock.listen(0);
  const client = new StdioMcpClient([
    `--data-dir=${tempDir}`,
    `--exmind-port=${port}`,
    `--exmind-data-dir=${diskDir}`,
  ]);
  t.after(async () => {
    await client.close();
    await mock.close().catch(() => {});
    rmSync(tempDir, { recursive: true, force: true });
  });

  await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  client.notify('notifications/initialized');

  // Stop server to inject offline fault
  await mock.close();

  const viewOff = await client.request('tools/call', { name: 'app_get_view_state', arguments: { conversationId: 'c-off' } });
  assert.equal(viewOff.structuredContent.connectionState, 'degraded_readonly');
  assert.equal(viewOff.structuredContent.snapshot.source, 'offline_disk_readonly');

  const queuedBind = await client.request('tools/call', {
    name: 'bind_harness_session',
    arguments: { projectId: 'proj_a', nodeId: 'a1', harnessName: 'Antigravity', sessionId: 'c-off' },
  });
  assert.equal(queuedBind.structuredContent.code, 'EXMIND_OFFLINE');
  assert.equal(queuedBind.structuredContent.queuedInOutbox, true);

  // Restart mock server on the SAME port, occupy a1 with ANOTHER session to verify conflict guard on replay!
  const mock2 = createMockExMindServer();
  mock2.projects.proj_a.sheets[0].nodes.a1.harness = { sessionId: 'other-conv', status: 'running', todos: [] };
  await mock2.listen(port);
  t.after(() => mock2.close().catch(() => {}));

  const conflictReplay = await client.request('tools/call', {
    name: 'app_replay_outbox',
    arguments: { conversationId: 'c-off' },
  });
  assert.equal(conflictReplay.structuredContent.ok, false);
  assert.equal(conflictReplay.structuredContent.stoppedError.code, 'SESSION_CONFLICT');
  assert.equal(conflictReplay.structuredContent.remainingCount, 1);

  // Force takeover replay succeeds and clears outbox
  const forceReplay = await client.request('tools/call', {
    name: 'app_replay_outbox',
    arguments: { conversationId: 'c-off', forceTakeover: true },
  });
  assert.equal(forceReplay.structuredContent.ok, true);
  assert.equal(forceReplay.structuredContent.remainingCount, 0);
  assert.equal(mock2.projects.proj_a.sheets[0].nodes.a1.harness.sessionId, 'c-off');
});

test('M1 Legacy ExMind v1.1.0 Feature Negotiation Fallback', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m1-legacy-'));
  const mock = createMockExMindServer({ legacy: true });
  const port = await mock.listen(0);
  const client = new StdioMcpClient([`--data-dir=${tempDir}`, `--exmind-port=${port}`]);
  t.after(async () => {
    await client.close();
    await mock.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  client.notify('notifications/initialized');

  const view = await client.request('tools/call', { name: 'app_get_view_state', arguments: {} });
  assert.equal(view.structuredContent.connectionState, 'online');
  assert.equal(view.structuredContent.legacyServer, true);
  assert.equal(view.structuredContent.snapshot.projectId, 'proj_b');

  // #4: Legacy v1.1.0 polling wakes when activeProjectId changes
  const legacyWait = client.request('tools/call', {
    name: 'app_wait_for_change',
    arguments: { sinceRevision: 0, timeoutMs: 5000 },
  });
  await new Promise((r) => setTimeout(r, 200));
  mock.setActiveProjectId('proj_a');
  const legacyWake = await legacyWait;
  assert.equal(legacyWake.structuredContent.changed, true);
  assert.equal(legacyWake.structuredContent.mode, 'legacy_poll');
});

test('M1 Regression #1 & #3: ExMind Restart (bootId) & Disconnect Wakeup', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m1-restart-'));
  const mock1 = createMockExMindServer({ bootId: 'boot_old', initialRevision: 5 });
  const port = await mock1.listen(0);
  const client = new StdioMcpClient([`--data-dir=${tempDir}`, `--exmind-port=${port}`]);
  let mock2 = null;
  t.after(async () => {
    await client.close();
    await mock1.close().catch(() => {});
    if (mock2) await mock2.close().catch(() => {});
    rmSync(tempDir, { recursive: true, force: true });
  });

  await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  client.notify('notifications/initialized');

  const initial = await client.request('tools/call', { name: 'app_get_view_state', arguments: {} });
  assert.equal(initial.structuredContent.snapshot.revision, 5);

  // #3: Closing server while SSE long-poll is waiting must wake promptly (< 800ms) with online: false
  const waitDisconnect = client.request('tools/call', {
    name: 'app_wait_for_change',
    arguments: { sinceRevision: 5, timeoutMs: 8000 },
  });
  await new Promise((r) => setTimeout(r, 80));
  const closeStart = performance.now();
  await mock1.close();
  const disconnectRes = await waitDisconnect;
  const disconnectMs = performance.now() - closeStart;
  assert.equal(disconnectRes.structuredContent.online, false);
  assert.equal(disconnectRes.structuredContent.changed, false);
  assert.ok(disconnectMs < 800, `SSE disconnect wakeup too slow: ${disconnectMs.toFixed(0)}ms`);
  console.log(`[SSE Disconnect Wakeup] ${disconnectMs.toFixed(1)}ms`);

  // #1: Restart server with new bootId and lower revision -> app_wait_for_change reports restarted: true
  mock2 = createMockExMindServer({ bootId: 'boot_new', initialRevision: 1 });
  await mock2.listen(port);
  const restartRes = await client.request('tools/call', {
    name: 'app_wait_for_change',
    arguments: { sinceRevision: 5, timeoutMs: 4000 },
  });
  assert.equal(restartRes.structuredContent.changed, true);
  assert.equal(restartRes.structuredContent.restarted, true);
  assert.equal(restartRes.structuredContent.revision, 1);
  assert.equal(restartRes.structuredContent.bootId, 'boot_new');
});

test('M1 Auto-Resolve sessionTitle via ConversationService & hook-state fallback', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m1-title-'));
  const mock = createMockExMindServer();
  const exmindPort = await mock.listen(0);

  const lsServer = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/product.v1.ConversationService/GetConversation') {
      assert.equal(req.headers['connect-protocol-version'], '1');
      assert.equal(req.headers['x-antigravity-csrf-token'], 'csrf-test');
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const { conversationId } = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        if (conversationId === 'conv-titled') {
          res.end(JSON.stringify({ id: conversationId, annotations: { title: 'AI 协作思维导图项目管理软件' } }));
        } else if (conversationId === 'conv-summary') {
          res.end(JSON.stringify({ id: conversationId, annotations: {}, state: { summary: '根据对话生成的摘要标题' } }));
        } else {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'not found' }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const lsPort = await new Promise((r) => lsServer.listen(0, '127.0.0.1', () => r(lsServer.address().port)));

  const clientWithLs = new StdioMcpClient(
    [`--data-dir=${tempDir}`, `--exmind-port=${exmindPort}`],
    { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`, ANTIGRAVITY_CSRF_TOKEN: 'csrf-test' },
  );
  const clientWithoutLs = new StdioMcpClient(
    [`--data-dir=${tempDir}`, `--exmind-port=${exmindPort}`],
    { ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' },
  );
  t.after(async () => {
    await clientWithLs.close();
    await clientWithoutLs.close();
    await mock.close();
    await new Promise((r) => lsServer.close(() => r()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  await clientWithLs.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  clientWithLs.notify('notifications/initialized');

  // 1. app_bind_conversation omits sessionTitle -> resolved via ConversationService
  const appBind = await clientWithLs.request('tools/call', {
    name: 'app_bind_conversation',
    arguments: { conversationId: 'conv-titled', projectId: 'proj_a', sheetId: 'sheet_1', nodeId: 'a1' },
  });
  assert.equal(appBind.structuredContent.ok, true);
  assert.equal(mock.projects.proj_a.sheets[0].nodes.a1.harness.sessionTitle, 'AI 协作思维导图项目管理软件');
  const savedSess = JSON.parse(readFileSync(join(tempDir, 'sessions', 'conv-titled.json'), 'utf8'));
  assert.equal(savedSess.sessionTitle, 'AI 协作思维导图项目管理软件');
  assert.equal(savedSess.binding.sessionTitle, 'AI 协作思维导图项目管理软件');

  // 2. bind_harness_session omits sessionTitle -> falls back to state.summary
  const mcpBind = await clientWithLs.request('tools/call', {
    name: 'bind_harness_session',
    arguments: { projectId: 'proj_a', sheetId: 'sheet_1', nodeId: 'a2', harnessName: 'Antigravity', sessionId: 'conv-summary' },
  });
  assert.equal(mcpBind.structuredContent.ok, true);
  assert.equal(mock.projects.proj_a.sheets[0].nodes.a2.harness.sessionTitle, '根据对话生成的摘要标题');

  // 3. open_mindmap & app_list_conversations expose conversationTitle / sessionTitle
  const openRes = await clientWithLs.request('tools/call', {
    name: 'open_mindmap',
    arguments: { conversationId: 'conv-titled' },
  });
  assert.equal(openRes.structuredContent.conversationTitle, 'AI 协作思维导图项目管理软件');
  const listRes = await clientWithLs.request('tools/call', {
    name: 'app_list_conversations',
    arguments: {},
  });
  const foundTitled = listRes.structuredContent.sessions.find((s) => s.conversationId === 'conv-titled');
  assert.equal(foundTitled?.sessionTitle, 'AI 协作思维导图项目管理软件');

  // 4. Without LS env, Bridge still picks up sessionTitle cached in hook-state/<id>.json
  mkdirSync(join(tempDir, 'hook-state'), { recursive: true });
  writeFileSync(
    join(tempDir, 'hook-state', 'conv-hook-cached.json'),
    JSON.stringify({ conversationId: 'conv-hook-cached', sessionTitle: '来自 Hook 缓存的标题' }),
    'utf8',
  );
  await clientWithoutLs.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  clientWithoutLs.notify('notifications/initialized');
  const cachedBind = await clientWithoutLs.request('tools/call', {
    name: 'bind_harness_session',
    arguments: { projectId: 'proj_b', sheetId: 'sheet_1', nodeId: 'b1', harnessName: 'Antigravity', sessionId: 'conv-hook-cached' },
  });
  assert.equal(cachedBind.structuredContent.ok, true);
  assert.equal(mock.projects.proj_b.sheets[0].nodes.b1.harness.sessionTitle, '来自 Hook 缓存的标题');

  // 5. Without LS env or hook-state sessionTitle, Bridge extracts title from brain/<id>/.../transcript.jsonl
  const appDataRoot = mkdtempSync(join(tmpdir(), 'exmind-m1-brain-'));
  const pluginDataDir = join(appDataRoot, 'plugin_data', 'exmind');
  const brainLogsDir = join(appDataRoot, 'brain', 'conv-transcript', '.system_generated', 'logs');
  mkdirSync(brainLogsDir, { recursive: true });
  writeFileSync(
    join(brainLogsDir, 'transcript.jsonl'),
    `${JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: '<USER_REQUEST>\n实现导图标题自动提取功能\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
    })}\n`,
    'utf8',
  );
  const clientWithBrain = new StdioMcpClient(
    [`--data-dir=${pluginDataDir}`, `--exmind-port=${exmindPort}`],
    { ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' },
  );
  t.after(async () => {
    await clientWithBrain.close();
    rmSync(appDataRoot, { recursive: true, force: true });
  });
  await clientWithBrain.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  clientWithBrain.notify('notifications/initialized');
  const openBrain = await clientWithBrain.request('tools/call', {
    name: 'open_mindmap',
    arguments: { conversationId: 'conv-transcript' },
  });
  assert.equal(openBrain.structuredContent.conversationTitle, '实现导图标题自动提取功能');
});

test('M1 update_nodes Schema, Strict Forwarding, Offline No-Outbox, Legacy UNSUPPORTED & sessionTitle Preservation', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m1-update-nodes-'));
  const mock = createMockExMindServer({ supportsUpdateNodes: true, initialRevision: 3 });
  const port = await mock.listen(0);
  const client = new StdioMcpClient(
    [`--data-dir=${tempDir}`, `--exmind-port=${port}`],
    { ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' },
  );
  let legacyMock = null;
  let legacyClient = null;
  t.after(async () => {
    await client.close();
    if (legacyClient) await legacyClient.close();
    await mock.close().catch(() => {});
    if (legacyMock) await legacyMock.close().catch(() => {});
    rmSync(tempDir, { recursive: true, force: true });
  });

  await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  client.notify('notifications/initialized');

  // 1. tools/list schema matches desktop contract
  const listed = await client.request('tools/list', {});
  const def = listed.tools.find((tool) => tool.name === 'update_nodes');
  assert.ok(def, 'update_nodes must be registered in tools/list');
  assert.deepEqual(def.inputSchema.required, ['projectId', 'sheetId', 'expectedRevision', 'updates']);
  const itemSchema = def.inputSchema.properties.updates.items;
  assert.deepEqual(itemSchema.required, ['nodeId']);
  assert.equal(itemSchema.minProperties, 2);
  assert.equal(itemSchema.additionalProperties, false);
  assert.equal(itemSchema.properties.index.minimum, 0);

  // 2. Bind c-upd to proj_b / b1 with explicit sessionTitle
  const explicitTitle = '按 de-ai-ui 规范统一右侧面板';
  const bindRes = await client.request('tools/call', {
    name: 'bind_harness_session',
    arguments: {
      projectId: 'proj_b',
      sheetId: 'sheet_1',
      nodeId: 'b1',
      harnessName: 'Antigravity',
      sessionId: 'c-upd',
      sessionTitle: explicitTitle,
    },
  });
  assert.equal(bindRes.structuredContent.ok, true);
  const sessBefore = JSON.parse(readFileSync(join(tempDir, 'sessions', 'c-upd.json'), 'utf8'));

  // 3. update_nodes forwards ONLY { projectId, sheetId, expectedRevision, updates } without sessionId/nodeId or binding pollution
  const updRes = await client.request('tools/call', {
    name: 'update_nodes',
    arguments: {
      projectId: 'proj_a',
      sheetId: 'sheet_1',
      expectedRevision: 4,
      sessionId: 'c-upd',
      nodeId: 'b1',
      updates: [{ nodeId: 'a1', title: '新任务 A1', isCollapsed: true }],
    },
  });
  assert.equal(updRes.isError, undefined);
  assert.equal(updRes.structuredContent.ok, true);
  assert.deepEqual(updRes.structuredContent.updatedNodeIds, ['a1']);
  assert.equal(typeof updRes.structuredContent.revision, 'number');
  assert.equal(typeof updRes.structuredContent.projectRevision, 'number');
  const forwarded = mock.recordedCalls.filter((c) => c.toolName === 'update_nodes').at(-1);
  assert.deepEqual(Object.keys(forwarded.args).sort(), ['expectedRevision', 'projectId', 'sheetId', 'updates']);
  assert.deepEqual(forwarded.args, {
    projectId: 'proj_a',
    sheetId: 'sheet_1',
    expectedRevision: 4,
    updates: [{ nodeId: 'a1', title: '新任务 A1', isCollapsed: true }],
  });
  const sessAfter = JSON.parse(readFileSync(join(tempDir, 'sessions', 'c-upd.json'), 'utf8'));
  assert.deepEqual(sessAfter.binding, sessBefore.binding, 'update_nodes must not mutate session binding');

  // 4. update_harness_todos omitting sessionTitle preserves existing bound title even when hook-state has fallback title
  mkdirSync(join(tempDir, 'hook-state'), { recursive: true });
  writeFileSync(
    join(tempDir, 'hook-state', 'c-upd.json'),
    JSON.stringify({ conversationId: 'c-upd', sessionTitle: '晚上好啊，该进行愉快的项目开发了…' }),
    'utf8',
  );
  const todoRes = await client.request('tools/call', {
    name: 'update_harness_todos',
    arguments: {
      sessionId: 'c-upd',
      todos: [{ title: '检查标题保留', isDone: true }],
    },
  });
  assert.equal(todoRes.structuredContent.ok, true);
  const todoCall = mock.recordedCalls.filter((c) => c.toolName === 'update_harness_todos').at(-1);
  assert.equal(todoCall.args.sessionTitle, undefined, 'Bridge must not auto-inject sessionTitle on update_harness_todos');
  assert.equal(mock.projects.proj_b.sheets[0].nodes.b1.harness.sessionTitle, explicitTitle);
  const sessAfterTodo = JSON.parse(readFileSync(join(tempDir, 'sessions', 'c-upd.json'), 'utf8'));
  assert.equal(sessAfterTodo.binding.sessionTitle, explicitTitle);

  // 5. Offline returns EXMIND_OFFLINE (isError: true) and does NOT write outbox
  await mock.close();
  const offlineRes = await client.request('tools/call', {
    name: 'update_nodes',
    arguments: {
      projectId: 'proj_a',
      sheetId: 'sheet_1',
      expectedRevision: 5,
      updates: [{ nodeId: 'a1', title: '离线修改' }],
    },
  });
  assert.equal(offlineRes.isError, true);
  assert.equal(offlineRes.structuredContent.ok, false);
  assert.equal(offlineRes.structuredContent.code, 'EXMIND_OFFLINE');
  assert.equal(offlineRes.structuredContent.queuedInOutbox, undefined);
  assert.equal(existsSync(join(tempDir, 'outbox', 'c-upd.json')), false, 'update_nodes must never enqueue outbox');

  // 6. Online desktop without update_nodes capability returns structured UNSUPPORTED
  legacyMock = createMockExMindServer({ supportsUpdateNodes: false });
  const legacyPort = await legacyMock.listen(0);
  legacyClient = new StdioMcpClient(
    [`--data-dir=${tempDir}`, `--exmind-port=${legacyPort}`],
    { ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' },
  );
  await legacyClient.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  legacyClient.notify('notifications/initialized');
  const unsupRes = await legacyClient.request('tools/call', {
    name: 'update_nodes',
    arguments: {
      projectId: 'proj_a',
      sheetId: 'sheet_1',
      expectedRevision: 1,
      updates: [{ nodeId: 'a1', title: '旧版测试' }],
    },
  });
  assert.equal(unsupRes.isError, true);
  assert.equal(unsupRes.structuredContent.ok, false);
  assert.equal(unsupRes.structuredContent.code, 'UNSUPPORTED');
});
