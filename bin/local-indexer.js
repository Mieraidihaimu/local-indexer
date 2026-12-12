#!/usr/bin/env -S node --no-warnings

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IndexerService } from '../src/collectors/index.js';
import { ensureConfigFile, loadConfig } from '../src/config.js';
import { IndexDatabase } from '../src/db.js';
import { createEmbedder } from '../src/embedder.js';
import { startMcpStdioServer } from '../src/mcp-server.js';
import { AppWatcher } from '../src/watcher.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

function parseArgs(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        if (flags[key]) {
          flags[key] = Array.isArray(flags[key]) ? [...flags[key], next] : [flags[key], next];
        } else {
          flags[key] = next;
        }
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      args.push(token);
    }
  }
  return { cmd: args[0] || 'help', rest: args.slice(1), flags };
}

function toArray(val) {
  if (!val) return undefined;
  return Array.isArray(val) ? val : [val];
}

function printHelp() {
  console.log(`local-indexer — lightweight local watcher, embedder & MCP server

Usage:
  local-indexer index [--full] [--app <name>]        Run incremental (or full) index pass
  local-indexer watch                                Index now and watch app outputs live
  local-indexer search <query> [--app <name>] [--mode hybrid|semantic|keyword] [--limit 8]
  local-indexer get <sourceId>                       Print full reconstructed source
  local-indexer recent [--app <name>] [--limit 15]   List recently indexed items
  local-indexer status                               Show DB counts, embedder & watched paths
  local-indexer mcp [--no-watch]                     Start MCP stdio server
  local-indexer init-config                          Write default config to ~/.config/local-indexer/config.json
  local-indexer print-mcp-config                     Print MCP JSON / TOML snippets
`);
}

async function main() {
  const { cmd, rest, flags } = parseArgs(process.argv.slice(2));
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'init-config') {
    const path = ensureConfigFile(flags.config);
    console.log(`Config ready at: ${path}`);
    return;
  }

  if (cmd === 'print-mcp-config') {
    const binPath = resolve(PROJECT_ROOT, 'bin', 'local-indexer.js');
    console.log('=== JSON (Antigravity ~/.gemini/config/mcp_config.json / Claude / Cursor) ===');
    console.log(
      JSON.stringify(
        {
          mcpServers: {
            'local-indexer': {
              command: process.execPath,
              args: ['--no-warnings', binPath, 'mcp']
            }
          }
        },
        null,
        2
      )
    );
    console.log('\n=== TOML (Codex ~/.codex/config.toml) ===');
    console.log(`[mcp_servers.local-indexer]
command = "${process.execPath}"
args = ["--no-warnings", "${binPath}", "mcp"]`);
    return;
  }

  const config = loadConfig(flags.config);
  const db = new IndexDatabase(config.dbPath);
  const embedder = createEmbedder(flags.embedder || config.embedder);
  const indexer = new IndexerService({ db, embedder, config });

  if (cmd === 'index') {
    const apps = toArray(flags.app);
    const res = await indexer.sync({ apps, full: Boolean(flags.full) });
    console.log(JSON.stringify(res, null, 2));
    db.close();
    return;
  }

  if (cmd === 'watch') {
    const initial = await indexer.sync();
    console.error(
      `[local-indexer] initial index: +${initial.indexed} skipped=${initial.skipped} -${initial.deleted} (${initial.durationMs}ms)`
    );
    const watcher = new AppWatcher({
      config,
      indexer,
      onSync: (res, apps) => {
        console.error(
          `[local-indexer] [${apps.join(',')}] +${res.indexed} skipped=${res.skipped} -${res.deleted} (${res.durationMs}ms)`
        );
      }
    }).start();

    console.error('[local-indexer] watching app outputs (Ctrl+C to stop)...');
    const stop = async () => {
      await watcher.stop();
      db.close();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  if (cmd === 'search') {
    const query = rest.join(' ').trim();
    if (!query) {
      console.error('Error: search requires a query string.');
      process.exitCode = 1;
      db.close();
      return;
    }
    const mode = flags.mode || 'hybrid';
    const queryEmbedding = mode === 'keyword' ? null : await embedder.embedQuery(query);
    const results = db.search({
      query,
      queryEmbedding,
      apps: toArray(flags.app),
      tags: toArray(flags.tag),
      mode,
      limit: Number(flags.limit) || 8
    });
    console.log(JSON.stringify({ query, mode, count: results.length, results }, null, 2));
    db.close();
    return;
  }

  if (cmd === 'get') {
    const id = rest[0];
    if (!id) {
      console.error('Error: get requires a sourceId.');
      process.exitCode = 1;
      db.close();
      return;
    }
    const src = db.getSource(id);
    if (!src) {
      console.error(`Source not found: ${id}`);
      process.exitCode = 1;
      db.close();
      return;
    }
    console.log(JSON.stringify(src, null, 2));
    db.close();
    return;
  }

  if (cmd === 'recent') {
    const items = db.listRecent({ app: flags.app, limit: Number(flags.limit) || 15 });
    console.log(JSON.stringify({ count: items.length, items }, null, 2));
    db.close();
    return;
  }

  if (cmd === 'status') {
    console.log(JSON.stringify(db.getStats(), null, 2));
    db.close();
    return;
  }

  if (cmd === 'mcp') {
    await startMcpStdioServer({
      db,
      embedder,
      indexer,
      config,
      watch: !flags['no-watch']
    });
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  db.close();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[local-indexer] fatal: ${err.stack || err.message}`);
  process.exitCode = 1;
});
