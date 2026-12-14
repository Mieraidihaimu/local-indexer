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
    this.reconcileTimer = null;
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
        let closest = abs;
        while (!existsSync(closest) && dirname(closest) !== closest) {
          closest = dirname(closest);
        }
        if (isReadable(closest)) watchPaths.add(closest);
      }
    }

    const reconcileMs = this.config.reconcileMs ?? 300_000;
    if (reconcileMs > 0 && this.targetMap.length) {
      this.reconcileTimer = setInterval(() => {
        for (const { app } of this.targetMap) this.pendingApps.add(app);
        if (!this.timer) this.#scheduleFlush();
      }, reconcileMs);
      this.reconcileTimer.unref();
    }
    if (!watchPaths.size) return this;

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
        return !watchPaths.has(abs) && this.#matchApps(abs).size === 0
          && !this.targetMap.some(({ target }) => target.startsWith(abs + sep));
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
      .on('addDir', handleEvent)
      .on('change', handleEvent)
      .on('unlink', handleEvent)
      .on('unlinkDir', handleEvent)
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
    clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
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
