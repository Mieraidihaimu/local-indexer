# local-indexer

A file and SQLite indexer for personal macOS apps. It chunks documents and transcripts, generates embeddings on your machine, and makes the index searchable through a stdio MCP server.

## Watched App Sources

| App | Default Source | What gets indexed |
| --- | --- | --- |
| **Audio Capture** | `~/Library/Application Support/Audio Capture/Recordings/` | `system.txt`, `microphone.txt` (timestamped chunks, `[BLANK_AUDIO]` filtered), `brief.json`, `scratchpad.json`, `notes.txt`, `bookmarks.json` |
| **MarginVoice** | `~/Library/Application Support/MarginVoice/marginvoice.sqlite` | `thinking_sessions` + `voice_takes` (Decompress / Articulate steps), `documents` + `anchors` + `notes` |
| **PageHum** | `~/Library/Application Support/default.store` (+ optional backup JSON dirs) | `ZPLAYLISTITEM` saved articles, PDFs, pasted text, favorites, and progress |
| **TIL** | `~/Documents/Projects/til/.wrangler/state/v3/d1/miniflare-D1DatabaseObject/*.sqlite` | `learnings` entries and tags (plus optional remote API sync) |
| **TypingPall** | `~/Library/Application Support/TypingPall/TypingPall.sqlite` | `ZITEM` saved/imported code patterns |
| **Files** | Configurable `apps.files.paths` | `.md`, `.txt`, `.json` files (heading-aware chunking) |

## Architecture

- **Storage:** Built-in `node:sqlite` (`~/.local/share/local-indexer/index.sqlite`) with WAL mode, FTS5 (`porter unicode61`), and `Float32Array` embedding blobs.
- **Embeddings:** `Xenova/bge-small-en-v1.5` (384-dimensional quantized ONNX via `@huggingface/transformers`). The model downloads on first use and runs locally. Set `LOCAL_INDEXER_OFFLINE=1` to restrict loading to a cached model.
- **Incremental:** Content SHA-256 hashing per source skips unchanged items and prunes deleted items.
- **Hybrid Search:** Reciprocal Rank Fusion (RRF) combining SQLite FTS5 BM25 + cosine similarity.
- **Watcher:** `chokidar` FSEvents watcher handles directories and SQLite `-wal` sidecars with debounced per-app incremental re-indexing.

## Usage

Install dependencies from this directory with Node.js 24 or newer.

```bash
npm ci
```

```bash
# Run an incremental index pass
npm run index

# Watch live changes across all apps
npm run watch

# Search from CLI
node bin/local-indexer.js search "hybrid search" --limit 5

# Inspect index status
npm run status

# Run tests
npm test
```

## MCP Integration

Start the stdio MCP server (includes live background watcher by default):

```bash
node --no-warnings bin/local-indexer.js mcp
```

Print copy-pasteable MCP config snippets for Antigravity / Claude / Cursor / Codex:

```bash
node bin/local-indexer.js print-mcp-config
```

### Exposed MCP Tools
- `search_knowledge` — hybrid/semantic/keyword search with `apps`, `tags`, `after`, `before`, and `limit` filters.
- `get_source` — retrieve the full reconstructed document/transcript/session by `sourceId`.
- `list_recent` — list recently updated items across all apps or a single app.
- `index_status` — inspect source/chunk counts, embedder details, and watched paths.
- `reindex_now` — scan all apps or the selected apps. Use `full: true` to re-embed their existing sources. Changing the embedding model rebuilds all apps.

### Exposed MCP Resources
- `local-indexer://stats`
- `local-indexer://source/{sourceId}`

## Configuration

Generate a user config file at `~/.config/local-indexer/config.json`:

```bash
node bin/local-indexer.js init-config
```

Set a collector's `enabled` field to `false` to exclude it. Set `apps.files.paths` to the files or directories you want to index, and adjust `apps.til.wranglerD1Dir` if your TIL checkout lives elsewhere. TIL's remote API sync is opt-in through `apps.til.syncRemote`.

The SQLite index contains searchable text and metadata, including source paths. A connected MCP client can retrieve this data through the search and source tools.
