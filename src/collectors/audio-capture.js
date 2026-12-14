import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { chunkPlainText, chunkTimestampedTranscript } from '../chunker.js';

function parseSessionDate(sessionName, fallbackIso) {
  const m = sessionName.match(/^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/);
  if (!m) return fallbackIso;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? fallbackIso : d.toISOString();
}

function formatSeconds(sec) {
  if (typeof sec !== 'number' || Number.isNaN(sec) || sec < 0) return null;
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function collectBriefChunks(brief) {
  const chunks = [];
  if (brief.summary?.trim()) {
    chunks.push({
      heading: `${brief.template || 'Meeting Brief'} — Summary`,
      timestampLabel: null,
      timestampSeconds: null,
      text: brief.summary.trim()
    });
  }
  if (Array.isArray(brief.decisions) && brief.decisions.length > 0) {
    const lines = brief.decisions.map((d) => {
      const ts = formatSeconds(d.timestampSeconds);
      const prefix = ts ? `[${ts}] ` : '';
      const rat = d.rationale ? ` (Rationale: ${d.rationale})` : '';
      return `- ${prefix}${d.text}${rat}`;
    });
    chunks.push({
      heading: 'Key Decisions',
      timestampLabel: formatSeconds(brief.decisions[0]?.timestampSeconds),
      timestampSeconds: brief.decisions[0]?.timestampSeconds ?? null,
      text: lines.join('\n')
    });
  }
  if (Array.isArray(brief.actionItems) && brief.actionItems.length > 0) {
    const lines = brief.actionItems.map((a) => {
      const ts = formatSeconds(a.timestampSeconds);
      const prefix = ts ? `[${ts}] ` : '';
      const owner = a.owner ? ` (@${a.owner})` : '';
      return `- ${prefix}${a.task}${owner}`;
    });
    chunks.push({
      heading: 'Action Items',
      timestampLabel: formatSeconds(brief.actionItems[0]?.timestampSeconds),
      timestampSeconds: brief.actionItems[0]?.timestampSeconds ?? null,
      text: lines.join('\n')
    });
  }
  if (Array.isArray(brief.openQuestions) && brief.openQuestions.length > 0) {
    chunks.push({
      heading: 'Open Questions',
      timestampLabel: null,
      timestampSeconds: null,
      text: brief.openQuestions.map((q) => `- ${q}`).join('\n')
    });
  }
  if (Array.isArray(brief.scratchpadHighlights) && brief.scratchpadHighlights.length > 0) {
    chunks.push({
      heading: 'Scratchpad Highlights',
      timestampLabel: null,
      timestampSeconds: null,
      text: brief.scratchpadHighlights.map((h) => `- ${h}`).join('\n')
    });
  }
  return chunks;
}

export function collectAudioCapture(appConfig, globalConfig, reportIssue = () => {}) {
  if (!appConfig?.enabled) return [];
  const dir = appConfig.recordingsDir;
  if (!dir || !existsSync(dir)) return [];

  const sources = [];
  let sessionDirs;
  try {
    sessionDirs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    reportIssue('directory_read_failed', dir);
    return [];
  }

  for (const dirent of sessionDirs) {
    const sessionName = dirent.name;
    const sessionPath = join(dir, sessionName);
    const sessionStat = statSync(sessionPath);
    const fallbackIso = sessionStat.mtime.toISOString();
    const createdAt = parseSessionDate(sessionName, fallbackIso);

    // 1. System & microphone transcripts
    for (const [fileName, speaker] of [
      ['system.txt', 'System'],
      ['microphone.txt', 'You']
    ]) {
      const filePath = join(sessionPath, fileName);
      if (!existsSync(filePath)) continue;
      const stat = statSync(filePath);
      const raw = readFileSync(filePath, 'utf-8');
      const chunks = chunkTimestampedTranscript(raw, {
        speaker,
        maxChars: globalConfig.chunkSize
      });
      if (!chunks.length) continue;

      sources.push({
        sourceId: `audio-capture:${sessionName}:${fileName}`,
        app: 'audio-capture',
        kind: 'transcript',
        path: filePath,
        title: `Audio Capture (${sessionName}) — ${speaker}`,
        url: null,
        tags: ['audio-capture', 'transcript', speaker.toLowerCase()],
        metadata: { sessionName, track: fileName, speaker },
        createdAt,
        updatedAt: stat.mtime.toISOString(),
        chunks
      });
    }

    // 2. Meeting brief (brief.json)
    const briefPath = join(sessionPath, 'brief.json');
    if (existsSync(briefPath)) {
      try {
        const stat = statSync(briefPath);
        const brief = JSON.parse(readFileSync(briefPath, 'utf-8'));
        const chunks = collectBriefChunks(brief);
        if (chunks.length) {
          sources.push({
            sourceId: `audio-capture:${sessionName}:brief.json`,
            app: 'audio-capture',
            kind: 'brief',
            path: briefPath,
            title: `Meeting Brief (${sessionName})`,
            url: null,
            tags: ['audio-capture', 'brief', ...(brief.template ? [brief.template] : [])],
            metadata: { sessionName, template: brief.template || null },
            createdAt: brief.generatedAt || createdAt,
            updatedAt: stat.mtime.toISOString(),
            chunks
          });
        }
      } catch (err) {
        reportIssue('file_read_failed', briefPath);
        console.error(`[local-indexer] audio-capture brief parse error (${briefPath}): ${err.message}`);
      }
    }

    // 3. Scratchpad (scratchpad.json) or plain notes (notes.txt)
    const scratchpadPath = join(sessionPath, 'scratchpad.json');
    if (existsSync(scratchpadPath)) {
      try {
        const stat = statSync(scratchpadPath);
        const doc = JSON.parse(readFileSync(scratchpadPath, 'utf-8'));
        const parts = [];
        if (Array.isArray(doc.entries) && doc.entries.length > 0) {
          for (const e of doc.entries) {
            const ts = formatSeconds(e.timestamp ?? e.elapsedSeconds);
            const text = (e.text || e.note || '').trim();
            if (text) parts.push(ts ? `[${ts}] ${text}` : text);
          }
        }
        if (doc.rawNotes?.trim()) {
          parts.push(doc.rawNotes.trim());
        }
        const chunks = chunkPlainText(parts.join('\n'), {
          heading: 'Live Scratchpad',
          maxChars: globalConfig.chunkSize,
          overlap: globalConfig.chunkOverlap
        });
        if (chunks.length) {
          sources.push({
            sourceId: `audio-capture:${sessionName}:scratchpad.json`,
            app: 'audio-capture',
            kind: 'scratchpad',
            path: scratchpadPath,
            title: `Audio Capture Scratchpad (${sessionName})`,
            url: null,
            tags: ['audio-capture', 'scratchpad'],
            metadata: { sessionName },
            createdAt: doc.sessionDate || createdAt,
            updatedAt: stat.mtime.toISOString(),
            chunks
          });
        }
      } catch (err) {
        reportIssue('file_read_failed', scratchpadPath);
        console.error(`[local-indexer] audio-capture scratchpad parse error (${scratchpadPath}): ${err.message}`);
      }
    }

    const notesPath = join(sessionPath, 'notes.txt');
    if (existsSync(notesPath)) {
      const stat = statSync(notesPath);
      const text = readFileSync(notesPath, 'utf-8').trim();
      const chunks = chunkPlainText(text, {
        heading: 'Session Notes',
        maxChars: globalConfig.chunkSize,
        overlap: globalConfig.chunkOverlap
      });
      if (chunks.length) {
        sources.push({
          sourceId: `audio-capture:${sessionName}:notes.txt`,
          app: 'audio-capture',
          kind: 'notes',
          path: notesPath,
          title: `Audio Capture Notes (${sessionName})`,
          url: null,
          tags: ['audio-capture', 'notes'],
          metadata: { sessionName },
          createdAt,
          updatedAt: stat.mtime.toISOString(),
          chunks
        });
      }
    }

    // 4. Bookmarks (bookmarks.json)
    const bookmarksPath = join(sessionPath, 'bookmarks.json');
    if (existsSync(bookmarksPath)) {
      try {
        const stat = statSync(bookmarksPath);
        const list = JSON.parse(readFileSync(bookmarksPath, 'utf-8'));
        if (Array.isArray(list) && list.length > 0) {
          const lines = list
            .map((b) => `- [${b.formattedTimestamp || formatSeconds(b.timestamp) || '00:00'}] ${b.label || 'Bookmark'}`)
            .join('\n');
          sources.push({
            sourceId: `audio-capture:${sessionName}:bookmarks.json`,
            app: 'audio-capture',
            kind: 'bookmarks',
            path: bookmarksPath,
            title: `Audio Capture Bookmarks (${sessionName})`,
            url: null,
            tags: ['audio-capture', 'bookmarks'],
            metadata: { sessionName, count: list.length },
            createdAt,
            updatedAt: stat.mtime.toISOString(),
            chunks: [{
              heading: 'Bookmarks',
              timestampLabel: list[0]?.formattedTimestamp || null,
              timestampSeconds: list[0]?.timestamp ?? null,
              text: lines
            }]
          });
        }
      } catch (err) {
        reportIssue('file_read_failed', bookmarksPath);
        console.error(`[local-indexer] audio-capture bookmarks parse error (${bookmarksPath}): ${err.message}`);
      }
    }
  }

  return sources;
}
