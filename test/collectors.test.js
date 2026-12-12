import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { IndexerService } from '../src/collectors/index.js';
import { defaultConfig } from '../src/config.js';
import { IndexDatabase } from '../src/db.js';
import { createEmbedder } from '../src/embedder.js';

function setupFixtures(root) {
  const cfg = defaultConfig();
  cfg.dbPath = join(root, 'index.sqlite');
  cfg.embedder = 'hash-128';

  // 1. Audio Capture fixtures
  const acSession = join(root, 'audio-capture', '2026-12-01_10-00-00_ABC123');
  mkdirSync(acSession, { recursive: true });
  writeFileSync(
    join(acSession, 'system.txt'),
    '[00:00:05] Let us ship SQLite FTS5 hybrid search this week.\n[00:00:12] Agreed, local embeddings keep privacy intact.\n'
  );
  writeFileSync(
    join(acSession, 'brief.json'),
    JSON.stringify({
      version: 1,
      template: 'Engineering Standup',
      generatedAt: '2026-12-01T10:05:00Z',
      transcriptHash: 'abc',
      summary: 'Team decided to use local SQLite FTS5 plus ONNX embeddings.',
      decisions: [{ id: '1', text: 'Use BGE small embeddings', rationale: 'Fast on Apple Silicon', timestampSeconds: 12 }],
      actionItems: [{ id: '2', task: 'Implement MCP server', owner: 'Alex', timestampSeconds: 30 }],
      openQuestions: ['Should we add launchd support?'],
      scratchpadHighlights: []
    })
  );

  // 2. MarginVoice fixture
  const mvDbPath = join(root, 'marginvoice.sqlite');
  const mv = new DatabaseSync(mvDbPath);
  mv.exec(`
    CREATE TABLE thinking_sessions (
      id TEXT PRIMARY KEY, frameworkId TEXT, frameworkName TEXT, category TEXT,
      title TEXT, currentStepIndex INTEGER, intensityPre INTEGER, intensityPost INTEGER,
      isCompleted BOOLEAN, createdAt DATETIME, updatedAt DATETIME, completedAt DATETIME
    );
    CREATE TABLE voice_takes (
      id TEXT PRIMARY KEY, sessionId TEXT, stepId TEXT, stepIndex INTEGER,
      stepTitle TEXT, roleBadge TEXT, promptQuestion TEXT,
      rawTranscript TEXT, editedTranscript TEXT, audioPath TEXT,
      durationSeconds DOUBLE, whisperModel TEXT, createdAt DATETIME, updatedAt DATETIME
    );
    INSERT INTO thinking_sessions VALUES (
      'sess-1', 'cbt', 'CBT Thought Record', 'Worry Management',
      'Release readiness check', 4, 7, 3, 1,
      '2026-12-02 09:00:00', '2026-12-02 09:15:00', '2026-12-02 09:15:00'
    );
    INSERT INTO voice_takes VALUES (
      'take-1', 'sess-1', 'step-1', 0, 'Evidence Check', 'Audit',
      'What facts support or contradict this?',
      'raw text', 'All core unit tests are passing and latency is under 10ms.',
      NULL, 12.5, 'base.en', '2026-12-02 09:05:00', '2026-12-02 09:05:00'
    );
  `);
  mv.close();

  // 3. PageHum fixture (SwiftData + Backup JSON)
  const phDbPath = join(root, 'default.store');
  const ph = new DatabaseSync(phDbPath);
  ph.exec(`
    CREATE TABLE ZPLAYLISTITEM (
      Z_PK INTEGER PRIMARY KEY, ZISFAVORITE INTEGER, ZLASTSENTENCEINDEX INTEGER,
      ZPLAYBACKTEXTOFFSET INTEGER, ZDATEADDED TIMESTAMP, ZLASTPLAYED TIMESTAMP,
      ZPROGRESSPERCENT FLOAT, ZFULLTEXT VARCHAR, ZSOURCETYPE VARCHAR,
      ZSOURCEURL VARCHAR, ZSTATUS VARCHAR, ZTEXTPREVIEW VARCHAR, ZTITLE VARCHAR
    );
    INSERT INTO ZPLAYLISTITEM VALUES (
      1, 1, 0, 0, 818000000, 818001000, 0.5,
      'Reciprocal Rank Fusion combines lexical BM25 ranks with dense cosine similarity cleanly without score calibration.',
      'web', 'https://example.com/rrf', 'reading', 'RRF overview', 'Understanding Reciprocal Rank Fusion'
    );
  `);
  ph.close();

  // 4. TIL Wrangler D1 fixture
  const tilDir = join(root, 'til-d1');
  mkdirSync(tilDir, { recursive: true });
  const tilDb = new DatabaseSync(join(tilDir, 'abcd1234.sqlite'));
  tilDb.exec(`
    CREATE TABLE learnings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL,
      tags TEXT DEFAULT '[]', source TEXT DEFAULT '',
      created_at TEXT, updated_at TEXT, is_demo INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO learnings (content, tags, source, created_at, updated_at, is_demo)
    VALUES ('Node 24 includes built-in node:sqlite with FTS5 support.', '["nodejs","sqlite"]', 'docs', '2026-12-03 12:00:00', '2026-12-03 12:00:00', 0);
  `);
  tilDb.close();

  // 5. TypingPall fixture
  const tpDbPath = join(root, 'TypingPall.sqlite');
  const tp = new DatabaseSync(tpDbPath);
  tp.exec(`
    CREATE TABLE ZITEM (Z_PK INTEGER PRIMARY KEY, ZTIMESTAMP TIMESTAMP, ZTEXT VARCHAR, ZLANGUAGE VARCHAR);
    INSERT INTO ZITEM VALUES (1, 818000000, 'func binarySearch(_ nums: [Int], _ target: Int) -> Int { return 0 }', 'Swift');
  `);
  tp.close();

  // 6. Generic Markdown file fixture
  const notesDir = join(root, 'notes');
  mkdirSync(notesDir, { recursive: true });
  writeFileSync(join(notesDir, 'architecture.md'), '# Indexer\nLocal-first knowledge graph.\n');

  cfg.apps.audioCapture = { enabled: true, recordingsDir: join(root, 'audio-capture') };
  cfg.apps.marginVoice = { enabled: true, dbPath: mvDbPath };
  cfg.apps.pagehum = { enabled: true, storePaths: [phDbPath] };
  cfg.apps.til = { enabled: true, wranglerD1Dir: tilDir };
  cfg.apps.typingPall = { enabled: true, dbPath: tpDbPath };
  cfg.apps.files.paths = [notesDir];
  return cfg;
}

