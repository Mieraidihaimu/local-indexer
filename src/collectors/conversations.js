import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { chunkPlainText } from '../chunker.js';

export const CONVERSATION_FORMATS = ['codex', 'claude-code', 'antigravity', 'portable'];

function conversationText(value) {
  if (Array.isArray(value)) {
    value = value
      .filter((block) => ['text', 'input_text', 'output_text'].includes(block?.type))
      .map((block) => block.text)
      .join('\n');
  }
  if (typeof value !== 'string') return '';
  return value
    .replace(/<(environment_context|user_instructions|system-reminder|local-command-stdout|local-command-caveat|command-name|command-message|command-args)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\n]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    .replace(/\b(?:sk-(?:ant-)?[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|AIza[\w-]{35}|AKIA[A-Z0-9]{16})\b/g, '[REDACTED]')
    .replace(/(\bBearer\s+)[\w.+/~=-]{8,}/gi, '$1[REDACTED]')
    .replace(/(\b(?:[\w-]*(?:api[_-]?key|password|secret|access[_-]?token|auth[_-]?token))["']?\s*[:=]\s*["']?)[^\s"'`,;)}\]]{4,}/gi, '$1[REDACTED]')
    .trim();
}

function isoDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
}

function addMessage(session, role, content, timestamp) {
  if (role !== 'user' && role !== 'assistant') return;
  const text = conversationText(content);
  if (text) session.messages.push({ role, text, timestamp: isoDate(timestamp) });
}

function readCodex(record, session) {
  const payload = record.payload;
  if (record.type === 'session_meta' && payload) {
    session.id = payload.id;
    session.cwd = payload.cwd;
    session.createdAt = isoDate(payload.timestamp);
    session.skip = Boolean(payload.parent_thread_id);
  } else if (record.type === 'response_item' && payload?.type === 'message'
    && (payload.role === 'user' || !payload.phase || payload.phase === 'final_answer')) {
    addMessage(session, payload.role, payload.content, record.timestamp);
  }
}

function readClaude(record, session) {
  if (record.isSidechain || record.isMeta || record.isCompactSummary) return;
  if (['custom-title', 'agent-name'].includes(record.type)) {
    session.title = record.customTitle || record.agentName || session.title;
  }
  if (record.type !== 'user' && record.type !== 'assistant') return;
  session.id ||= record.sessionId;
  session.cwd ||= record.cwd;
  if (!record.toolUseResult && record.message?.role === record.type) {
    addMessage(session, record.type, record.message.content, record.timestamp);
  }
}

function readAntigravity(record, session) {
  if (record.event === 'init') {
    session.id ||= record.conversation_id;
    session.cwd ||= record.init?.cwd;
    return;
  }
  const result = record.event === 'result' ? record.result : record;
  if (result?.status === 'SUCCESS' && typeof result.conversation_id === 'string') {
    session.id ||= result.conversation_id;
    if (session.id !== result.conversation_id) throw new Error('Use one Antigravity conversation per file');
    addMessage(session, 'assistant', result.response, result.timestamp);
  }
}

function readPortable(record, session) {
  if (!record || typeof record.id !== 'string' || !record.id.trim() || !Array.isArray(record.messages)) {
    throw new Error('Expected a conversation ID and messages array');
  }
  session.id = record.id;
  session.harness = record.harness;
  session.title = record.title;
  session.cwd = record.projectPath;
  session.project = record.project;
  session.createdAt = isoDate(record.createdAt);
  session.updatedAt = isoDate(record.updatedAt);
  for (const message of record.messages) {
    if (message) addMessage(session, message.role, message.text, message.timestamp);
  }
}

const READERS = {
  codex: readCodex,
  'claude-code': readClaude,
  antigravity: readAntigravity,
  portable: readPortable
};

async function readSession(path, format) {
  const session = { messages: [] };
  const readRecord = READERS[format];
  if (extname(path).toLowerCase() === '.json') {
    readRecord(JSON.parse(await readFile(path, 'utf8')), session);
    return session;
  }

  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (line.trim()) readRecord(JSON.parse(line), session);
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return session;
}

async function* transcriptPaths(path, format) {
  const info = await stat(path);
  if (info.isDirectory()) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'subagents') continue;
      if (entry.isDirectory() || entry.isFile()) {
        yield* transcriptPaths(join(path, entry.name), format);
      }
    }
  } else if (info.isFile()) {
    const ext = extname(path).toLowerCase();
    if ((format === 'portable' && ext === '.json')
      || (format !== 'portable' && ext === '.jsonl')
      || (format === 'antigravity' && ext === '.json')) {
      yield { path, info };
    }
  }
}

const transcriptCache = new WeakMap();

export async function collectConversations(appConfig, config, reportIssue) {
  const previous = transcriptCache.get(appConfig) || new Map();
  const next = new Map();
  const sources = new Map();
  for (const { format, path: root } of appConfig.inputs) {
    if (!CONVERSATION_FORMATS.includes(format) || !root) {
      reportIssue('invalid_input', root);
      continue;
    }
    try {
      for await (const { path, info } of transcriptPaths(root, format)) {
        try {
          const key = `${format}:${path}`;
          const signature = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
          const cached = previous.get(key);
          const source = cached?.signature === signature
            ? cached.source
            : toSource(await readSession(path, format), { path, info, format, config });
          next.set(key, { signature, source });
          if (!source) continue;
          const existing = sources.get(source.sourceId);
          if (!existing || existing.updatedAt <= source.updatedAt) sources.set(source.sourceId, source);
        } catch {
          reportIssue('transcript_read_failed', path);
        }
      }
    } catch {
      reportIssue('transcript_scan_failed', root);
    }
  }
  transcriptCache.set(appConfig, next);
  return [...sources.values()];
}

function toSource(session, { path, info, format, config }) {
  if (session.skip || !session.messages.length) return null;
  const threadId = typeof session.id === 'string' && session.id
    ? session.id
    : basename(path, extname(path));
  const harness = format === 'portable'
    ? (typeof session.harness === 'string' && session.harness.trim().toLowerCase()) || 'portable'
    : format;
  const projectPath = typeof session.cwd === 'string' ? session.cwd : null;
  const project = conversationText(session.project) || (projectPath && basename(projectPath)) || null;
  const firstMessage = session.messages[0];
  const title = conversationText(session.title) || firstMessage.text.split('\n')[0].slice(0, 100);
  const timestamps = session.messages.map((message) => message.timestamp).filter(Boolean).sort();
  const createdAt = session.createdAt || timestamps[0] || info.birthtime.toISOString();
  const updatedAt = session.updatedAt || timestamps.at(-1) || info.mtime.toISOString();
  const chunks = session.messages.flatMap(({ role, text, timestamp }) =>
    chunkPlainText(text, {
      heading: project ? `${project} / ${role}` : role,
      maxChars: config.chunkSize,
      overlap: config.chunkOverlap
    }).map((chunk) => ({ ...chunk, timestampLabel: timestamp }))
  );
  return {
    sourceId: `conversations:${encodeURIComponent(harness)}:${encodeURIComponent(threadId)}`,
    app: 'conversations',
    kind: 'conversation',
    path,
    title,
    tags: ['conversations', harness, project].filter(Boolean),
    metadata: { harness, threadId, project, projectPath },
    createdAt,
    updatedAt,
    chunks
  };
}
