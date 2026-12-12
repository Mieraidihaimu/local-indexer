import { createHash } from 'node:crypto';
import { collectAudioCapture } from './audio-capture.js';
import { collectFiles } from './files.js';
import { collectMarginVoice } from './margin-voice.js';
import { collectPagehum } from './pagehum.js';
import { collectTil } from './til.js';
import { collectTypingPall } from './typing-pall.js';

export const COLLECTORS = [
  {
    app: 'audio-capture',
    configKey: 'audioCapture',
    collect: (cfg) => collectAudioCapture(cfg.apps.audioCapture, cfg),
    watchTargets: (cfg) => {
      const a = cfg.apps.audioCapture;
      return a?.enabled ? [a.recordingsDir].filter(Boolean) : [];
    }
  },
  {
    app: 'margin-voice',
    configKey: 'marginVoice',
    collect: (cfg) => collectMarginVoice(cfg.apps.marginVoice, cfg),
    watchTargets: (cfg) => {
      const m = cfg.apps.marginVoice;
      return m?.enabled && m.dbPath ? [m.dbPath, `${m.dbPath}-wal`] : [];
    }
  },
  {
    app: 'pagehum',
    configKey: 'pagehum',
    collect: (cfg) => collectPagehum(cfg.apps.pagehum, cfg),
    watchTargets: (cfg) => {
      const p = cfg.apps.pagehum;
      if (!p?.enabled) return [];
      const targets = [];
      for (const s of p.storePaths || []) {
        targets.push(s, `${s}-wal`);
      }
      for (const d of p.backupDirs || []) {
        targets.push(d);
      }
      return targets;
    }
  },
  {
    app: 'til',
    configKey: 'til',
    collect: (cfg) => collectTil(cfg.apps.til, cfg),
    watchTargets: (cfg) => {
      const t = cfg.apps.til;
      return t?.enabled && t.wranglerD1Dir ? [t.wranglerD1Dir] : [];
    }
  },
  {
    app: 'typing-pall',
    configKey: 'typingPall',
    collect: (cfg) => collectTypingPall(cfg.apps.typingPall, cfg),
    watchTargets: (cfg) => {
      const tp = cfg.apps.typingPall;
      return tp?.enabled && tp.dbPath ? [tp.dbPath, `${tp.dbPath}-wal`] : [];
    }
  },
  {
    app: 'files',
    configKey: 'files',
    collect: (cfg) => collectFiles(cfg.apps.files, cfg),
    watchTargets: (cfg) => {
      const f = cfg.apps.files;
      return f?.enabled ? (f.paths || []).filter(Boolean) : [];
    }
  }
];

function computeSourceHash(source, embedderId) {
  const payload = JSON.stringify({
    embedderId,
    title: source.title,
    url: source.url,
    tags: source.tags,
    metadata: source.metadata,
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
  constructor({ db, embedder, config }) {
    this.db = db;
    this.embedder = embedder;
    this.config = config;
  }

  #syncPromise = Promise.resolve();

  sync({ apps = null, full = false } = {}) {
    const run = this.#syncPromise.then(() => this.#doSync({ apps, full }));
    this.#syncPromise = run.catch(() => {});
    return run;
  }

  async #doSync({ apps = null, full = false }) {
    const startMs = Date.now();
    const prevEmbedder = this.db.getMeta('embedder');
    const embedderChanged = Boolean(prevEmbedder && prevEmbedder !== this.embedder.id);
    if (embedderChanged) {
      this.db.clearAll();
    }

    const targetAppSet = !embedderChanged && Array.isArray(apps) && apps.length > 0 ? new Set(apps) : null;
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
      if (targetAppSet && !targetAppSet.has(collector.app)) continue;

      const appCfg = this.config.apps?.[collector.configKey];
      const existingHashes = this.db.getSourceHashesForApp(collector.app);

      if (!appCfg?.enabled) {
        for (const sourceId of existingHashes.keys()) {
          this.db.deleteSource(sourceId);
          summary.deleted++;
        }
        continue;
      }

      const collected = await collector.collect(this.config);
      const seenIds = new Set();
      let appIndexed = 0;
      let appSkipped = 0;
      let appDeleted = 0;

      for (const source of collected) {
        if (!source.chunks || source.chunks.length === 0) continue;
        seenIds.add(source.sourceId);

        const contentHash = computeSourceHash(source, this.embedder.id);
        if (!full && existingHashes.get(source.sourceId) === contentHash) {
          appSkipped++;
          summary.skipped++;
          continue;
        }

        const embedTexts = source.chunks.map((c) => buildEmbeddingInput(source, c));
        const embeddings = await this.embedder.embedPassages(embedTexts);
        this.db.upsertSource({ ...source, contentHash }, source.chunks, embeddings);
        appIndexed++;
        summary.indexed++;
        summary.chunksWritten += source.chunks.length;
      }

      for (const oldId of existingHashes.keys()) {
        if (!seenIds.has(oldId)) {
          this.db.deleteSource(oldId);
          appDeleted++;
          summary.deleted++;
        }
      }

      summary.byApp[collector.app] = {
        discovered: collected.length,
        indexed: appIndexed,
        skipped: appSkipped,
        deleted: appDeleted
      };
    }

    this.db.setMeta('embedder', this.embedder.id);
    this.db.setMeta('embedding_dim', String(this.embedder.dim));
    this.db.setMeta('last_run_at', new Date().toISOString());
    summary.durationMs = Date.now() - startMs;
    return summary;
  }
}
