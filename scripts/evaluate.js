import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = join(import.meta.dirname, '..');
const embedder = process.argv.includes('--hash') ? 'hash' : 'bge-small';
const useTokens = process.argv.includes('--tokens');
const tokenizer = useTokens ? await loadTokenizer() : null;
const sizeOf = tokenizer
  ? text => tokenizer.encode(text, [], []).length
  : text => Buffer.byteLength(text);

async function loadTokenizer() {
  const [{ Tiktoken }, { default: ranks }] = await Promise.all([
    import('js-tiktoken/lite'),
    import('js-tiktoken/ranks/o200k_base')
  ]);
  return new Tiktoken(ranks);
}

// Keep the answer key outside the indexed paths. Require evidence in the right
// file so that a reference in a test or a mention in the README cannot pass.
// Each row has optional shorter search terms, the original query, the file and required text.
const cases = [
  [null, 'buildFtsQuery', 'src/db.js', 'slice(0, 12)'],
  [null, 'computeSourceHash', 'src/collectors/index.js', "createHash('sha256')"],
  [null, 'SKIP_DIRS', 'src/collectors/files.js', "'node_modules'"],
  [null, 'LOCAL_INDEXER_OFFLINE', 'src/embedder.js', 'env.allowRemoteModels = false'],
  [null, 'chunkTimestampedTranscript', 'src/chunker.js', 'overlapLines = 2'],
  [null, 'awaitWriteFinish', 'src/watcher.js', 'stabilityThreshold: 250'],
  [null, 'startMcpStdioServer', 'src/mcp-server.js', 'await server.connect(transport)'],
  [null, 'syncRemote', 'src/collectors/til.js', 'AbortSignal.timeout(4000)'],
  ['skip large files size', 'How big can a file be before it is skipped?', 'src/collectors/files.js', 'stat.size > 5 * 1024 * 1024'],
  ['default config chunk size overlap', 'What are the default chunk size and overlap?', 'src/config.js', 'chunkSize: 900', 'chunkOverlap: 140'],
  ['semantic keyword rank fusion', 'How are semantic and keyword ranks combined?', 'src/db.js', 'score = vecPart + ftsPart + simBoost'],
  ['embedder changed reindex', 'What happens when the embedding model changes?', 'src/collectors/index.js', 'const modelChanged = previousModel && previousModel !== this.embedder.id', 'computeSourceHash(source, this.embedder.id)'],
  ['locked SQLite read', 'How do we read a locked SQLite database?', 'src/collectors/sqlite-reader.js', "['-wal', '-shm']"],
  ['watcher debounce delay', 'How long does the watcher debounce changes?', 'src/watcher.js', 'this.config.debounceMs ?? 750'],
  ['disable indexing startup', 'How do I turn off automatic indexing on startup?', 'README.md', '--no-watch'],
  ['MCP search results limit max', 'How many search results can the MCP tool return?', 'src/mcp-server.js', 'max(30).default(8)']
].map(([terms, query, file, ...evidence]) => {
  const path = join(root, file);
  const text = readFileSync(path, 'utf8');
  if (!evidence.every(part => text.includes(part))) throw new Error(`Stale answer key for ${query} in ${file}`);
  return { terms, query, path, evidence, fileSize: sizeOf(text) };
});

const baseline = cases.reduce((sum, item) => sum + item.fileSize, 0);

async function call(client, name, args = {}) {
  const start = performance.now();
  const response = await client.callTool({ name, arguments: args });
  const ms = performance.now() - start;
  const text = response.content[0].text;
  if (response.isError) throw new Error(text);
  return { data: JSON.parse(text), ms, text };
}

async function measure(client, item, mode, limit, query = item.query) {
  const { data, ms, text } = await call(client, 'search_knowledge', {
    query, apps: ['files'], mode, limit
  });
  const chunks = data.results.filter(r => r.path === item.path);
  const hit = item.evidence.every(part => chunks.some(r => r.text.includes(part)));
  const compact = data.results.map(({ sourceId, chunkIndex, text }) => ({ sourceId, chunkIndex, text }));
  return { ...item, hit, ms, responseSize: sizeOf(text), compactSize: sizeOf(JSON.stringify(compact)) };
}

function report(name, runs) {
  const misses = runs.filter(r => !r.hit);
  const fallback = misses.reduce((sum, r) => sum + r.fileSize, 0);
  const total = runs.reduce((sum, r) => sum + r.responseSize, fallback);
  const compact = runs.reduce((sum, r) => sum + r.compactSize, fallback);
  const times = runs.map(r => r.ms).sort((a, b) => a - b);
  const symbols = runs.filter(r => !r.terms && r.hit).length;
  const questions = runs.length - misses.length - symbols;
  const saved = size => `${(100 * (1 - size / baseline)).toFixed(1)}%`;
  const middle = Math.floor(times.length / 2);
  const median = ((times[middle] + times[Math.floor((times.length - 1) / 2)]) / 2).toFixed(1);
  console.log(name.padEnd(14), [symbols, questions, misses.length, total, saved(total), compact, saved(compact), median]
    .map(value => String(value).padStart(8)).join(' '));
  if (process.argv.includes('--verbose')) {
    for (const item of misses) console.log(`  Miss: ${item.query}`);
  }
}

async function evaluate(chunkSize, chunkOverlap) {
  const dir = mkdtempSync(join(tmpdir(), 'local-indexer-eval-'));
  const client = new Client({ name: 'retrieval-eval', version: '1.0.0' });
  try {
    const config = join(dir, 'config.json');
    const dbPath = join(dir, 'index.sqlite');
    const paths = ['src', 'bin', 'test', 'README.md', 'package.json'].map(p => join(root, p));
    writeFileSync(config, JSON.stringify({
      dbPath, embedder, chunkSize, chunkOverlap,
      apps: { files: { paths, extensions: ['.js', '.md', '.json'] } }
    }));
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--no-warnings', join(root, 'bin/local-indexer.js'), 'mcp', '--no-watch', '--config', config],
      env: { LOCAL_INDEXER_OFFLINE: '1', LOCAL_INDEXER_DB: dbPath }
    }));
    const { data: status } = await call(client, 'index_status');
    if (status.dbPath !== dbPath || status.totalSources !== 0) throw new Error('Expected an empty temporary index');
    const { data } = await call(client, 'reindex_now', { apps: ['files'] });
    if (!data.indexed) throw new Error('No repository files indexed');
    console.log(`\n${data.embedder}, chunks ${chunkSize}/${chunkOverlap}, ${data.indexed} files, ${data.chunksWritten} chunks, index ${data.durationMs} ms`);
    const totalLabel = useTokens ? 'Total T' : 'Total B';
    console.log(`Mode / limit    Symbols       Qs    Reads  ${totalLabel}    Saved  Trimmed    Saved   p50 ms`);
    for (const mode of ['keyword', 'hybrid', 'semantic', 'focused']) {
      const limits = mode === 'focused' ? [2, 3] : [1, 2, 3, 8];
      for (const limit of limits) {
        const results = [];
        for (const item of cases) {
          if (mode === 'focused') {
            results.push(await measure(client, item, item.terms ? 'hybrid' : 'keyword', limit, item.terms || item.query));
          } else {
            results.push(await measure(client, item, mode, limit));
          }
        }
        report(`${mode}-${limit}`, results);
      }
    }
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const unit = useTokens ? 'tokens (o200k_base)' : 'bytes';
console.log(`Full-file baseline: ${cases.length} reads, ${baseline} ${unit}`);
await evaluate(900, 140);
await evaluate(450, 70);
