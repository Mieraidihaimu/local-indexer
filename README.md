# local-indexer

Search local files, app outputs, and opted-in agent conversations. local-indexer combines keyword and semantic search, runs embeddings locally, and serves results through a command-line interface and a stdio MCP server.

## Quick start

Install Node.js 24 or newer, then clone the repository and install its dependencies.

```sh
git clone https://github.com/Mieraidihaimu/local-indexer.git
cd local-indexer
npm ci
node bin/local-indexer.js init-config
```

Create a sample note or choose a folder you already use.

```sh
mkdir -p "$HOME/local-indexer-notes"
printf '# Gardening\n\nBasil grows well on a sunny windowsill.\n' > "$HOME/local-indexer-notes/gardening.md"
```

In `~/.config/local-indexer/config.json`, set `apps.files.paths` to `["~/local-indexer-notes"]` or to your own list of files and folders. Then index and search.

```sh
npm run index
node bin/local-indexer.js search "basil" --mode keyword
```

The first index run downloads the default embedding model, `Xenova/bge-small-en-v1.5`. Embedding and search run locally after the download. For a quick start without downloading a model, set the top-level `embedder` to `"hash"` before indexing and use the keyword search above. For an already cached model, set `LOCAL_INDEXER_OFFLINE=1` to disable model downloads.

Run `npm run watch` to update the index when files change. Run `npm run status` for index counts. If native file notifications are unavailable, run `CHOKIDAR_USEPOLLING=1 npm run watch` on a POSIX shell.

## MCP setup

The same local stdio server connects to Codex, Claude Code, Antigravity, and other MCP clients. Generate a snippet from this checkout. It includes absolute paths to Node and the server.

```sh
node --no-warnings bin/local-indexer.js print-mcp-config --format json
node --no-warnings bin/local-indexer.js print-mcp-config --format toml
```

