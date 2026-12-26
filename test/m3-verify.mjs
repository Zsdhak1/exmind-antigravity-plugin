import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
const hookPath = join(pluginRoot, 'hooks', 'exmind-hook.mjs');
const bridgePath = join(pluginRoot, 'dist', 'bridge.cjs');

const ALLOWED_TOP_KEYS = new Set([
  'decision',
  'reason',
  'overwrite',
  'permissionOverrides',
  'injectSteps',
  'terminationBehavior',
]);

async function runHookAsync(payload, dataDir, extraEnv = {}) {
  const start = performance.now();
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [hookPath], {
      env: { ...process.env, PLUGIN_DATA: dataDir, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      rejectRun(new Error('Hook timeout'));
    }, 5000);
    child.once('error', (err) => { clearTimeout(timer); rejectRun(err); });
    child.once('close', (code) => {
      clearTimeout(timer);
      const elapsedMs = performance.now() - start;
      assert.equal(code, 0, `Hook exited ${code}: ${stderr}`);
      const parsed = JSON.parse(stdout);
      for (const k of Object.keys(parsed)) {
        assert.ok(ALLOWED_TOP_KEYS.has(k), `Unexpected protojson key: ${k}`);
      }
      resolveRun({ parsed, elapsedMs });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function writeJson(filePath, obj) {
  writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
}

function createHealthMockServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '1.2.0', activeProjectId: 'proj_a' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return {
    listen: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))),
    close: () => new Promise((r) => server.close(() => r())),
  };
}

class StdioMcpClient {
  constructor(args) {
    this.proc = spawn(process.execPath, [bridgePath, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer } = this.pending.get(msg.id);
          clearTimeout(timer);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message));
          else res(msg.result);
        }
      }
    });
  }
  request(method, params = {}, timeoutMs = 5000) {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => { this.pending.delete(id); rejectReq(new Error(`timeout ${method}`)); }, timeoutMs);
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
      const t = setTimeout(() => { this.proc.kill('SIGTERM'); r(); }, 800);
      this.proc.once('exit', () => { clearTimeout(t); r(); });
    });
  }
}

