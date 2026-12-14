import { createHash } from 'node:crypto';
import { collectAudioCapture } from './audio-capture.js';
import { collectConversations } from './conversations.js';
import { collectFiles } from './files.js';
import { discoverAppInputs, discoverConversationInputs, inspectCollector } from './health.js';
import { collectMarginVoice } from './margin-voice.js';
import { collectPagehum } from './pagehum.js';
import { collectTil } from './til.js';
import { collectTypingPall } from './typing-pall.js';

export const COLLECTORS = [
  {
    app: 'audio-capture',
    configKey: 'audioCapture',
    paths: (app) => [app.recordingsDir],
    collect: collectAudioCapture
  },
  {
    app: 'margin-voice',
    configKey: 'marginVoice',
    paths: (app) => [app.dbPath],
    sqlitePaths: (app) => [app.dbPath],
    collect: collectMarginVoice
  },
  {
    app: 'pagehum',
    configKey: 'pagehum',
    paths: (app) => [...(app.storePaths || []), ...(app.backupDirs || [])],
    sqlitePaths: (app) => app.storePaths,
    collect: collectPagehum
  },
  {
    app: 'til',
    configKey: 'til',
    paths: (app) => [app.wranglerD1Dir, app.syncRemote && app.cliConfigPath],
    collect: (app, _config, report) => collectTil(app, report)
  },
  {
    app: 'typing-pall',
    configKey: 'typingPall',
    paths: (app) => [app.dbPath],
    sqlitePaths: (app) => [app.dbPath],
    collect: collectTypingPall
  },
  {
    app: 'files',
    configKey: 'files',
    paths: (app) => app.paths,
    collect: collectFiles
  },
  {
    app: 'conversations',
    configKey: 'conversations',
    paths: (app) => (app.inputs || []).map(({ path }) => path),
    collect: collectConversations
  }
].map(({ paths, sqlitePaths, ...collector }) => ({
  ...collector,
  inputPaths: (app) => (paths(app) || []).filter(Boolean),
  watchTargets(config) {
    const app = config.apps?.[collector.configKey];
    if (!app?.enabled) return [];
    const sidecars = (sqlitePaths?.(app) || []).filter(Boolean).map((path) => `${path}-wal`);
    return [...this.inputPaths(app), ...sidecars];
  }
}));

export const APP_NAMES = COLLECTORS.map(({ app }) => app);

function computeSourceHash(source, embedderId) {
  const payload = JSON.stringify({
    embedderId,
    title: source.title,
    url: source.url,
    tags: source.tags,
    metadata: source.metadata,
    ...(source.app === 'conversations' ? { path: source.path, updatedAt: source.updatedAt } : {}),
    chunks: source.chunks.map((c) => ({
      h: c.heading,
      ts: c.timestampLabel,
      t: c.text
    }))
  });
  return createHash('sha256').update(payload).digest('hex');
}

function buildEmbeddingInput(source, chunk) {
  const headerParts = [`[${source.app}]`, source.title];
  if (chunk.heading && chunk.heading !== source.title) {
    headerParts.push(chunk.heading);
  }
  return `${headerParts.join(' — ')}\n${chunk.text}`;
}

export class IndexerService {
  #syncPromise = Promise.resolve();

  constructor({ db, embedder, config }) {
    this.db = db;
    this.embedder = embedder;
    this.config = config;
  }

  health({ discover = false } = {}) {
    const stats = this.db.getStats();
    const coverage = COLLECTORS.map((collector) => {
      const input = inspectCollector(collector, this.config);
      const report = input.enabled ? JSON.parse(this.db.getMeta(`scan:${collector.app}`) || 'null') : null;
      const indexed = stats.apps.find(({ app }) => app === collector.app);
      const issues = [...input.issues, ...(report?.issues || [])].filter(
        ({ code, path }, i, all) => all.findIndex((item) => item.code === code && item.path === path) === i
      );
      return {
        app: collector.app,
        ...input,
        sourceCount: indexed?.source_count || 0,
        lastScanAt: report?.scannedAt || null,
        issues
      };
    });
    return {
      configFileFound: this.config.configFileFound ?? null,
      totalSources: stats.totalSources,
      totalChunks: stats.totalChunks,
      lastRunAt: stats.lastRunAt,
      embedder: { configured: this.embedder.id, lastSyncModel: stats.embedder },
      coverage,
      ...(discover ? {
        suggestedConversationInputs: discoverConversationInputs(),
        suggestedAppInputs: discoverAppInputs()
      } : {})
    };
  }

