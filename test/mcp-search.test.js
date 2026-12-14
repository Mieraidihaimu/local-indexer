import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

test('MCP stdio server lists tools, searches knowledge, gets sources, and reads resources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'local-indexer-mcp-'));
  let client = null;
  try {
    const notesDir = join(root, 'notes');
    const dbPath = join(root, 'index.sqlite');
    const configPath = join(root, 'config.json');
    const transcriptPath = join(root, 'conversation.json');
    const fs = await import('node:fs');
    fs.mkdirSync(notesDir, { recursive: true });
    writeFileSync(
      join(notesDir, 'mcp-guide.md'),
      '# MCP Design\nModel Context Protocol exposes tools and resources over stdio.\n\n## Security\nLocal indexes keep personal transcripts private.\n'
    );
    writeFileSync(transcriptPath, JSON.stringify({
      id: 'mcp-test-thread',
      harness: 'example-agent',
      project: 'indexer',
      messages: [{ role: 'assistant', text: 'Use a transcript fixture to verify history.' }]
    }));

    writeFileSync(
      configPath,
      JSON.stringify({
        dbPath,
        embedder: 'hash-128',
        apps: {
          files: { paths: [notesDir] },
          conversations: { enabled: true, inputs: [{ format: 'portable', path: transcriptPath }] }
        }
      })
    );

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--no-warnings', join(PROJECT_ROOT, 'bin', 'local-indexer.js'), 'mcp', '--no-watch', '--config', configPath],
      stderr: 'pipe'
    });
    client = new Client({ name: 'test-client', version: '0.1.0' });
    await client.connect(transport);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'get_source',
      'index_doctor',
      'index_status',
      'list_recent',
      'reindex_now',
      'search_knowledge'
    ]);

    const before = await client.callTool({
      name: 'search_knowledge',
      arguments: { query: 'transcript fixture', apps: ['conversations'] }
    });
    assert.equal(JSON.parse(before.content[0].text).diagnostic.reason, 'empty_index');

    const reindexRes = await client.callTool({ name: 'reindex_now', arguments: {} });
    const reindexJson = JSON.parse(reindexRes.content[0].text);
    assert.equal(reindexJson.indexed, 2);

    const doctor = await client.callTool({ name: 'index_doctor', arguments: {} });
    const health = JSON.parse(doctor.content[0].text);
    assert.equal(health.coverage.find(({ app }) => app === 'conversations').sourceCount, 1);

    const conversation = await client.callTool({
      name: 'search_knowledge',
      arguments: { query: 'transcript fixture', apps: ['conversations'], mode: 'keyword' }
    });
    assert.equal(JSON.parse(conversation.content[0].text).results[0].metadata.threadId, 'mcp-test-thread');

    const searchRes = await client.callTool({
      name: 'search_knowledge',
      arguments: { query: 'personal transcripts private', apps: ['files'], mode: 'hybrid', limit: 3 }
    });
    const searchJson = JSON.parse(searchRes.content[0].text);
    assert.ok(searchJson.count >= 1);
    assert.ok(searchJson.results[0].text.includes('personal transcripts private'));
    const sourceId = searchJson.results[0].sourceId;

    const getRes = await client.callTool({
      name: 'get_source',
      arguments: { sourceId }
    });
    const sourceJson = JSON.parse(getRes.content[0].text);
    assert.equal(sourceJson.title, 'mcp-guide.md');
    assert.equal(sourceJson.chunks.length, 2);

    const statsRes = await client.readResource({ uri: 'local-indexer://stats' });
    const statsJson = JSON.parse(statsRes.contents[0].text);
    assert.equal(statsJson.totalSources, 2);
  } finally {
    if (client) await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});