- **Claude Code** — add the JSON entry to your project's `.mcp.json`, or pass the generated command and arguments after `claude mcp add --transport stdio local-indexer --`. Run `claude mcp get local-indexer` to check the connection. [Claude Code MCP setup](https://code.claude.com/docs/en/mcp)
- **Antigravity** — merge the JSON entry into `~/.gemini/config/mcp_config.json` or the workspace's `.agents/mcp_config.json`. The IDE's MCP Servers menu provides access to the raw configuration. [Antigravity MCP setup](https://antigravity.google/docs/cli/mcp/)
- **Codex** — add the TOML block to `~/.codex/config.toml`.
- **Other MCP clients** — use the generated command and arguments in your client's stdio server configuration.

Pass `--config /absolute/path/to/config.json` to `print-mcp-config` to bind a server to a specific config. Give each independent collection a separate `dbPath`. Restart the MCP server after editing its index configuration.

The server watches configured sources, catches up on startup, and checks for missed changes every five minutes by default. Set `reconcileMs` to change that interval or to `0` to disable periodic checks. Add `--no-watch` to the generated server arguments to use manual indexing.

| Tool | Purpose |
| --- | --- |
| `search_knowledge` | Hybrid, semantic, or keyword search with app, tag, and date filters |
| `get_source` | Get the indexed text of a source by ID |
| `list_recent` | List recently updated sources |
| `index_status` | Show index counts, the embedder, and configured watch paths |
| `index_doctor` | Report index coverage, scan issues, and suggested inputs |
| `reindex_now` | Index all or selected sources. Use `full: true` to re-embed existing sources |

The server also exposes `local-indexer://stats` and `local-indexer://source/{sourceId}` as MCP resources.

For targeted lookups, start with a small result limit to [save context tokens](#token-savings-and-retrieval-benchmark).

### Search conversation history

Run `npm run doctor` or call `index_doctor` to find existing transcript paths. Enable the collector in your config and select the files or directories you want to index.

```json
{
  "apps": {
    "conversations": {
      "enabled": true,
      "inputs": [
        { "format": "codex", "path": "~/.codex/sessions" },
        { "format": "claude-code", "path": "~/.claude/projects" },
        { "format": "antigravity", "path": "~/agent-exports/antigravity" },
        { "format": "portable", "path": "~/agent-exports/portable" }
      ]
    }
  }
}
```

Keep the entries for the inputs you use. Codex and Claude Code read native JSONL transcripts. You can include Codex's `archived_sessions` as a second input. Claude Code exposes the exact transcript path in its hooks. [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)

For Antigravity CLI, save output from `agy -p "your prompt" --output-format json` or `--output-format stream-json` to a `.json` or `.jsonl` file per conversation. The adapter indexes final responses from those exports. To include prompts or import Antigravity IDE conversations, save the messages as portable JSON. [Antigravity headless mode](https://antigravity.google/docs/cli/headless/)

Any other harness can emit one portable `.json` file per conversation. Set a stable `id` within each harness. The project, title, and message timestamps are optional.

```json
{
  "id": "deployment-42",
  "harness": "example-agent",
  "project": "payments",
  "title": "Deployment decision",
  "messages": [
    { "role": "user", "text": "How should we deploy the worker?" },
    { "role": "assistant", "text": "Deploy the worker after the database migration.", "timestamp": "2026-12-14T10:00:00Z" }
  ]
}
```

Run `node bin/local-indexer.js index --app conversations` or call `reindex_now`. Search with `apps: ["conversations"]` and optionally a harness or project in `tags`. Results include the excerpt, transcript path, original thread ID, project when available, and timestamps. The adapters select visible messages or final response text and redact some common credential patterns. Review the transcript paths before enabling them because connected clients can retrieve indexed conversation text.

### Diagnose empty or stale results

Empty searches distinguish an empty index, an app filter with zero indexed sources, unavailable vectors for the configured model, and a query with zero matches. `index_doctor` reports coverage, scan errors, and missing or unreadable inputs. If a configured input is unavailable or a scan reports an error, the collector preserves previously indexed sources and retries through the watcher or the next `reindex_now`. Retained content reflects the last successful read.

## Configuration

The file collector indexes `.md`, `.txt`, and `.json` by default. Set `apps.files.extensions` to choose other text file extensions. The index lives at `~/.local/share/local-indexer/index.sqlite` by default. Set `dbPath` to use a different location or `LOCAL_INDEXER_CONFIG` to load an alternate config file. Paths can use `~/` for your home directory. Use absolute paths or `~/` when the CLI and MCP client may start from different working directories.

The index stores searchable text and metadata, including source paths. Connected MCP clients can retrieve that data. Choose which files to index based on what you want those clients to access.

### Optional app integrations

Each app integration is off by default and expects that app's file layout or database schema. To enable one, set its `enabled` field to `true` and supply the applicable paths below. The locations are examples. Use the paths from your installation.

| App | Config under `apps` | Example path and content |
| --- | --- | --- |
| Audio Capture | `audioCapture.recordingsDir` | `~/Library/Application Support/Audio Capture/Recordings` for transcripts, briefs, notes, and bookmarks |
| MarginVoice | `marginVoice.dbPath` | `~/Library/Application Support/MarginVoice/marginvoice.sqlite` for thinking sessions, voice takes, and notes |
| PageHum | `pagehum.storePaths` and optional `pagehum.backupDirs` | An array of paths to the app's `default.store` files and an optional array of JSON backup directories for saved items and progress |
| TIL | `til.wranglerD1Dir` | The `.wrangler/state/v3/d1/miniflare-D1DatabaseObject` directory inside your TIL checkout for learnings and tags |
| TypingPall | `typingPall.dbPath` | `~/Library/Application Support/TypingPall/TypingPall.sqlite` for saved code patterns |

TIL can also fetch learnings through its remote API when you set `til.syncRemote` to `true` and provide `til.cliConfigPath`, for example `~/.config/til/config.json`.

Existing config files keep any explicit settings. If you previously relied on built-in app paths, set the paths and enable those collectors before the next index run. Indexing prunes deleted sources after a successful scan and prunes disabled collectors when a config file is present. To remove a conversation collection, disable it and run `reindex_now`.

## How it works

local-indexer chunks documents, hashes their content to skip unchanged sources, and stores text and embeddings in SQLite. Hybrid search uses reciprocal rank fusion to combine FTS5 BM25 ranks with cosine-similarity ranks. Chokidar watches configured paths and SQLite WAL sidecars. Changing the embedding model refreshes vectors as sources become available. Keyword search can still retrieve retained text while vectors are being refreshed.

Run the test suite with `npm test`.

## Token savings and retrieval benchmark

Check coverage with `index_status`. For file lookups, call `search_knowledge` with `apps: ["files"]`, a specific query, and `limit: 2` to bring matching chunks into context. If a result needs surrounding text, pass its `sourceId` and a narrow inclusive `startChunk` and `endChunk` range to `get_source`. Read the current file when the index is stale, evidence is missing, or an edit needs exact lines.

Across 16 lookups in this repository, hybrid search with `limit: 2` used **about 19% fewer retrieval tokens** than full-file reads, including a full-file fallback on each miss. The run used the default BGE embedder and 900-character chunks with 140 characters of overlap.

| Retrieval strategy | Full-file reads | Retrieval tokens | Change vs. full files |
| --- | ---: | ---: | ---: |
| Open the correct full file for every lookup | 16 | ~28,600 | — |
| Hybrid, `limit: 2` | 6 | ~23,300 | 19% fewer |
| Focused queries, `limit: 2` | 5 | ~25,000 | 13% fewer |
| Hybrid, default `limit: 8` | 4 | ~59,900 | 110% more |

### Reproduce the benchmark

Run `npm run eval -- --tokens --verbose` with the default BGE model already cached. Omit `--verbose` to hide missed queries and omit `--tokens` to measure UTF-8 bytes. For an offline smoke test without a cached model, add `--hash` to use the test embedder.

The [benchmark](scripts/evaluate.js) starts a separate stdio MCP server with watching and downloads disabled. It indexes this checkout's `src`, `bin`, `test`, `README.md` and `package.json` in a temporary database for each chunk size and overlap. It leaves the live index and settings alone.

Each row tests eight identifiers and eight questions. The number after the mode is the result limit. The focused rows use keyword search for identifiers and hand-written short hybrid queries for questions. A hit requires the expected text in chunks from the expected file. Use the miss list to check which questions a change helped or hurt.

| Column | Meaning |
| --- | --- |
| Symbols and Qs | Lookups with the required evidence in the search response |
| Reads | Full-file fallbacks, one per missed lookup |
| Total T or Total B | Tokens or bytes of raw MCP response text plus the fallback files |
| Trimmed | Estimated size if the client forwards only `sourceId`, `chunkIndex` and `text`, plus the same fallback files |
| Saved | Reduction for the preceding column compared with opening the correct full file once per lookup |
| p50 ms | Median search round trip on the running server, excluding indexing and fallback reads |

Token mode counts each response and full file locally with the `o200k_base` tokenizer. The totals exclude prompts, tool definitions, call arguments, and client message framing. The benchmark uses the answer key to decide when to fall back and counts every file read even when lookups revisit the same file. Savings vary with the tokenizer, files, and search workload.

## License

[MIT](LICENSE)
