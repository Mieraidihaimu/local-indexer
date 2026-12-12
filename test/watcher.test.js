import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { IndexerService } from '../src/collectors/index.js';
import { defaultConfig } from '../src/config.js';
import { IndexDatabase } from '../src/db.js';
import { createEmbedder } from '../src/embedder.js';
import { AppWatcher } from '../src/watcher.js';

test('AppWatcher detects new files and triggers incremental re-index', async () => {
  const root = mkdtempSync(join(tmpdir(), 'local-indexer-watch-'));
  let db = null;
  let watcher = null;
  try {
    const notesDir = join(root, 'notes');
    const otherDir = join(root, 'unrelated');
    mkdirSync(notesDir, { recursive: true });
    mkdirSync(otherDir);

    const config = defaultConfig();
    config.dbPath = join(root, 'index.sqlite');
    config.embedder = 'hash-128';
    config.debounceMs = 100;
    config.apps.files.paths = [notesDir, join(root, 'missing.md')];

    db = new IndexDatabase(config.dbPath);
    const embedder = createEmbedder(config.embedder);
    const indexer = new IndexerService({ db, embedder, config });
    await indexer.sync();

    let resolveSync;
    const synced = new Promise((resolve) => {
      resolveSync = resolve;
    });

    watcher = new AppWatcher({
      config,
      indexer,
      onSync: (res, apps) => resolveSync({ res, apps })
    }).start();

    await new Promise((resolve, reject) => {
      watcher.watcher.once('ready', resolve);
      watcher.watcher.once('error', reject);
    });
    assert.ok(!Object.hasOwn(watcher.watcher.getWatched(), otherDir));
    writeFileSync(join(notesDir, 'live-note.md'), '# Live\nWatched output appears automatically.\n');

    const { res, apps } = await Promise.race([
      synced,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Watcher sync timed out')), 5000))
    ]);

    assert.deepEqual(apps, ['files']);
    assert.equal(res.indexed, 1);
    assert.equal(db.getStats().totalSources, 1);
  } finally {
    if (watcher) await watcher.stop();
    if (db) db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