test('IndexerService collects all apps, skips unchanged hashes, and prunes deletions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'local-indexer-test-'));
  let db = null;
  try {
    const config = setupFixtures(root);
    db = new IndexDatabase(config.dbPath);
    const embedder = createEmbedder(config.embedder);
    const indexer = new IndexerService({ db, embedder, config });

    // First sync indexes all 7 sources
    const first = await indexer.sync();
    assert.equal(first.indexed, 7);
    assert.equal(first.skipped, 0);
    assert.equal(first.deleted, 0);

    // Second sync skips everything unchanged
    const second = await indexer.sync();
    assert.equal(second.indexed, 0);
    assert.equal(second.skipped, 7);
    assert.equal(second.deleted, 0);

    const [rebuilt, next, last] = await Promise.all([
      indexer.sync({ apps: ['files'], full: true }),
      indexer.sync({ apps: ['files'] }),
      indexer.sync({ apps: ['files'] })
    ]);
    assert.equal(rebuilt.indexed, 1);
    assert.equal(next.skipped, 1);
    assert.equal(last.skipped, 1);
    assert.equal(db.getStats().totalSources, 7);

    // Hybrid search locates content across each app
    const rrfHits = db.search({
      query: 'Reciprocal Rank Fusion',
      queryEmbedding: await embedder.embedQuery('Reciprocal Rank Fusion'),
      mode: 'hybrid',
      limit: 5
    });
    assert.equal(rrfHits[0].app, 'pagehum');

    const mvHits = db.search({
      query: 'unit tests latency',
      queryEmbedding: await embedder.embedQuery('unit tests latency'),
      apps: ['margin-voice'],
      mode: 'hybrid'
    });
    assert.ok(mvHits.length >= 1);
    assert.ok(mvHits[0].title.includes('CBT Thought Record'));
    assert.ok(mvHits[0].text.includes('latency is under 10ms'));

    // Prune deleted file
    rmSync(join(root, 'notes', 'architecture.md'));
    const third = await indexer.sync({ apps: ['files'] });
    assert.equal(third.deleted, 1);
  } finally {
    if (db) db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
