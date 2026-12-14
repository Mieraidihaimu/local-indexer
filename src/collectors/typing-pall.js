import { chunkCode } from '../chunker.js';
import { appleTimestampToIso, tableExists, withReadonlySqlite } from './sqlite-reader.js';

function makeTitle(text, pk) {
  const firstLine = (text || '')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) return `TypingPall Pattern #${pk}`;
  return firstLine.length > 76 ? firstLine.slice(0, 73) + '...' : firstLine;
}

export function collectTypingPall(appConfig, globalConfig, reportIssue = () => {}) {
  if (!appConfig?.enabled || !appConfig.dbPath) return [];

  const rows = withReadonlySqlite(appConfig.dbPath, (db) => {
    if (!tableExists(db, 'ZITEM')) {
      reportIssue('unexpected_database_schema', appConfig.dbPath);
      return [];
    }
    return db
      .prepare('SELECT Z_PK, ZTIMESTAMP, ZTEXT, ZLANGUAGE FROM ZITEM ORDER BY Z_PK ASC')
      .all();
  });

  const sources = [];
  for (const row of rows || []) {
    const text = (row.ZTEXT || '').trim();
    if (!text) continue;
    const lang = row.ZLANGUAGE ? String(row.ZLANGUAGE).trim() : null;
    const chunks = chunkCode(text, {
      language: lang,
      maxChars: globalConfig.chunkSize,
      overlap: globalConfig.chunkOverlap
    });
    if (!chunks.length) continue;

    const ts = appleTimestampToIso(row.ZTIMESTAMP);
    sources.push({
      sourceId: `typing-pall:item:${row.Z_PK}`,
      app: 'typing-pall',
      kind: 'code_pattern',
      path: appConfig.dbPath,
      title: makeTitle(text, row.Z_PK),
      url: null,
      tags: ['typing-pall', 'pattern', ...(lang ? [lang.toLowerCase()] : [])],
      metadata: { itemId: row.Z_PK, language: lang },
      createdAt: ts,
      updatedAt: ts,
      chunks
    });
  }
  return sources;
}
