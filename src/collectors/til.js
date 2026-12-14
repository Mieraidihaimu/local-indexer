import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { getTableColumns, tableExists, withReadonlySqlite } from './sqlite-reader.js';

function parseTags(rawTags) {
  if (Array.isArray(rawTags)) return rawTags.map(String);
  if (typeof rawTags !== 'string' || !rawTags.trim()) return [];
  try {
    const parsed = JSON.parse(rawTags);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return rawTags.split(',').map((t) => t.trim()).filter(Boolean);
  }
}

function toIso(val) {
  if (!val) return null;
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) {
    return new Date(s.replace(' ', 'T') + 'Z').toISOString();
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

function makeTitle(content) {
  const firstLine = (content || '').split('\n')[0].trim();
  return firstLine.length > 80 ? firstLine.slice(0, 77) + '...' : firstLine || 'TIL';
}

export async function collectTil(appConfig, reportIssue = () => {}) {
  if (!appConfig?.enabled) return [];
  const sources = [];
  const seenKeys = new Set();

  // 1. Local Wrangler D1 SQLite databases
  const d1Dir = appConfig.wranglerD1Dir;
  if (d1Dir && existsSync(d1Dir)) {
    let files = [];
    try {
      files = readdirSync(d1Dir)
        .filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite')
        .sort();
    } catch {
      reportIssue('directory_read_failed', d1Dir);
      files = [];
    }

    let foundLearnings = false;
    for (const fileName of files) {
      const dbPath = join(d1Dir, fileName);
      const dbKey = basename(fileName, '.sqlite').slice(0, 12);
      const rows = withReadonlySqlite(dbPath, (db) => {
        if (!tableExists(db, 'learnings')) return [];
        foundLearnings = true;
        const cols = getTableColumns(db, 'learnings');
        const hasDemo = cols.has('is_demo');
        const query = hasDemo
          ? 'SELECT id, content, tags, source, created_at, updated_at, is_demo FROM learnings ORDER BY id ASC'
          : 'SELECT id, content, tags, source, created_at, updated_at, 0 AS is_demo FROM learnings ORDER BY id ASC';
        return db.prepare(query).all();
      });

      for (const row of rows || []) {
        const content = (row.content || '').trim();
        if (!content) continue;
        const tags = parseTags(row.tags);
        const dedupeKey = `${content}::${tags.join(',')}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        const allTags = ['til', ...tags];
        if (row.is_demo) allTags.push('demo');
        const sourceLine = row.source ? `\nSource: ${row.source}` : '';
        const tagLine = tags.length ? `\nTags: ${tags.map((t) => `#${t}`).join(' ')}` : '';

        sources.push({
          sourceId: `til:d1:${dbKey}:${row.id}`,
          app: 'til',
          kind: 'til',
          path: dbPath,
          title: makeTitle(content),
          url: row.source?.startsWith('http') ? row.source : null,
          tags: [...new Set(allTags)],
          metadata: {
            learningId: row.id,
            source: row.source || null,
            isDemo: Boolean(row.is_demo)
          },
          createdAt: toIso(row.created_at),
          updatedAt: toIso(row.updated_at || row.created_at),
          chunks: [{
            heading: tags.length ? `TIL [${tags.join(', ')}]` : 'TIL',
            timestampLabel: null,
            timestampSeconds: null,
            text: `${content}${tagLine}${sourceLine}`
          }]
        });
      }
    }
    if (!foundLearnings) reportIssue('learnings_database_unavailable', d1Dir);
  }

  // 2. Optional remote TIL Worker API sync (opt-in via config.apps.til.syncRemote = true)
  if (appConfig.syncRemote && appConfig.cliConfigPath && existsSync(appConfig.cliConfigPath)) {
    try {
      const cliCfg = JSON.parse(readFileSync(appConfig.cliConfigPath, 'utf-8'));
      const apiUrl = cliCfg.api_url;
      if (!apiUrl) {
        reportIssue('invalid_remote_config', appConfig.cliConfigPath);
      } else {
        const headers = { 'Content-Type': 'application/json' };
        if (cliCfg.api_key) headers.Authorization = `Bearer ${cliCfg.api_key}`;
        const res = await fetch(`${apiUrl.replace(/\/$/, '')}/api/learnings?limit=200`, {
          headers,
          signal: AbortSignal.timeout(4000)
        });
        if (res.ok) {
          const data = await res.json();
          const items = Array.isArray(data) ? data : (data?.learnings || data?.items);
          if (!Array.isArray(items)) throw new Error('Invalid learnings response');
          for (const item of items) {
            const content = (item.content || '').trim();
            if (!content) continue;
            const tags = parseTags(item.tags);
            const dedupeKey = `${content}::${tags.join(',')}`;
            if (seenKeys.has(dedupeKey)) continue;
            seenKeys.add(dedupeKey);

            sources.push({
              sourceId: `til:remote:${item.id}`,
              app: 'til',
              kind: 'til',
              path: apiUrl,
              title: makeTitle(content),
              url: item.source?.startsWith('http') ? item.source : null,
              tags: [...new Set(['til', 'remote', ...tags])],
              metadata: { learningId: item.id, source: item.source || null },
              createdAt: toIso(item.created_at),
              updatedAt: toIso(item.updated_at || item.created_at),
              chunks: [{
                heading: tags.length ? `TIL [${tags.join(', ')}]` : 'TIL',
                timestampLabel: null,
                timestampSeconds: null,
                text: `${content}${tags.length ? `\nTags: ${tags.map((t) => `#${t}`).join(' ')}` : ''}`
              }]
            });
          }
        } else {
          reportIssue('remote_sync_failed', appConfig.cliConfigPath);
        }
      }
    } catch (err) {
      reportIssue('remote_sync_failed', appConfig.cliConfigPath);
      console.error(`[local-indexer] TIL remote sync skipped: ${err.message}`);
    }
  }

  return sources;
}
