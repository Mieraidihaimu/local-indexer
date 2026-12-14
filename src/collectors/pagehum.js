import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { chunkPlainText } from '../chunker.js';
import { appleTimestampToIso, tableExists, withReadonlySqlite } from './sqlite-reader.js';

export function collectPagehum(appConfig, globalConfig, reportIssue = () => {}) {
  if (!appConfig?.enabled) return [];
  const sources = [];
  const seenIds = new Set();

  // 1. SwiftData default.store
  for (const storePath of appConfig.storePaths || []) {
    if (!storePath || !existsSync(storePath)) continue;
    const rows = withReadonlySqlite(storePath, (db) => {
      if (!tableExists(db, 'ZPLAYLISTITEM')) {
        reportIssue('unexpected_database_schema', storePath);
        return [];
      }
      return db
        .prepare(`
          SELECT Z_PK, ZTITLE, ZSOURCETYPE, ZSOURCEURL, ZSTATUS, ZISFAVORITE,
                 ZPROGRESSPERCENT, ZFULLTEXT, ZTEXTPREVIEW, ZDATEADDED, ZLASTPLAYED
          FROM ZPLAYLISTITEM
          ORDER BY Z_PK ASC
        `)
        .all();
    });

    for (const item of rows || []) {
      const body = (item.ZFULLTEXT || item.ZTEXTPREVIEW || '').trim();
      if (!body) continue;
      const title = (item.ZTITLE || item.ZSOURCEURL || `PageHum Item #${item.Z_PK}`).trim();
      const sourceId = `pagehum:item:${item.Z_PK}:${title.slice(0, 40)}`;
      if (seenIds.has(sourceId)) continue;
      seenIds.add(sourceId);

      const chunks = chunkPlainText(body, {
        heading: title,
        maxChars: globalConfig.chunkSize,
        overlap: globalConfig.chunkOverlap
      });
      if (!chunks.length) continue;

      const createdAt = appleTimestampToIso(item.ZDATEADDED);
      const updatedAt = appleTimestampToIso(item.ZLASTPLAYED) || createdAt;
      const tags = ['pagehum', item.ZSOURCETYPE || 'article'];
      if (item.ZISFAVORITE) tags.push('favorite');
      if (item.ZSTATUS) tags.push(item.ZSTATUS);

      sources.push({
        sourceId,
        app: 'pagehum',
        kind: 'article',
        path: storePath,
        title,
        url: item.ZSOURCEURL || null,
        tags,
        metadata: {
          sourceType: item.ZSOURCETYPE,
          status: item.ZSTATUS,
          isFavorite: Boolean(item.ZISFAVORITE),
          progressPercent: item.ZPROGRESSPERCENT ?? 0
        },
        createdAt,
        updatedAt,
        chunks
      });
    }
  }

  // 2. PageHum Library Backup JSON exports (if user configures backupDirs)
  for (const dir of appConfig.backupDirs || []) {
    if (!dir || !existsSync(dir)) continue;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      reportIssue('directory_read_failed', dir);
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const filePath = join(dir, entry.name);
      try {
        const data = JSON.parse(readFileSync(filePath, 'utf-8'));
        if (data?.format !== 'pagehum-library' || !Array.isArray(data.articles)) continue;
        const fileUpdated = statSync(filePath).mtime.toISOString();
        for (let idx = 0; idx < data.articles.length; idx++) {
          const art = data.articles[idx];
          const body = (art.fullText || '').trim();
          if (!body) continue;
          const title = (art.title || art.sourceURL || `Backup Article ${idx + 1}`).trim();
          const sourceId = `pagehum:backup:${art.sourceURL || title}:${idx}`;
          if (seenIds.has(sourceId)) continue;
          seenIds.add(sourceId);

          const chunks = chunkPlainText(body, {
            heading: title,
            maxChars: globalConfig.chunkSize,
            overlap: globalConfig.chunkOverlap
          });
          const tags = ['pagehum', art.sourceType || 'article'];
          if (art.isFavorite) tags.push('favorite');
          sources.push({
            sourceId,
            app: 'pagehum',
            kind: 'article',
            path: filePath,
            title,
            url: art.sourceURL || null,
            tags,
            metadata: {
              sourceType: art.sourceType,
              status: art.status,
              isFavorite: Boolean(art.isFavorite),
              progressPercent: art.progressPercent ?? 0
            },
            createdAt: typeof art.dateAdded === 'number' ? new Date(art.dateAdded).toISOString() : null,
            updatedAt: typeof art.lastPlayed === 'number' ? new Date(art.lastPlayed).toISOString() : fileUpdated,
            chunks
          });
        }
      } catch (err) {
        reportIssue('file_read_failed', filePath);
        console.error(`[local-indexer] pagehum backup parse error (${filePath}): ${err.message}`);
      }
    }
  }

  return sources;
}
