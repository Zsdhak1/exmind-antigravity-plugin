import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve('codex');
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'exmind codex '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, PLUGIN_ROOT: root, CODEX_HOME: dir, EXMIND_CODEX_DATA: dir, EXMIND_DATA_DIR: dir };
  const write = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data));
  async function hook(event, input = {}) {
    const output = await new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [join(root, 'dist/hook.cjs')], { env, timeout: 5000 },
        (err, stdout) => err ? reject(err) : resolve(stdout));
      child.stdin.end(JSON.stringify({ session_id: 'thread-1', cwd: '/work', hook_event_name: event, ...input }));
    });
    return JSON.parse(output);
  }
  return { dir, env, hook, write };
}

test('Codex hooks preserve arguments, ignore unrelated tools and enforce strict mode once', async t => {
  const { hook, dir, write } = fixture(t);
  assert.deepEqual(await hook('SessionStart'), {});
  assert.deepEqual(await hook('PreToolUse', { tool_name: 'mcp__other__open_mindmap' }), {});
  assert.deepEqual(await hook('PostToolUse', { tool_name: 'Bash' }), {});
  assert.equal(existsSync(join(dir, 'hook-state')), false);
  write('workspace-map.json', { '/work': { projectId: 'p' } });
  write('settings.json', { mode: 'strict' });
  const edit = () => hook('PreToolUse', { tool_name: 'apply_patch' });
  assert.equal((await edit()).hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(await edit(), {});
  const open = await hook('PreToolUse', { tool_name: 'mcp__exmind__open_mindmap', tool_input: { projectId: 'p' } });
  assert.deepEqual(open.hookSpecificOutput.updatedInput, { projectId: 'p', conversationId: 'thread-1' });
  assert.deepEqual(await hook('PreToolUse', { tool_name: 'mcp__exmind__open_mindmap', tool_input: { conversationId: 'explicit' } }), {});
  for (let i = 1; i <= 3; i++) {
    const result = await hook('PostToolUse', { tool_name: 'apply_patch' });
    if (i === 3) assert.equal(result.hookSpecificOutput.hookEventName, 'PostToolUse');
    else assert.deepEqual(result, {});
  }
  assert.deepEqual(await hook('UserPromptSubmit'), {});
});

test('Codex MCP app, isolated sessions, offline replay, progress and Stop guard', async t => {
  const { env, hook, dir, write } = fixture(t);
  let online = false;
  const writes = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (!online) { res.writeHead(503); return res.end('{}'); }
    if (req.url === '/mcp') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { params } = JSON.parse(body);
      writes.push(params);
      return res.end(JSON.stringify({ result: { content: [{ type: 'text', text: '{"ok":true}' }] } }));
    }
    if (req.url.startsWith('/api/map/snapshot')) {
      return res.end(JSON.stringify({ ok: true, projectId: 'p', sheetId: 's', revision: 2,
        nodes: [{ id: 'n', title: '校验', depth: 1, isTask: true }] }));
    }
    res.end(JSON.stringify({ ok: true, version: '1.2.0', capabilities: ['multi_project', 'multi_sheet'], projects: [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  env.EXMIND_PORT = String(server.address().port);
  const client = new Client({ name: 'codex-test', version: '1' });
  t.after(async () => { await client.close(); server.close(); });
  await client.connect(new StdioClientTransport({ cwd: root, command: process.execPath, args: ['dist/bridge.cjs'], env }));
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const { tools } = await client.listTools();
  const meta = tools.find(x => x.name === 'open_mindmap')._meta;
  assert.equal(meta['com.google.antigravity/ui'], undefined);
  const ui = await client.readResource({ uri: meta.ui.resourceUri });
  assert.match(ui.contents[0].text, /<html/i);
  const html = ui.contents[0].text.replace(/\\u([a-f0-9]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
  for (const label of ['进度同步', '自动提醒（推荐）', '强制检查', '关闭提醒']) {
    assert.ok(html.includes(label), label);
  }
  assert.doesNotMatch(html, /温和闭环|严格门禁|仅手动/);
  for (const mode of ['strict', 'off', 'gentle']) {
    await call('app_update_governance_settings', { mode });
    assert.equal((await call('app_get_governance_settings')).structuredContent.settings.mode, mode);
  }
  write('transcript.jsonl', { type: 'event_msg', payload: { type: 'user_message', message: '校验进度' } });
  const args = (await hook('PreToolUse', { tool_name: 'mcp__exmind__bind_harness_session',
    transcript_path: join(dir, 'transcript.jsonl'), tool_input: { projectId: 'p', sheetId: 's', nodeId: 'n', status: 'running' },
  })).hookSpecificOutput.updatedInput;
  assert.equal(args.sessionTitle, '校验进度');
  assert.equal(args.workspacePath, '/work');
  assert.equal((await call('bind_harness_session', args)).structuredContent.queuedInOutbox, true);
  assert.deepEqual(await hook('Stop'), {});
  write('session_index.jsonl', { id: 'thread-1', thread_name: 'Codex 原始标题' });
  online = true;
  assert.equal((await call('app_replay_outbox', { conversationId: 'thread-1' })).structuredContent.replayedCount, 1);
  assert.equal(writes[0].arguments.sessionTitle, 'Codex 原始标题');
  assert.equal(writes[0].arguments.harnessName, 'Codex');
  assert.equal(writes[0].arguments.sessionId, 'thread-1');
  assert.equal((await call('report_harness_result', { status: 'done' })).structuredContent.code, 'SESSION_REQUIRED');
  assert.equal(writes.length, 1);
  const view = await call('open_mindmap');
  assert.equal(view.structuredContent.conversationId, '');
  assert.match(view.content[0].text, /校验/);
  assert.match((await hook('SessionStart')).hookSpecificOutput.additionalContext, /nodeId=n/);
  for (let i = 1; i <= 4; i++) {
    const reminder = await hook('PostToolUse', { tool_name: 'apply_patch' });
    if (i < 4) assert.deepEqual(reminder, {});
    else assert.match(reminder.hookSpecificOutput.additionalContext, /update_harness_todos/);
  }
  assert.deepEqual(await hook('UserPromptSubmit'), {});
  assert.deepEqual(await hook('Stop', { stop_hook_active: true }), {});
  assert.equal((await hook('Stop')).decision, 'block');
  assert.deepEqual(await hook('Stop'), {});
  const renamed = '重命名后的真实标题' + '长'.repeat(80);
  writeFileSync(join(dir, 'session_index.jsonl'), [
    JSON.stringify({ id: 'thread-1', thread_name: '旧标题' }),
    JSON.stringify({ id: 'thread-1', thread_name: renamed }),
    JSON.stringify({ id: 'thread-2', thread_name: '别的对话' }),
    '{"incomplete":',
  ].join('\n'));
  assert.equal((await call('app_list_conversations')).structuredContent.sessions[0].sessionTitle, renamed);
  const updated = await hook('PreToolUse', { tool_name: 'mcp__exmind__update_harness_todos', tool_input: {} });
  assert.equal(updated.hookSpecificOutput.updatedInput.sessionTitle, renamed);
  await call('update_harness_todos', { sessionId: 'thread-1', sessionTitle: '任务摘要', todos: [{ title: '校验', isDone: true }] });
  assert.equal(writes.at(-1).arguments.sessionTitle, renamed);
  assert.equal(writes.at(-1).arguments.nodeId, 'n');
  assert.match((await hook('UserPromptSubmit')).hookSpecificOutput.additionalContext, /report_harness_result/);
  await call('report_harness_result', { sessionId: 'thread-1', status: 'done' });
  assert.deepEqual(await hook('Stop'), {});
  assert.equal(JSON.parse(readFileSync(join(dir, 'sessions/thread-1.json'))).binding.status, 'done');
});
