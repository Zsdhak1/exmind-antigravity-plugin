import { homedir } from 'node:os';
import { join } from 'node:path';

export function codexDataDir() {
  return process.env.EXMIND_CODEX_DATA || join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'exmind');
}

export function codexHookInput(input) {
  const tool = input.tool_name || '';
  const mcp = /^mcp__exmind__(\w+)$/.exec(tool);
  const event = input.hook_event_name;
  return {
    conversationId: input.session_id,
    workspacePaths: input.cwd ? [input.cwd] : [],
    transcriptPath: input.transcript_path,
    hookEventName: event === 'UserPromptSubmit' ? 'PreInvocation' : event,
    toolCall: mcp
      ? { name: 'call_mcp_tool', args: {
          ServerName: 'exmind_bridge', ToolName: mcp[1], Arguments: input.tool_input,
        } }
      : { name: tool === 'apply_patch' ? 'edit_file' : tool === 'Bash' ? 'run_command' : '' },
    terminationReason: 'NO_TOOL_CALL',
    continuationActive: Boolean(input.stop_hook_active),
  };
}

export function codexHookOutput(hookEventName, result) {
  const message = result.injectSteps?.[0]?.systemMessage?.systemMessage;
  if (message) return { hookSpecificOutput: { hookEventName, additionalContext: message } };
  if (result.decision === 'continue') return { decision: 'block', reason: result.reason };
  if (result.decision === 'ask') return { hookSpecificOutput: {
    hookEventName, permissionDecision: 'deny',
    permissionDecisionReason: '当前工作区关联了 ExMind，但本会话未绑定。请先绑定任务，或向用户确认跳过绑定后再重试。本会话只拦截一次。',
  } };
  if (result.overwrite) return { hookSpecificOutput: {
    hookEventName, permissionDecision: 'allow', updatedInput: result.overwrite.Arguments,
  } };
  return {};
}

export function outlineText(view) {
  const nodes = view.snapshot?.nodes;
  if (!nodes?.length) return JSON.stringify(view);
  const lines = nodes.map(n => {
    const check = n.isTask ? (n.isDone ? '[x] ' : '[ ] ') : '';
    const indent = '  '.repeat(Math.max(0, Math.min(20, Number(n.depth) || 0)));
    return indent + '- ' + check + n.title + ' (' + n.id + ')' + (n.harness?.status ? ' · ' + n.harness.status : '');
  });
  return [
    JSON.stringify({ connection: view.connectionState, projectId: view.snapshot.projectId,
      sheetId: view.snapshot.sheetId, conversationId: view.conversationId,
      binding: view.binding, outboxCount: view.outboxCount, truncated: view.snapshot.nodesTruncated, focusNodeId: view.focusNodeId }),
    ...lines,
  ].join('\n');
}