test('M3 Pure Q&A: 10 Turns Zero Interruption (Unmapped & Mapped Read-Only)', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m3-qa-'));
  const mock = createHealthMockServer();
  const port = await mock.listen();
  t.after(async () => {
    await mock.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  writeJson(join(tempDir, 'workspace-map.json'), {
    'g:/mapped': { projectId: 'proj_a', projectName: 'ExMind 路线图' },
  });

  const env = { EXMIND_PORT: String(port) };

  // Unmapped workspace: 10 rounds -> zero reminders, zero Stop blocks, zero disk writes.
  for (let i = 0; i < 10; i += 1) {
    const p1 = await runHookAsync({ hookEventName: 'PreInvocation', conversationId: 'qa-unmapped', workspacePaths: ['G:\\other'], invocationNum: 0 }, tempDir, env);
    assert.deepEqual(p1.parsed, {});
    const p2 = await runHookAsync({ hookEventName: 'Stop', conversationId: 'qa-unmapped', workspacePaths: ['G:\\other'], terminationReason: 'NO_TOOL_CALL', continuationActive: false }, tempDir, env);
    assert.deepEqual(p2.parsed, {});
  }
  assert.equal(existsSync(join(tempDir, 'hook-state')), false, 'Unmapped Q&A must not create hook-state files');
  assert.equal(existsSync(join(tempDir, 'sessions')), false, 'Unmapped Q&A must not create session files');

  // Mapped workspace read-only Q&A (no edits): 10 rounds -> zero reminders, zero Stop blocks.
  for (let i = 0; i < 10; i += 1) {
    const p1 = await runHookAsync({ hookEventName: 'PreInvocation', conversationId: 'qa-mapped', workspacePaths: ['G:\\mapped'], invocationNum: 0 }, tempDir, env);
    assert.deepEqual(p1.parsed, {});
    const p2 = await runHookAsync({ hookEventName: 'Stop', conversationId: 'qa-mapped', workspacePaths: ['G:\\mapped'], terminationReason: 'NO_TOOL_CALL', continuationActive: false }, tempDir, env);
    assert.deepEqual(p2.parsed, {});
  }
});

test('M3 Gentle Lifecycle: SessionStart, Unbound Hint, Milestone Dedup & Stop Guard', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m3-gentle-'));
  const mock = createHealthMockServer();
  const port = await mock.listen();
  t.after(async () => {
    await mock.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  writeJson(join(tempDir, 'workspace-map.json'), {
    'g:/exmind': { projectId: 'proj_a', projectName: 'ExMind 路线图' },
  });
  const env = { EXMIND_PORT: String(port) };
  const base = { conversationId: 'conv-dev', workspacePaths: ['G:\\ExMind'] };

  // 1. SessionStart injects mapped workspace context
  const start = await runHookAsync({ ...base, hookEventName: 'SessionStart' }, tempDir, env);
  assert.ok(start.parsed.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('ExMind 路线图'));

  // 2. 3 edits while unbound -> 1 gentle hint, then deduplicated
  for (let i = 0; i < 3; i += 1) {
    await runHookAsync({ ...base, hookEventName: 'PostToolUse', toolCall: { name: 'edit_file', args: {} } }, tempDir, env);
  }
  const hint1 = await runHookAsync({ ...base, hookEventName: 'PreInvocation', invocationNum: 1 }, tempDir, env);
  assert.ok(hint1.parsed.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('协作提示'));
  const hint2 = await runHookAsync({ ...base, hookEventName: 'PreInvocation', invocationNum: 2 }, tempDir, env);
  assert.deepEqual(hint2.parsed, {});

  // 3. Simulate bound active task (Bridge writes sessions/<id>.json; Hook writes exclusively to hook-state/<id>.json)
  mkdirSync(join(tempDir, 'sessions'), { recursive: true });
  const sessPath = join(tempDir, 'sessions', 'conv-dev.json');
  const hookPathFile = join(tempDir, 'hook-state', 'conv-dev.json');
  const sess = {
    conversationId: 'conv-dev',
    binding: { projectId: 'proj_a', sheetId: 'sheet_1', primaryNodeId: 'n1', status: 'running', allTodosDone: false, updatedAt: new Date().toISOString() },
    syncSeq: 1,
    lastSyncAt: new Date().toISOString(),
  };
  writeJson(sessPath, sess);
  const sessSnapshotBeforeHookWrites = readFileSync(sessPath, 'utf8');

  // 4 writes -> 1 milestone reminder, then deduplicated
  for (let i = 0; i < 4; i += 1) {
    await runHookAsync({ ...base, hookEventName: 'PostToolUse', toolCall: { name: i === 3 ? 'run_command' : 'edit_file', args: {} } }, tempDir, env);
  }
  assert.equal(readFileSync(sessPath, 'utf8'), sessSnapshotBeforeHookWrites, 'Hook must never modify Bridge sessions/<id>.json');
  const hookStateAfterWrites = JSON.parse(readFileSync(hookPathFile, 'utf8'));
  assert.equal(hookStateAfterWrites.writeOpsSinceSync, 4);
  assert.equal(hookStateAfterWrites.writeBaselineSyncSeq, 1);

  const ms1 = await runHookAsync({ ...base, hookEventName: 'PreInvocation', invocationNum: 3 }, tempDir, env);
  assert.ok(ms1.parsed.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('里程碑提醒'));
  const ms2 = await runHookAsync({ ...base, hookEventName: 'PreInvocation', invocationNum: 4 }, tempDir, env);
  assert.deepEqual(ms2.parsed, {});

  // Bridge sync increments syncSeq -> effective writeOpsSinceSync resets to 0 (no duplicate reminder!)
  const sessAfterSync = JSON.parse(readFileSync(sessPath, 'utf8'));
  sessAfterSync.syncSeq = 2;
  sessAfterSync.lastSyncAt = new Date().toISOString();
  writeJson(sessPath, sessAfterSync);
  const afterSyncPre = await runHookAsync({ ...base, hookEventName: 'PreInvocation', invocationNum: 5 }, tempDir, env);
  assert.deepEqual(afterSyncPre.parsed, {});
  await runHookAsync({ ...base, hookEventName: 'PostToolUse', toolCall: { name: 'edit_file', args: {} } }, tempDir, env);
  const hookStateReset = JSON.parse(readFileSync(hookPathFile, 'utf8'));
  assert.equal(hookStateReset.writeOpsSinceSync, 1);
  assert.equal(hookStateReset.writeBaselineSyncSeq, 2);

  // 5. Stop hook blocks once when running & online
  const stop1 = await runHookAsync({ ...base, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false }, tempDir, env);
  assert.equal(stop1.parsed.decision, 'continue');
  assert.ok(stop1.parsed.reason.includes('收尾校验'));

  // Anti-loop when continuationActive: true
  const stopCont = await runHookAsync({ ...base, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: true }, tempDir, env);
  assert.deepEqual(stopCont.parsed, {});

  // Never block USER_CANCELED
  const stopCancel = await runHookAsync({ ...base, hookEventName: 'Stop', terminationReason: 'USER_CANCELED', continuationActive: false }, tempDir, env);
  assert.deepEqual(stopCancel.parsed, {});

  // Never block once task is marked done
  const sessDone = JSON.parse(readFileSync(sessPath, 'utf8'));
  sessDone.binding.status = 'done';
  sessDone.syncSeq = 3;
  writeJson(sessPath, sessDone);
  const stopDone = await runHookAsync({ ...base, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false }, tempDir, env);
  assert.deepEqual(stopDone.parsed, {});
});

test('M3 Offline Fail-Open, Strict Mode & Off Mode', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m3-modes-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));

  mkdirSync(join(tempDir, 'sessions'), { recursive: true });
  writeJson(join(tempDir, 'workspace-map.json'), {
    'g:/exmind': { projectId: 'proj_a', projectName: 'ExMind' },
  });
  writeJson(join(tempDir, 'sessions', 'c-off.json'), {
    conversationId: 'c-off',
    workspacePaths: ['G:\\ExMind'],
    syncSeq: 1,
    binding: { projectId: 'proj_a', primaryNodeId: 'n1', status: 'running', updatedAt: new Date().toISOString() },
    reminders: {},
  });

  // Offline port -> Stop must fail-open fast (< 800ms)
  const offlineEnv = { EXMIND_PORT: '47898' };
  const sOff = await runHookAsync({ hookEventName: 'SessionStart', conversationId: 'c-off', workspacePaths: ['G:\\ExMind'] }, tempDir, offlineEnv);
  assert.ok(sOff.elapsedMs < 800, `SessionStart offline probe too slow: ${sOff.elapsedMs.toFixed(0)}ms`);
  assert.ok(sOff.parsed.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('离线'));
  const stopOff = await runHookAsync({ hookEventName: 'Stop', conversationId: 'c-off', workspacePaths: ['G:\\ExMind'], terminationReason: 'NO_TOOL_CALL', continuationActive: false }, tempDir, offlineEnv);
  assert.deepEqual(stopOff.parsed, {});

  // Strict mode -> asks once before edit_file in unbound mapped workspace
  writeJson(join(tempDir, 'settings.json'), { mode: 'strict', milestoneWriteThreshold: 4, milestoneMinutesThreshold: 5, exmindPort: 47898 });
  const ask1 = await runHookAsync({ hookEventName: 'PreToolUse', conversationId: 'c-new', workspacePaths: ['G:\\ExMind'], toolCall: { name: 'edit_file', args: {} } }, tempDir, offlineEnv);
  assert.equal(ask1.parsed.decision, 'ask');
  const ask2 = await runHookAsync({ hookEventName: 'PreToolUse', conversationId: 'c-new', workspacePaths: ['G:\\ExMind'], toolCall: { name: 'edit_file', args: {} } }, tempDir, offlineEnv);
  assert.deepEqual(ask2.parsed, {});

  // Off mode -> completely silent
  writeJson(join(tempDir, 'settings.json'), { mode: 'off', milestoneWriteThreshold: 4, milestoneMinutesThreshold: 5, exmindPort: 47898 });
  assert.deepEqual((await runHookAsync({ hookEventName: 'SessionStart', conversationId: 'c-off', workspacePaths: ['G:\\ExMind'] }, tempDir, offlineEnv)).parsed, {});
  assert.deepEqual((await runHookAsync({ hookEventName: 'PreInvocation', conversationId: 'c-off', workspacePaths: ['G:\\ExMind'], invocationNum: 0 }, tempDir, offlineEnv)).parsed, {});
  assert.deepEqual((await runHookAsync({ hookEventName: 'Stop', conversationId: 'c-off', workspacePaths: ['G:\\ExMind'], terminationReason: 'NO_TOOL_CALL', continuationActive: false }, tempDir, offlineEnv)).parsed, {});

  // Latency benchmark on unrelated PreInvocation fast-path
  const latencies = [];
  for (let i = 0; i < 10; i += 1) {
    const r = await runHookAsync({ hookEventName: 'PreInvocation', conversationId: 'unrelated', workspacePaths: ['G:\\random'], invocationNum: i }, tempDir, offlineEnv);
    assert.deepEqual(r.parsed, {});
    latencies.push(r.elapsedMs);
  }
  latencies.sort((a, b) => a - b);
  const median = (latencies[4] + latencies[5]) / 2;
  const p95 = latencies[9];
  console.log(`[M3 Hook Fast-Path Latency] median=${median.toFixed(1)}ms | p95=${p95.toFixed(1)}ms`);
  assert.ok(p95 < 150, `Fast-path hook P95 too slow: ${p95.toFixed(1)}ms`);
});

