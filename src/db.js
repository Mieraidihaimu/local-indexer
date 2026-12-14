import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bufferToFloat32, dotProduct, float32ToBuffer } from './embedder.js';

const SCHEMA_VERSION = '2';

function buildFtsQuery(rawQuery) {
  const tokens = (rawQuery || '')
    .toLowerCase()
    .match(/[a-z0-9_]+/g);
  if (!tokens || tokens.length === 0) return null;
  const unique = [...new Set(tokens)].slice(0, 12);
  return unique.map((t) => `"${t}"`).join(' OR ');
}

export class IndexDatabase {
  constructor(dbPath, { includeConversations = true } = {}) {
    this.dbPath = dbPath;
    this.includeConversations = includeConversations;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.#initSchema();
  }

  #initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sources (
        source_id TEXT PRIMARY KEY,
        app TEXT NOT NULL,
        kind TEXT NOT NULL,
        path TEXT,
        title TEXT NOT NULL,
        url TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        content_hash TEXT NOT NULL,
        embedding_model TEXT,
        created_at TEXT,
        updated_at TEXT,
        indexed_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sources_app ON sources(app);
      CREATE INDEX IF NOT EXISTS idx_sources_updated ON sources(updated_at DESC);

      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        heading TEXT,
        timestamp_label TEXT,
        timestamp_seconds REAL,
        text TEXT NOT NULL,
        char_count INTEGER NOT NULL,
        embedding BLOB,
        UNIQUE(source_id, chunk_index)
      );

      CREATE INDEX IF NOT EXISTS idx_chunks_source ON chunks(source_id, chunk_index);

      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        chunk_id UNINDEXED,
        source_id UNINDEXED,
        app,
        title,
        heading,
        tags,
        text,
        tokenize = "porter unicode61 remove_diacritics 2"
      );
    `);

    if (this.getMeta('schema_version') === SCHEMA_VERSION) return;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const columns = this.db.prepare('PRAGMA table_info(sources)').all();
      if (!columns.some(({ name }) => name === 'embedding_model')) {
        this.db.exec('ALTER TABLE sources ADD COLUMN embedding_model TEXT;');
        this.db.prepare('UPDATE sources SET embedding_model = ?').run(this.getMeta('embedder'));
      }
      this.setMeta('schema_version', SCHEMA_VERSION);
      this.db.exec('COMMIT;');
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this.db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(key, String(value));
  }

  getSourceHashesForApp(app) {
    const rows = this.db
      .prepare('SELECT source_id, content_hash FROM sources WHERE app = ?')
      .all(app);
    const map = new Map();
    for (const r of rows) {
      map.set(r.source_id, r.content_hash);
    }
    return map;
  }

  upsertSource(source, chunks, embeddings) {
    const now = new Date().toISOString();
    const tagsJson = JSON.stringify(source.tags || []);
    const metadataJson = JSON.stringify(source.metadata || {});
    const tagsText = (source.tags || []).join(' ');

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(`
          INSERT INTO sources (
            source_id, app, kind, path, title, url, tags_json, metadata_json,
            content_hash, embedding_model, created_at, updated_at, indexed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(source_id) DO UPDATE SET
            app = excluded.app,
            kind = excluded.kind,
            path = excluded.path,
            title = excluded.title,
            url = excluded.url,
            tags_json = excluded.tags_json,
            metadata_json = excluded.metadata_json,
            content_hash = excluded.content_hash,
            embedding_model = excluded.embedding_model,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            indexed_at = excluded.indexed_at
        `)
        .run(
          source.sourceId,
          source.app,
          source.kind,
          source.path || null,
          source.title,
          source.url || null,
          tagsJson,
          metadataJson,
          source.contentHash,
          source.embeddingModel || null,
          source.createdAt || null,
          source.updatedAt || null,
          now
        );

      this.db.prepare('DELETE FROM chunks_fts WHERE source_id = ?').run(source.sourceId);
      this.db.prepare('DELETE FROM chunks WHERE source_id = ?').run(source.sourceId);

      const insertChunk = this.db.prepare(`
        INSERT INTO chunks (
          source_id, chunk_index, heading, timestamp_label, timestamp_seconds,
          text, char_count, embedding
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertFts = this.db.prepare(`
        INSERT INTO chunks_fts (chunk_id, source_id, app, title, heading, tags, text)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const embBlob = embeddings[i] ? float32ToBuffer(embeddings[i]) : null;
        const res = insertChunk.run(
          source.sourceId,
          i,
          chunk.heading || null,
          chunk.timestampLabel || null,
          chunk.timestampSeconds ?? null,
          chunk.text,
          chunk.text.length,
          embBlob
        );
        insertFts.run(
          Number(res.lastInsertRowid),
          source.sourceId,
          source.app,
          source.title,
          chunk.heading || '',
          tagsText,
          chunk.text
        );
      }

      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  deleteSource(sourceId, expectedHash) {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const deleted = expectedHash === undefined
        ? this.db.prepare('DELETE FROM sources WHERE source_id = ?').run(sourceId)
        : this.db.prepare('DELETE FROM sources WHERE source_id = ? AND content_hash = ?').run(sourceId, expectedHash);
      if (deleted.changes) this.db.prepare('DELETE FROM chunks_fts WHERE source_id = ?').run(sourceId);
      this.db.exec('COMMIT;');
      return Boolean(deleted.changes);
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  #appScope(apps) {
    const conditions = this.includeConversations ? [] : ["s.app <> 'conversations'"];
    const params = [];
    if (Array.isArray(apps) && apps.length > 0) {
      const placeholders = apps.map(() => '?').join(', ');
      conditions.push(`s.app IN (${placeholders})`);
      params.push(...apps);
    }
    return { conditions, params };
  }

  hasSources(apps, embeddingModel) {
    const { conditions, params } = this.#appScope(apps);
    if (embeddingModel) {
      conditions.push('s.embedding_model = ?');
      params.push(embeddingModel);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return Boolean(this.db.prepare(`SELECT 1 FROM sources s ${where} LIMIT 1`).get(...params));
  }

  search({ query, queryEmbedding = null, embeddingModel = null, apps = null, tags = null, after = null, before = null, mode = 'hybrid', limit = 10 }) {
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
    const { conditions, params } = this.#appScope(apps);
    if (after) {
      conditions.push(`COALESCE(s.updated_at, s.created_at) >= ?`);
      params.push(after);
    }
    if (before) {
      conditions.push(`COALESCE(s.updated_at, s.created_at) <= ?`);
      params.push(before);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`
        SELECT
          c.id AS chunk_id,
          c.source_id,
          c.chunk_index,
          c.heading,
          c.timestamp_label,
          c.timestamp_seconds,
          c.text,
          c.embedding,
          s.app,
          s.kind,
          s.path,
          s.title,
          s.url,
          s.tags_json,
          s.metadata_json,
          s.embedding_model,
          s.created_at,
          s.updated_at
        FROM chunks c
        JOIN sources s ON s.source_id = c.source_id
        ${whereClause}
      `)
      .all(...params);

    const tagFilter = Array.isArray(tags) && tags.length > 0
      ? new Set(tags.map((t) => String(t).toLowerCase()))
      : null;

    const candidateMap = new Map();
    for (const row of rows) {
      const rowTags = JSON.parse(row.tags_json || '[]');
      if (tagFilter) {
        const hasTag = rowTags.some((t) => tagFilter.has(String(t).toLowerCase()));
        if (!hasTag) continue;
      }
      candidateMap.set(row.chunk_id, { ...row, tags: rowTags });
    }

    if (candidateMap.size === 0) return [];

    // 1. FTS5 keyword rank
    const ftsRanks = new Map();
    const ftsQuery = buildFtsQuery(query);
    if (ftsQuery && (mode === 'hybrid' || mode === 'keyword')) {
      const ftsRows = this.db
        .prepare(`
          SELECT chunk_id, bm25(chunks_fts) AS rank
          FROM chunks_fts
          WHERE chunks_fts MATCH ?
          ORDER BY rank ASC
        `)
        .iterate(ftsQuery);
      let idx = 0;
      for (const fr of ftsRows) {
        if (candidateMap.has(fr.chunk_id)) {
          ftsRanks.set(fr.chunk_id, { rank: idx + 1, bm25: fr.rank });
          idx++;
          if (idx >= Math.max(50, safeLimit * 5)) break;
        }
      }
    }

    // 2. Vector cosine similarity rank
    const vecRanks = new Map();
    if (queryEmbedding && (mode === 'hybrid' || mode === 'semantic')) {
      const scored = [];
      for (const [chunkId, row] of candidateMap.entries()) {
        if (embeddingModel && row.embedding_model !== embeddingModel) continue;
        const emb = bufferToFloat32(row.embedding);
        if (!emb) continue;
        const sim = dotProduct(queryEmbedding, emb);
        scored.push({ chunkId, sim });
      }
      scored.sort((a, b) => b.sim - a.sim);
      for (let i = 0; i < scored.length; i++) {
        vecRanks.set(scored[i].chunkId, { rank: i + 1, sim: scored[i].sim });
      }
    }

    // 3. Fuse via Reciprocal Rank Fusion (RRF)
    const k = 60;
    const results = [];
    for (const [chunkId, row] of candidateMap.entries()) {
      const fts = ftsRanks.get(chunkId);
      const vec = vecRanks.get(chunkId);

      if (mode === 'keyword' && !fts) continue;
      if (mode === 'semantic' && !vec) continue;
      if (mode === 'hybrid' && !fts && !vec) continue;

      let score = 0;
      if (mode === 'keyword') {
        score = 1 / (k + fts.rank);
      } else if (mode === 'semantic') {
        score = vec.sim;
      } else {
        // Hybrid: RRF + gentle semantic tie-breaker
        const vecPart = vec ? 1.2 / (k + vec.rank) : 0;
        const ftsPart = fts ? 1.0 / (k + fts.rank) : 0;
        const simBoost = vec ? Math.max(0, vec.sim) * 0.01 : 0;
        score = vecPart + ftsPart + simBoost;
      }

      results.push({
        sourceId: row.source_id,
        app: row.app,
        kind: row.kind,
        title: row.title,
        heading: row.heading,
        timestampLabel: row.timestamp_label,
        timestampSeconds: row.timestamp_seconds,
        chunkIndex: row.chunk_index,
        text: row.text,
        tags: row.tags,
        url: row.url,
        path: row.path,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        metadata: JSON.parse(row.metadata_json || '{}'),
        score: Number(score.toFixed(6)),
        semanticSimilarity: vec ? Number(vec.sim.toFixed(4)) : null,
        keywordMatch: Boolean(fts)
      });
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, safeLimit);
  }

  getSource(sourceIdOrPrefix) {
    const scope = this.includeConversations ? '' : "AND app <> 'conversations'";
    let source = this.db
      .prepare(`SELECT * FROM sources WHERE source_id = ? ${scope}`)
      .get(sourceIdOrPrefix);
    if (!source) {
      source = this.db
        .prepare(`SELECT * FROM sources WHERE source_id LIKE ? ${scope} ORDER BY updated_at DESC LIMIT 1`)
        .get(`%${sourceIdOrPrefix}%`);
    }
    if (!source) return null;

    const chunks = this.db
      .prepare(`
        SELECT chunk_index, heading, timestamp_label, timestamp_seconds, text, char_count
        FROM chunks
        WHERE source_id = ?
        ORDER BY chunk_index ASC
      `)
      .all(source.source_id);

    return {
      sourceId: source.source_id,
      app: source.app,
      kind: source.kind,
      path: source.path,
      title: source.title,
      url: source.url,
      tags: JSON.parse(source.tags_json || '[]'),
      metadata: JSON.parse(source.metadata_json || '{}'),
      createdAt: source.created_at,
      updatedAt: source.updated_at,
      indexedAt: source.indexed_at,
      chunks
    };
  }

  listRecent({ app = null, limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    const { conditions, params } = this.#appScope(app ? [app] : null);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`
        SELECT
          s.source_id, s.app, s.kind, s.title, s.url, s.path,
          s.tags_json, s.created_at, s.updated_at, s.indexed_at,
          COUNT(c.id) AS chunk_count,
          COALESCE(SUM(c.char_count), 0) AS total_chars
        FROM sources s
        LEFT JOIN chunks c ON c.source_id = s.source_id
        ${where}
        GROUP BY s.source_id
        ORDER BY COALESCE(s.updated_at, s.created_at, s.indexed_at) DESC
        LIMIT ?
      `)
      .all(...params, safeLimit);

    return rows.map((r) => ({
      sourceId: r.source_id,
      app: r.app,
      kind: r.kind,
      title: r.title,
      url: r.url,
      path: r.path,
      tags: JSON.parse(r.tags_json || '[]'),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      indexedAt: r.indexed_at,
      chunkCount: r.chunk_count,
      totalChars: r.total_chars
    }));
  }

  getStats() {
    const where = this.includeConversations ? '' : "WHERE s.app <> 'conversations'";
    const byApp = this.db
      .prepare(`
        SELECT
          s.app,
          COUNT(DISTINCT s.source_id) AS source_count,
          COUNT(c.id) AS chunk_count,
          COALESCE(SUM(c.char_count), 0) AS total_chars,
          MAX(s.indexed_at) AS last_indexed_at
        FROM sources s
        LEFT JOIN chunks c ON c.source_id = s.source_id
        ${where}
        GROUP BY s.app
        ORDER BY s.app ASC
      `)
      .all();

    const totals = this.db
      .prepare(`
        SELECT
          COUNT(DISTINCT s.source_id) AS total_sources,
          COUNT(c.id) AS total_chunks,
          COALESCE(SUM(c.char_count), 0) AS total_chars
        FROM sources s
        LEFT JOIN chunks c ON c.source_id = s.source_id
        ${where}
      `)
      .get();

    return {
      dbPath: this.dbPath,
      embedder: this.getMeta('embedder'),
      embeddingDim: Number(this.getMeta('embedding_dim')) || null,
      lastRunAt: this.getMeta('last_run_at'),
      totalSources: totals?.total_sources || 0,
      totalChunks: totals?.total_chunks || 0,
      totalChars: totals?.total_chars || 0,
      apps: byApp
    };
  }

  close() {
    this.db.close();
  }
}
