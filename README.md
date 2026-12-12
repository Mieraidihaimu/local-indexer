# local-indexer

Search the Markdown, text, and JSON files you choose to index. local-indexer combines keyword and semantic search, runs embeddings locally, and serves results through a command-line interface and a stdio MCP server.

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

Run this from the checkout and copy the generated JSON or TOML snippet into your MCP client's configuration. The snippet includes absolute paths to Node and the server.

```sh
node bin/local-indexer.js print-mcp-config
```

The server watches configured sources and runs an incremental catch-up on startup. Add `--no-watch` to the generated server arguments to use manual indexing.

| Tool | Purpose |
| --- | --- |
| `search_knowledge` | Hybrid, semantic, or keyword search with app, tag, and date filters |
| `get_source` | Get the indexed text of a source by ID |
| `list_recent` | List recently updated sources |
| `index_status` | Show index counts, the embedder, and configured watch paths |
| `reindex_now` | Index all or selected sources. Use `full: true` to re-embed existing sources |

The server also exposes `local-indexer://stats` and `local-indexer://source/{sourceId}` as MCP resources.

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

Existing config files keep any explicit settings. If you previously relied on the built-in app paths, set the paths and enable those collectors before the next index run. Indexing prunes sources from disabled collectors and sources removed from configured paths.

## How it works

local-indexer chunks documents, hashes their content to skip unchanged sources, and stores text and embeddings in SQLite. Hybrid search uses reciprocal rank fusion to combine FTS5 BM25 ranks with cosine-similarity ranks. Chokidar watches configured paths and SQLite WAL sidecars. Changing the embedding model rebuilds the index.

Run the test suite with `npm test`.

## License

[MIT](LICENSE)