test('M3 Bridge Governance Tools E2E (settings & quick report status)', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m3-bridge-'));
  const reported = [];
  const mockServer = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '1.2.0', capabilities: ['multi_project'] }));
      return;
    }
    if (url.pathname === '/mcp') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const rpc = JSON.parse(body);
        const tool = rpc.params?.name;
        const args = rpc.params?.arguments || {};
        reported.push({ tool, args });
        const payload = {
          ok: true,
          projectId: args.projectId || 'proj_a',
          sheetId: 'sheet_1',
          nodeId: args.nodeId || 'n1',
          harness: { status: args.status || 'running', summary: args.summary || '', todos: args.todos || [] },
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await new Promise((r) => mockServer.listen(0, '127.0.0.1', () => r(mockServer.address().port)));
  const client = new StdioMcpClient([`--data-dir=${tempDir}`, `--exmind-port=${port}`]);
  t.after(async () => {
    await client.close();
    await new Promise((r) => mockServer.close(() => r()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  client.notify('notifications/initialized');

  const get0 = await client.request('tools/call', { name: 'app_get_governance_settings', arguments: {} });
  assert.equal(get0.structuredContent.settings.mode, 'gentle');

  const upd = await client.request('tools/call', { name: 'app_update_governance_settings', arguments: { mode: 'strict', milestoneWriteThreshold: 6 } });
  assert.equal(upd.structuredContent.settings.mode, 'strict');
  assert.equal(upd.structuredContent.settings.milestoneWriteThreshold, 6);

  await client.request('tools/call', {
    name: 'bind_harness_session',
    arguments: { projectId: 'proj_a', nodeId: 'n1', harnessName: 'Antigravity', sessionId: 'c1', todos: [{ title: 't1', isDone: true, status: 'done' }] },
  });
  const sessAfterBind = JSON.parse(readFileSync(join(tempDir, 'sessions', 'c1.json'), 'utf8'));
  assert.equal(sessAfterBind.binding.allTodosDone, true);

  const quickDone = await client.request('tools/call', {
    name: 'app_report_bound_status',
    arguments: { conversationId: 'c1', status: 'done', markNodeDone: true },
  });
  assert.equal(quickDone.structuredContent.ok, true);
  assert.equal(quickDone.structuredContent.binding.status, 'done');
  assert.ok(reported.some((r) => r.tool === 'report_harness_result' && r.args.markNodeDone === true));
});

test('M3 Hook Auto-Injects sessionTitle from ConversationService & Preserves Explicit Title', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'exmind-m3-title-'));
  const lsServer = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/product.v1.ConversationService/GetConversation') {
      assert.equal(req.headers['connect-protocol-version'], '1');
      assert.equal(req.headers['x-antigravity-csrf-token'], 'csrf-hook');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ id: 'conv-h1', annotations: { title: 'Hook 自动注入标题' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const lsPort = await new Promise((r) => lsServer.listen(0, '127.0.0.1', () => r(lsServer.address().port)));
  t.after(async () => {
    await new Promise((r) => lsServer.close(() => r()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  const env = { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`, ANTIGRAVITY_CSRF_TOKEN: 'csrf-hook' };
  const autoOut = await runHookAsync(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-h1',
      workspacePaths: ['G:\\ExMind'],
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'exmind_bridge', ToolName: 'bind_harness_session', Arguments: { harnessName: 'Antigravity' } },
      },
    },
    tempDir,
    env,
  );
  assert.equal(autoOut.parsed.decision, 'allow');
  assert.equal(autoOut.parsed.overwrite?.Arguments?.sessionTitle, 'Hook 自动注入标题');
  const cached = JSON.parse(readFileSync(join(tempDir, 'hook-state', 'conv-h1.json'), 'utf8'));
  assert.equal(cached.sessionTitle, 'Hook 自动注入标题');

  const explicitOut = await runHookAsync(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-h1',
      workspacePaths: ['G:\\ExMind'],
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'exmind_bridge',
          ToolName: 'bind_harness_session',
          Arguments: { harnessName: 'Antigravity', sessionId: 'conv-h1', workspacePath: 'G:\\ExMind', sessionTitle: '显式自定义标题' },
        },
      },
    },
    tempDir,
    env,
  );
  assert.deepEqual(explicitOut.parsed, {});

  // Without LS env, Hook falls back to transcriptPath first USER_INPUT, then lastUserInput
  const noLsEnv = { ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '' };
  const transcriptFile = join(tempDir, 'mock-transcript.jsonl');
  writeFileSync(
    transcriptFile,
    `${JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: '<USER_REQUEST>\n修复插件节点标题回退逻辑\n</USER_REQUEST>',
    })}\n`,
    'utf8',
  );
  const fromTranscriptOut = await runHookAsync(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-h-tr',
      transcriptPath: transcriptFile,
      workspacePaths: ['G:\\ExMind'],
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'exmind_bridge', ToolName: 'bind_harness_session', Arguments: { harnessName: 'Antigravity' } },
      },
    },
    tempDir,
    noLsEnv,
  );
  assert.equal(fromTranscriptOut.parsed.overwrite?.Arguments?.sessionTitle, '修复插件节点标题回退逻辑');

  const fromLastInputOut = await runHookAsync(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-h-li',
      lastUserInput: '查看当前任务进度',
      workspacePaths: ['G:\\ExMind'],
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'exmind_bridge', ToolName: 'bind_harness_session', Arguments: { harnessName: 'Antigravity' } },
      },
    },
    tempDir,
    noLsEnv,
  );
  assert.equal(fromLastInputOut.parsed.overwrite?.Arguments?.sessionTitle, '查看当前任务进度');

  // PreToolUse must NOT mutate update_nodes arguments, while still recording the event
  const updateNodesArgs = {
    projectId: 'proj_a',
    sheetId: 'sheet_1',
    expectedRevision: 2,
    updates: [{ nodeId: 'a1', title: '新标题' }],
  };
  const updateNodesOut = await runHookAsync(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-h-upd',
      lastUserInput: '整理路线图',
      workspacePaths: ['G:\\ExMind'],
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'exmind_bridge', ToolName: 'update_nodes', Arguments: updateNodesArgs },
      },
    },
    tempDir,
    noLsEnv,
  );
  assert.deepEqual(updateNodesOut.parsed, {});
  const updHookState = JSON.parse(readFileSync(join(tempDir, 'hook-state', 'conv-h-upd.json'), 'utf8'));
  assert.ok(updHookState.events.some((e) => e.mcpTarget === 'exmind_bridge/update_nodes'));

  // update_harness_todos omitting sessionTitle must NOT get sessionTitle injected
  const todoWithSessionOut = await runHookAsync(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-h-tr',
      lastUserInput: '晚上好啊，该进行愉快的项目开发了…',
      workspacePaths: ['G:\\ExMind'],
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'exmind_bridge',
          ToolName: 'update_harness_todos',
          Arguments: { sessionId: 'conv-h-tr', todos: [{ title: 't1', isDone: true }] },
        },
      },
    },
    tempDir,
    noLsEnv,
  );
  assert.deepEqual(todoWithSessionOut.parsed, {});

  const todoNoSessionOut = await runHookAsync(
    {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-h-tr',
      lastUserInput: '晚上好啊，该进行愉快的项目开发了…',
      workspacePaths: ['G:\\ExMind'],
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'exmind_bridge',
          ToolName: 'update_harness_todos',
          Arguments: { todos: [{ title: 't2', isDone: false }] },
        },
      },
    },
    tempDir,
    noLsEnv,
  );
  assert.equal(todoNoSessionOut.parsed.decision, 'allow');
  assert.equal(todoNoSessionOut.parsed.overwrite?.Arguments?.sessionId, 'conv-h-tr');
  assert.equal(todoNoSessionOut.parsed.overwrite?.Arguments?.sessionTitle, undefined);
});
