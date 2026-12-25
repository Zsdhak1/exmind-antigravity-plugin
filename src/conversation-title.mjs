// Zero-dependency Antigravity conversation title resolver (strict fail-open).
// Resolution order: LS ConversationService (when env vars exist) -> cached title ->
// first USER_INPUT in local transcript.jsonl (O(1) 16 KiB head read).

import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sanitizeConversationId } from './shared-fs.mjs';

const DEFAULT_TIMEOUT_MS = 450;
const DEFAULT_TTL_MS = 120_000;
const EMPTY_TTL_MS = 10_000;
const TRANSCRIPT_HEAD_BYTES = 16_384;

export function normalizeTitle(raw, maxLen = 60) {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function cleanUserRequestText(raw, maxLen = 36) {
  if (typeof raw !== 'string') return '';
  let text = raw;
  const tagMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (tagMatch) {
    text = tagMatch[1];
  } else {
    text = text
      .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*$/i, '');
  }
  text = text
    .replace(/\*\*|__|`+/g, '')
    .replace(/^\s*(?:#+|>|[-*+])\s+/gm, '');
  return normalizeTitle(text, maxLen);
}

function buildTranscriptCandidates({
  transcriptPath = '',
  artifactDirectoryPath = '',
  dataDir = '',
  conversationId = '',
}) {
  const candidates = [];
  const seen = new Set();
  const push = (p) => {
    const clean = typeof p === 'string' ? p.trim() : '';
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    candidates.push(clean);
  };

  push(transcriptPath);
  if (typeof artifactDirectoryPath === 'string' && artifactDirectoryPath.trim()) {
    push(join(artifactDirectoryPath.trim(), '.system_generated', 'logs', 'transcript.jsonl'));
  }
  if (dataDir && conversationId) {
    const safeId = sanitizeConversationId(conversationId);
    if (safeId) {
      push(resolve(dataDir, '..', '..', 'brain', safeId, '.system_generated', 'logs', 'transcript.jsonl'));
    }
  }
  return candidates;
}

export function extractTitleFromTranscript({
  transcriptPath = '',
  artifactDirectoryPath = '',
  dataDir = '',
  conversationId = '',
  maxLen = 36,
} = {}) {
  try {
    const candidates = buildTranscriptCandidates({
      transcriptPath,
      artifactDirectoryPath,
      dataDir,
      conversationId,
    });
    const targetPath = candidates.find((p) => existsSync(p));
    if (!targetPath) return '';

    let fd;
    let head = '';
    try {
      fd = openSync(targetPath, 'r');
      const buf = Buffer.allocUnsafe(TRANSCRIPT_HEAD_BYTES);
      const bytesRead = readSync(fd, buf, 0, TRANSCRIPT_HEAD_BYTES, 0);
      if (bytesRead <= 0) return '';
      head = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close errors
        }
      }
    }

    const lines = head.split(/\r?\n/).slice(0, 6);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (
          (obj?.type === 'USER_INPUT' || obj?.source === 'USER_EXPLICIT') &&
          typeof obj?.content === 'string'
        ) {
          const cleaned = cleanUserRequestText(obj.content, maxLen);
          if (cleaned) return cleaned;
        }
      } catch {
        // Line may be truncated at the 16 KiB head boundary.
        if (line.includes('"type":"USER_INPUT"')) {
          const m = line.match(/<USER_REQUEST>(?:\\r)?\\n([\s\S]{1,300}?)(?:\\n|<\/USER_REQUEST>|")/);
          if (m) {
            const unescaped = m[1]
              .replace(/\\r/g, '')
              .replace(/\\n/g, ' ')
              .replace(/\\"/g, '"')
              .replace(/\\\\/g, '\\');
            const cleaned = cleanUserRequestText(unescaped, maxLen);
            if (cleaned) return cleaned;
          }
        }
      }
    }
    return '';
  } catch {
    return '';
  }
}

export async function fetchConversationTitle(
  conversationId,
  { timeoutMs = DEFAULT_TIMEOUT_MS, lsAddress, csrfToken } = {},
) {
  const cleanId = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!cleanId) return '';

  const addr = String(lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const csrf = String(csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (!addr || !csrf) return '';

  const baseUrl = /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, '') : `http://${addr}`;
  try {
    const res = await fetch(`${baseUrl}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ conversationId: cleanId }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return '';
    const data = await res.json();
    return (
      normalizeTitle(data?.annotations?.title, 80) ||
      normalizeTitle(data?.state?.summary, 60)
    );
  } catch {
    return '';
  }
}

export function createConversationTitleResolver({
  ttlMs = DEFAULT_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  dataDir = '',
} = {}) {
  const cache = new Map();

  function seed(conversationId, title) {
    const cleanId = typeof conversationId === 'string' ? conversationId.trim() : '';
    const normalized = normalizeTitle(title, 80);
    if (!cleanId || !normalized) return;
    cache.set(cleanId, { title: normalized, expiresAt: Date.now() + ttlMs });
  }

  async function resolve(conversationId, fallbackTitle = '', hints = {}) {
    const cleanId = typeof conversationId === 'string' ? conversationId.trim() : '';
    const fallback = normalizeTitle(fallbackTitle, 80);
    if (!cleanId) return fallback;

    const now = Date.now();
    const cached = cache.get(cleanId);
    if (cached && cached.expiresAt > now) {
      if (cached.title) return cached.title;
      if (fallback) return fallback;
      const fromTranscriptCached = extractTitleFromTranscript({
        transcriptPath: hints?.transcriptPath || '',
        artifactDirectoryPath: hints?.artifactDirectoryPath || '',
        dataDir,
        conversationId: cleanId,
      });
      return fromTranscriptCached || '';
    }

    const fetched = await fetchConversationTitle(cleanId, { timeoutMs });
    if (fetched) {
      cache.set(cleanId, { title: fetched, expiresAt: now + ttlMs });
      return fetched;
    }

    if (fallback) {
      cache.set(cleanId, { title: fallback, expiresAt: now + ttlMs });
      return fallback;
    }

    const fromTranscript = extractTitleFromTranscript({
      transcriptPath: hints?.transcriptPath || '',
      artifactDirectoryPath: hints?.artifactDirectoryPath || '',
      dataDir,
      conversationId: cleanId,
    });
    if (fromTranscript) {
      cache.set(cleanId, { title: fromTranscript, expiresAt: now + ttlMs });
      return fromTranscript;
    }

    cache.set(cleanId, { title: '', expiresAt: now + EMPTY_TTL_MS });
    return '';
  }

  return { seed, resolve };
}
