import { accessSync, constants, existsSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import chokidar from 'chokidar';
import { COLLECTORS } from './collectors/index.js';

function isReadable(p) {
  try {
    accessSync(p, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Watches local app data directories and SQLite DB files (including -wal sidecars),
 * debouncing bursts and re-indexing only the affected app collectors.
 */
export class AppWatcher {
  constructor({ config, indexer, onSync = null }) {
    this.config = config;
    this.indexer = indexer;
    this.onSync = onSync;
    this.watcher = null;
    this.pendingApps = new Set();
    this.timer = null;
    this.targetMap = [];
  }

  start() {
    const watchPaths = new Set();
    this.targetMap = [];

    for (const collector of COLLECTORS) {
      const targets = collector.watchTargets(this.config);
      for (const target of targets) {
        const abs = resolve(target);
        this.targetMap.push({ app: collector.app, target: abs });
        if (existsSync(abs) && isReadable(abs)) {
          watchPaths.add(abs);
        } else if (!existsSync(abs)) {
          // Watch existing parent directory if the DB hasn't been created yet.
          const parent = dirname(abs);
          if (existsSync(parent) && isReadable(parent)) {
            watchPaths.add(parent);
          }
        }
      }
    }

    if (watchPaths.size === 0) {
      return this;
    }

    this.watcher = chokidar.watch([...watchPaths], {
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: {
        stabilityThreshold: 250,
        pollInterval: 100
      },
      ignored: (p) => {
        if (p.endsWith('.caf') || p.endsWith('.wav') || p.endsWith('.m4a') || p.endsWith('.DS_Store')) {
          return true;
        }
        // A fallback parent is needed to notice a new target. Skip its other children.
        const abs = resolve(p);
        return !watchPaths.has(abs) && this.#matchApps(abs).size === 0;
      }
    });

    const handleEvent = (changedPath) => {
      const abs = resolve(changedPath);
      const matchedApps = this.#matchApps(abs);
      for (const app of matchedApps) {
        this.pendingApps.add(app);
      }
      if (this.pendingApps.size > 0) {
        this.#scheduleFlush();
      }
    };

    this.watcher
      .on('add', handleEvent)
      .on('change', handleEvent)
      .on('unlink', handleEvent)
      .on('error', (err) => {
        console.error(`[local-indexer] watcher error: ${err.message}`);
      });

    return this;
  }

  #matchApps(absPath) {
    const matched = new Set();
    for (const { app, target } of this.targetMap) {
      if (
        absPath === target ||
        absPath === `${target}-wal` ||
        absPath === `${target}-shm` ||
        absPath.startsWith(target.endsWith(sep) ? target : target + sep)
      ) {
        matched.add(app);
      }
    }
    return matched;
  }

  #scheduleFlush() {
    if (this.timer) clearTimeout(this.timer);
    const delay = this.config.debounceMs ?? 750;
    this.timer = setTimeout(async () => {
      const apps = [...this.pendingApps];
      this.pendingApps.clear();
      this.timer = null;
      try {
        const res = await this.indexer.sync({ apps });
        if (this.onSync) this.onSync(res, apps);
      } catch (err) {
        console.error(`[local-indexer] incremental sync error: ${err.message}`);
      }
    }, delay);
  }

  async stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
  }
}
