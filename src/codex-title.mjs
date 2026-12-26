// Read only a bounded prefix of the transcript supplied by the Codex hook.
import { openSync, readSync, closeSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function normalizeTitle(value, limit = 60) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

export function extractTitleFromTranscript({ transcriptPath }) {
  if (!transcriptPath) return '';
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const buffer = Buffer.alloc(256 * 1024);
    const size = readSync(fd, buffer);
    for (const line of buffer.toString('utf8', 0, size).split('\n')) {
      if (!line.includes('user_message')) continue;
      const { type, payload } = JSON.parse(line);
      if (type === 'event_msg' && payload?.type === 'user_message' && payload.message) {
        return normalizeTitle(payload.message, 36);
      }
    }
  } catch {
    // A missing or partially flushed transcript must not block the tool.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return '';
}

// Codex appends new entries on rename. Ignore incomplete lines during a write.
let indexCache;
export function fetchConversationTitle(id) {
  if (!id) return '';
  const path = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'session_index.jsonl');
  try {
    const { size, mtimeMs } = statSync(path);
    if (indexCache?.path !== path || indexCache.size !== size || indexCache.mtimeMs !== mtimeMs) {
      const titles = new Map();
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          if (typeof row?.id === 'string' && typeof row.thread_name === 'string' && row.thread_name.trim()) {
            titles.set(row.id, row.thread_name.trim());
          }
        } catch { /* keep other valid entries */ }
      }
      indexCache = { path, size, mtimeMs, titles };
    }
    return indexCache.titles.get(id) || '';
  } catch {
    return '';
  }
}
export function createConversationTitleResolver() {
  return {
    seed() {},
    resolve(id, title, hints) {
      return fetchConversationTitle(id) || normalizeTitle(title, 80) || extractTitleFromTranscript(hints);
    },
  };
}
