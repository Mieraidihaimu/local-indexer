import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const DEFAULT_DATA_DIR = join(homedir(), '.local', 'share', 'local-indexer');
export const DEFAULT_CONFIG_PATH = join(homedir(), '.config', 'local-indexer', 'config.json');

export function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath === '~') return homedir();
  if (inputPath.startsWith('~/')) return join(homedir(), inputPath.slice(2));
  return resolve(inputPath);
}

export function defaultConfig() {
  return {
    dbPath: process.env.LOCAL_INDEXER_DB || join(DEFAULT_DATA_DIR, 'index.sqlite'),
    embedder: process.env.LOCAL_INDEXER_EMBEDDER || 'bge-small',
    chunkSize: 900,
    chunkOverlap: 140,
    debounceMs: 750,
    apps: {
      audioCapture: {
        enabled: false,
        recordingsDir: null
      },
      marginVoice: {
        enabled: false,
        dbPath: null
      },
      pagehum: {
        enabled: false,
        storePaths: [],
        backupDirs: []
      },
      til: {
        enabled: false,
        wranglerD1Dir: null,
        cliConfigPath: null,
        syncRemote: false
      },
      typingPall: {
        enabled: false,
        dbPath: null
      },
      files: {
        enabled: true,
        paths: [],
        extensions: ['.md', '.txt', '.json']
      }
    }
  };
}

function mergeDeep(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return override === undefined ? base : override;
  }
  const result = { ...base };
  for (const [key, val] of Object.entries(override)) {
    if (val && typeof val === 'object' && !Array.isArray(val) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      result[key] = mergeDeep(base[key], val);
    } else {
      result[key] = val;
    }
  }
  return result;
}

export function loadConfig(configPath = process.env.LOCAL_INDEXER_CONFIG || DEFAULT_CONFIG_PATH) {
  const defaults = defaultConfig();
  const resolvedConfigPath = expandHome(configPath);
  let loaded = {};
  if (resolvedConfigPath && existsSync(resolvedConfigPath)) {
    try {
      loaded = JSON.parse(readFileSync(resolvedConfigPath, 'utf-8'));
    } catch (err) {
      console.error(`[local-indexer] Failed to parse config at ${resolvedConfigPath}: ${err.message}`);
    }
  }
  const cfg = mergeDeep(defaults, loaded);
  cfg.dbPath = expandHome(cfg.dbPath);
  cfg.apps.audioCapture.recordingsDir = expandHome(cfg.apps.audioCapture.recordingsDir);
  cfg.apps.marginVoice.dbPath = expandHome(cfg.apps.marginVoice.dbPath);
  cfg.apps.pagehum.storePaths = (cfg.apps.pagehum.storePaths || []).map(expandHome);
  cfg.apps.pagehum.backupDirs = (cfg.apps.pagehum.backupDirs || []).map(expandHome);
  cfg.apps.til.wranglerD1Dir = expandHome(cfg.apps.til.wranglerD1Dir);
  cfg.apps.til.cliConfigPath = expandHome(cfg.apps.til.cliConfigPath);
  cfg.apps.typingPall.dbPath = expandHome(cfg.apps.typingPall.dbPath);
  cfg.apps.files.paths = (cfg.apps.files.paths || []).map(expandHome);
  return cfg;
}

export function ensureConfigFile(configPath = DEFAULT_CONFIG_PATH) {
  const resolved = expandHome(configPath);
  if (existsSync(resolved)) return resolved;
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, JSON.stringify(defaultConfig(), null, 2) + '\n');
  return resolved;
}
