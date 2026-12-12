import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chunkCode,
  chunkMarkdown,
  chunkPlainText,
  chunkTimestampedTranscript,
  parseTimestampSeconds
} from '../src/chunker.js';

test('chunkTimestampedTranscript filters noise and keeps timestamps & speaker', () => {
  const input = [
    '[00:00:00] [BLANK_AUDIO]',
    '[00:00:04] you',
    '[00:00:10] Welcome back to the architecture sync.',
    '[00:00:15] Today we are reviewing local embeddings.',
    '[00:01:02] [Music]',
    '[00:01:10] Let us target sub-10ms cosine search.'
  ].join('\n');

  const chunks = chunkTimestampedTranscript(input, { speaker: 'System', maxChars: 110, overlapLines: 1 });
  assert.ok(chunks.length >= 2);
  assert.equal(chunks[0].timestampLabel, '00:00:10');
  assert.equal(chunks[0].timestampSeconds, 10);
  assert.ok(chunks[0].text.includes('System: Welcome back to the architecture sync.'));
  assert.ok(!chunks.some((c) => c.text.includes('BLANK_AUDIO')));
  assert.ok(!chunks.some((c) => c.text.includes('[Music]')));
});

test('parseTimestampSeconds handles MM:SS and HH:MM:SS', () => {
  assert.equal(parseTimestampSeconds('01:25'), 85);
  assert.equal(parseTimestampSeconds('01:02:03'), 3723);
  assert.equal(parseTimestampSeconds('bad'), null);
});

test('chunkMarkdown tracks nested headings', () => {
  const md = [
    '# System Design',
    'Intro paragraph.',
    '## Storage',
    'SQLite WAL mode allows concurrent readers.',
    '### FTS5',
    'Porter stemmer improves recall.'
  ].join('\n');

  const chunks = chunkMarkdown(md, { maxChars: 500 });
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].heading, 'System Design');
  assert.equal(chunks[1].heading, 'System Design > Storage');
  assert.equal(chunks[2].heading, 'System Design > Storage > FTS5');
});

test('chunkPlainText splits long text with overlap', () => {
  const sentences = Array.from({ length: 20 }, (_, i) => `Sentence number ${i} discusses local indexing pipelines.`);
  const chunks = chunkPlainText(sentences.join(' '), { heading: 'Article', maxChars: 220, overlap: 50 });
  assert.ok(chunks.length >= 4);
  for (const c of chunks) {
    assert.ok(c.text.length <= 220);
    assert.equal(c.heading, 'Article');
  }
});

test('chunkCode preserves language heading and splits long blocks', () => {
  const code = Array.from({ length: 30 }, (_, i) => `func step${i}() -> Int { return ${i} }`).join('\n');
  const chunks = chunkCode(code, { language: 'Swift', maxChars: 250, overlap: 60 });
  assert.ok(chunks.length >= 3);
  assert.equal(chunks[0].heading, 'Code (Swift)');
});