  async search({ query, mode = 'hybrid', ...filters }) {
    const hasSources = this.db.hasSources(filters.apps);
    const hasCompatibleVectors = mode !== 'keyword' && hasSources
      && this.db.hasSources(filters.apps, this.embedder.id);
    const queryEmbedding = hasCompatibleVectors ? await this.embedder.embedQuery(query) : null;
    const results = hasSources && (mode !== 'semantic' || hasCompatibleVectors)
      ? this.db.search({ query, mode, queryEmbedding, embeddingModel: this.embedder.id, ...filters })
      : [];
    const response = { query, mode, count: results.length, results };
    if (!results.length) {
      const health = this.health();
      const selected = health.coverage.filter(({ app }) => !filters.apps?.length || filters.apps.includes(app));
      const issues = selected.flatMap(({ app, enabled, issues }) =>
        enabled ? issues.map((issue) => ({ app, ...issue })) : []
      );
      let reason = 'no_matches';
      if (!health.totalChunks) reason = 'empty_index';
      else if (!hasSources) reason = 'no_indexed_sources';
      else if (mode === 'semantic' && !hasCompatibleVectors) reason = 'no_compatible_embeddings';
      response.diagnostic = { reason, issues };
    }
    return response;
  }

  sync({ apps = null, full = false } = {}) {
    const run = this.#syncPromise.then(() => this.#doSync({ apps, full }));
    this.#syncPromise = run.catch(() => {});
    return run;
  }

  async #doSync({ apps, full }) {
    const startMs = Date.now();
    const previousModel = this.db.getMeta('embedder');
    const modelChanged = previousModel && previousModel !== this.embedder.id;
    const targetApps = !modelChanged && apps?.length ? new Set(apps) : null;
    const summary = {
      embedder: this.embedder.id,
      durationMs: 0,
      indexed: 0,
      skipped: 0,
      deleted: 0,
      chunksWritten: 0,
      byApp: {}
    };

    for (const collector of COLLECTORS) {
      if (targetApps && !targetApps.has(collector.app)) continue;
      const input = inspectCollector(collector, this.config);
      const existingHashes = this.db.getSourceHashesForApp(collector.app);

      if (!input.enabled) {
        if (this.config.configFileFound !== false) {
          for (const [id, hash] of existingHashes) {
            if (this.db.deleteSource(id, hash)) summary.deleted++;
          }
        }
        continue;
      }

      let collected = [];
      const issues = [...input.issues];
      const reportIssue = (code, path) => issues.push(path ? { code, path } : { code });
      if (input.targets.some(({ status }) => status === 'available')) {
        try {
          collected = await collector.collect(this.config.apps[collector.configKey], this.config, reportIssue);
        } catch (error) {
          reportIssue('collection_failed');
          console.error(`[local-indexer] ${collector.app} scan failed: ${error.message}`);
        }
      }

      const seenIds = new Set();
      const app = { discovered: collected.length, indexed: 0, skipped: 0, deleted: 0 };
      for (const source of collected) {
        if (!source.chunks?.length) continue;
        seenIds.add(source.sourceId);

        const contentHash = computeSourceHash(source, this.embedder.id);
        if (!full && existingHashes.get(source.sourceId) === contentHash) {
          app.skipped++;
          continue;
        }

        const embedTexts = source.chunks.map((chunk) => buildEmbeddingInput(source, chunk));
        let embeddings;
        try {
          embeddings = await this.embedder.embedPassages(embedTexts);
        } catch (error) {
          issues.push({ code: 'embedding_failed' });
          this.db.setMeta(`scan:${collector.app}`, JSON.stringify({ scannedAt: new Date().toISOString(), issues }));
          throw error;
        }
        this.db.upsertSource({ ...source, contentHash, embeddingModel: this.embedder.id }, source.chunks, embeddings);
        app.indexed++;
        summary.chunksWritten += source.chunks.length;
      }

      if (!issues.length) issues.push(...inspectCollector(collector, this.config).issues);
      const unseen = [...existingHashes].filter(([id]) => !seenIds.has(id));
      if (issues.length) {
        app.issues = issues;
        app.retained = unseen.length;
      } else {
        for (const [id, hash] of unseen) {
          if (this.db.deleteSource(id, hash)) app.deleted++;
        }
      }
      this.db.setMeta(`scan:${collector.app}`, JSON.stringify({ scannedAt: new Date().toISOString(), issues }));
      summary.byApp[collector.app] = app;
      summary.indexed += app.indexed;
      summary.skipped += app.skipped;
      summary.deleted += app.deleted;
    }

    this.db.setMeta('embedder', this.embedder.id);
    this.db.setMeta('embedding_dim', String(this.embedder.dim));
    this.db.setMeta('last_run_at', new Date().toISOString());
    summary.durationMs = Date.now() - startMs;
    return summary;
  }
}
