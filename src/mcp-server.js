import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { COLLECTORS } from './collectors/index.js';
import { AppWatcher } from './watcher.js';

const APP_NAMES = COLLECTORS.map((c) => c.app);

export function createMcpServer({ db, embedder, indexer, config }) {
  const server = new McpServer({
    name: 'local-indexer',
    version: '0.1.0'
  });

  server.registerTool(
    'search_knowledge',
    {
      title: 'Search Local App Knowledge',
      description:
        'Hybrid semantic + keyword (BM25 + local vector) search across local outputs from Audio Capture, MarginVoice, PageHum, TIL, TypingPall, and watched files.',
      inputSchema: {
        query: z.string().min(1).describe('Natural language query or keywords to search for'),
        apps: z
          .array(z.enum(['audio-capture', 'margin-voice', 'pagehum', 'til', 'typing-pall', 'files']))
          .optional()
          .describe('Optional filter by app name(s)'),
        tags: z.array(z.string()).optional().describe('Optional tag filters (case-insensitive)'),
        after: z.string().optional().describe('Only items updated/created on or after ISO timestamp'),
        before: z.string().optional().describe('Only items updated/created on or before ISO timestamp'),
        mode: z
          .enum(['hybrid', 'semantic', 'keyword'])
          .default('hybrid')
          .describe('Search strategy: hybrid (default), semantic, or keyword'),
        limit: z.number().int().min(1).max(30).default(8).describe('Maximum chunks to return')
      }
    },
    async ({ query, apps, tags, after, before, mode, limit }) => {
      const queryEmbedding = mode === 'keyword' ? null : await embedder.embedQuery(query);
      const results = db.search({
        query,
        queryEmbedding,
        apps,
        tags,
        after,
        before,
        mode,
        limit
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                query,
                mode,
                count: results.length,
                results
              },
              null,
              2
            )
          }
        ]
      };
    }
  );

  server.registerTool(
    'get_source',
    {
      title: 'Get Full Indexed Source',
      description:
        'Fetch the full reconstructed document, transcript, thinking session, TIL, or code pattern by sourceId (or partial ID match).',
      inputSchema: {
        sourceId: z.string().min(1).describe('Exact sourceId or substring returned by search_knowledge or list_recent'),
        startChunk: z.number().int().min(0).optional().describe('Optional starting chunk index'),
        endChunk: z.number().int().min(0).optional().describe('Optional ending chunk index (inclusive)')
      }
    },
    async ({ sourceId, startChunk, endChunk }) => {
      const source = db.getSource(sourceId);
      if (!source) {
        return {
          isError: true,
          content: [{ type: 'text', text: `No indexed source matching "${sourceId}".` }]
        };
      }

      const chunks = source.chunks.filter((c) => {
        if (startChunk !== undefined && c.chunk_index < startChunk) return false;
        if (endChunk !== undefined && c.chunk_index > endChunk) return false;
        return true;
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ...source, chunks }, null, 2)
          }
        ]
      };
    }
  );

  server.registerTool(
    'list_recent',
    {
      title: 'List Recent App Outputs',
      description: 'List recently created or updated items indexed from local apps.',
      inputSchema: {
        app: z
          .enum(['audio-capture', 'margin-voice', 'pagehum', 'til', 'typing-pall', 'files'])
          .optional()
          .describe('Optional filter to a single app'),
        limit: z.number().int().min(1).max(50).default(15).describe('Maximum items to return')
      }
    },
    async ({ app, limit }) => {
      const items = db.listRecent({ app, limit });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ count: items.length, items }, null, 2)
          }
        ]
      };
    }
  );

  server.registerTool(
    'index_status',
    {
      title: 'Local Indexer Status',
      description: 'Show index statistics, counts per app, embedder configuration, and watched paths.',
      inputSchema: {}
    },
    async () => {
      const stats = db.getStats();
      const watched = Object.fromEntries(
        COLLECTORS.map((c) => [c.app, c.watchTargets(config)])
      );
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ...stats, supportedApps: APP_NAMES, watched }, null, 2)
          }
        ]
      };
    }
  );

  server.registerTool(
    'reindex_now',
    {
      title: 'Reindex Local Apps',
      description: 'Run an incremental (or full) scan across configured local app outputs right now.',
      inputSchema: {
        apps: z
          .array(z.enum(['audio-capture', 'margin-voice', 'pagehum', 'til', 'typing-pall', 'files']))
          .optional()
          .describe('Optional subset of apps to reindex'),
        full: z.boolean().default(false).describe('If true, re-embeds every source in the selected apps (all apps by default)')
      }
    },
    async ({ apps, full }) => {
      const summary = await indexer.sync({ apps, full });
      return {
        content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }]
      };
    }
  );

  server.registerResource(
    'stats',
    'local-indexer://stats',
    {
      title: 'Local Indexer Statistics',
      description: 'Current counts of indexed sources and chunks per local app',
      mimeType: 'application/json'
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          text: JSON.stringify(db.getStats(), null, 2)
        }
      ]
    })
  );

  server.registerResource(
    'source',
    new ResourceTemplate('local-indexer://source/{sourceId}', { list: undefined }),
    {
      title: 'Indexed Source Document',
      description: 'Reconstructed text chunks and metadata for an indexed app output',
      mimeType: 'application/json'
    },
    async (uri, { sourceId }) => {
      const decoded = decodeURIComponent(String(sourceId));
      const src = db.getSource(decoded);
      return {
        contents: [
          {
            uri: uri.href,
            text: JSON.stringify(src || { error: `Source not found: ${decoded}` }, null, 2)
          }
        ]
      };
    }
  );

  return server;
}

export async function startMcpStdioServer({ db, embedder, indexer, config, watch = true }) {
  const server = createMcpServer({ db, embedder, indexer, config });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  let watcher = null;
  if (watch) {
    watcher = new AppWatcher({
      config,
      indexer,
      onSync: (res, apps) => {
        if (res.indexed > 0 || res.deleted > 0) {
          console.error(
            `[local-indexer] synced (${apps.join(', ')}): +${res.indexed} -${res.deleted} in ${res.durationMs}ms`
          );
        }
      }
    }).start();

    // Run a background incremental catch-up after MCP handshake completes.
    setTimeout(() => {
      indexer.sync().catch((err) => {
        console.error(`[local-indexer] background catch-up sync error: ${err.message}`);
      });
    }, 50);
  }

  const shutdown = async () => {
    if (watcher) await watcher.stop();
    await server.close();
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { server, watcher };
}
