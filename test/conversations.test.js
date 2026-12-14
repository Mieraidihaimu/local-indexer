import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { IndexerService } from '../src/collectors/index.js';
import { defaultConfig } from '../src/config.js';
import { IndexDatabase } from '../src/db.js';
import { createEmbedder } from '../src/embedder.js';

const stamp = '2026-12-12T08:00:00Z';
const jsonl = (records) => records.map((record) => JSON.stringify(record)).join('\n') + '\n';

test('Conversation adapters index visible text with source provenance and exclude tool output', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'local-indexer-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixtures = {
    'codex.jsonl': ['codex', jsonl([
      { type: 'session_meta', payload: { id: 'codex-1', cwd: '/work/demo', timestamp: stamp } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [
        { type: 'input_text', text: '<environment_context>hiddencontext</environment_context>How is the cache keyed?' }
      ] } },
      { type: 'response_item', payload: { type: 'reasoning', content: [{ type: 'output_text', text: 'hiddenreasoning' }] } },
      { type: 'response_item', timestamp: stamp, payload: {
        type: 'message', role: 'assistant', phase: 'final_answer',
        content: [{ type: 'output_text', text: 'Codexcache uses project IDs. api_key=fake_fixture_secret.' }]
      } }
    ])],
    'claude.jsonl': ['claude-code', jsonl([
      { type: 'assistant', sessionId: 'claude-1', cwd: '/work/demo', timestamp: stamp, message: {
        role: 'assistant', content: [
          { type: 'thinking', thinking: 'hiddenreasoning' },
          { type: 'tool_use', input: { command: 'hiddencommand' } },
          { type: 'text', text: 'Claudecache restores the original decision.' }
        ]
      } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'hiddenresult' }] } }
    ])],
    'antigravity.jsonl': ['antigravity', jsonl([
      { event: 'init', conversation_id: 'agy-1', init: { cwd: '/work/demo' } },
      { event: 'step_update', step_update: { step_type: 'tool', tool_info: { output: 'hiddenresult' } } },
      { event: 'result', result: { conversation_id: 'agy-1', status: 'SUCCESS', response: 'Antigravitycache stores reusable solutions.' } }
    ])],
    'antigravity-single.json': ['antigravity', JSON.stringify({
      conversation_id: 'agy-2', status: 'SUCCESS', response: 'A single Antigravity run.'
    })],
    'custom.json': ['portable', JSON.stringify({
      id: 'custom-1', harness: 'example-agent', project: 'demo',
      messages: [{ role: 'assistant', text: 'Portablecache uses standard messages.', timestamp: stamp }]
    })]
  };
  const config = defaultConfig();
  config.apps.conversations = {
    enabled: true,
    inputs: Object.entries(fixtures).map(([name, [format, body]]) => {
      const path = join(root, name);
      writeFileSync(path, body);
      return { format, path };
    })
  };
  const db = new IndexDatabase(join(root, 'index.sqlite'));
  try {
    const embedder = createEmbedder('hash-128');
    const indexer = new IndexerService({ config, db, embedder });
    assert.equal((await indexer.sync()).indexed, 5);
    assert.equal((await indexer.sync()).skipped, 5);
    for (const [query, tag, threadId] of [
      ['Codexcache', 'codex', 'codex-1'],
      ['Claudecache', 'claude-code', 'claude-1'],
      ['Antigravitycache', 'antigravity', 'agy-1'],
      ['Portablecache', 'example-agent', 'custom-1']
    ]) {
      const result = await indexer.search({ query, apps: ['conversations'], tags: [tag], mode: 'keyword' });
      assert.equal(result.count, 1);
      assert.equal(result.results[0].metadata.threadId, threadId);
      assert.equal(result.results[0].metadata.project, 'demo');
      if (tag === 'codex') {
        assert.equal(result.results[0].timestampLabel, '2026-12-12T08:00:00.000Z');
        assert.match(result.results[0].text, /\[REDACTED\]/);
      }
    }

    const hidden = await indexer.search({
      query: 'hiddenreasoning hiddencontext hiddenresult hiddencommand fake_fixture_secret',
      mode: 'keyword'
    });
    assert.deepEqual(hidden.results, []);
    assert.equal(hidden.diagnostic.reason, 'no_matches');

    const disabled = new IndexDatabase(join(root, 'index.sqlite'), { includeConversations: false });
    try {
      assert.equal(disabled.hasSources(), false);
      assert.deepEqual(disabled.listRecent(), []);
      assert.equal(disabled.getSource('conversations:codex:codex-1'), null);
    } finally {
      disabled.close();
    }
  } finally {
    db.close();
  }
});

test('Index health keeps sources through an outage and recovers on the next successful scan', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'local-indexer-recover-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const notes = join(root, 'notes');
  const offline = join(root, 'offline');
  mkdirSync(notes);
  writeFileSync(join(notes, 'decision.md'), '# Decisions\nUse fallbackcache for offline operation.');
  const config = defaultConfig();
  config.apps.files.paths = [notes];
  const db = new IndexDatabase(':memory:');
  try {
    const originalEmbedder = createEmbedder('hash-128');
    const original = new IndexerService({ config, db, embedder: originalEmbedder });
    const empty = await original.search({ query: 'fallbackcache', mode: 'keyword' });
    assert.equal(empty.diagnostic.reason, 'empty_index');
    assert.equal((await original.sync()).indexed, 1);

    renameSync(notes, offline);
    const newEmbedder = createEmbedder('hash-256');
    const updated = new IndexerService({ config, db, embedder: newEmbedder });
    const result = await updated.sync();
    assert.equal(result.deleted, 0);
    assert.equal(result.byApp.files.retained, 1);
    assert.deepEqual(updated.health().coverage.find(({ app }) => app === 'files').issues, [
      { code: 'missing', path: notes }
    ]);
    assert.equal((await updated.search({ query: 'fallbackcache', mode: 'keyword' })).count, 1);
    const oldVectors = await updated.search({ query: 'fallbackcache', mode: 'semantic' });
    assert.equal(oldVectors.diagnostic.reason, 'no_compatible_embeddings');

    renameSync(offline, notes);
    assert.equal((await updated.sync()).indexed, 1);
    assert.equal((await updated.search({ query: 'fallbackcache', mode: 'semantic' })).count, 1);
    assert.deepEqual(updated.health().coverage.find(({ app }) => app === 'files').issues, []);
  } finally {
    db.close();
  }
});

test('Opening a legacy index preserves its text and existing vectors', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'local-indexer-migrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'index.sqlite');
  const config = defaultConfig();
  const note = join(root, 'legacy.md');
  writeFileSync(note, 'The legacy index contains migrationcache.');
  config.apps.files.paths = [note];
  const embedder = createEmbedder('hash-128');
  let db = new IndexDatabase(dbPath);
  try {
    const indexer = new IndexerService({ config, db, embedder });
    await indexer.sync();
    db.db.exec('ALTER TABLE sources DROP COLUMN embedding_model');
    db.setMeta('schema_version', '1');
  } finally {
    db.close();
  }

  db = new IndexDatabase(dbPath);
  try {
    const indexer = new IndexerService({ config, db, embedder });
    assert.equal(db.getMeta('schema_version'), '2');
    assert.equal((await indexer.search({ query: 'migrationcache', mode: 'semantic' })).count, 1);
    assert.equal((await indexer.sync()).skipped, 1);
  } finally {
    db.close();
  }
});
