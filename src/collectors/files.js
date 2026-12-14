import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { chunkMarkdown, chunkPlainText } from '../chunker.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.build', '.wrangler', 'dist', 'build', '.venv']);

function walkFiles(targetPath, extensions, out = []) {
  if (!existsSync(targetPath)) return out;
  const stat = statSync(targetPath);
  if (stat.isFile()) {
    if (extensions.has(extname(targetPath).toLowerCase())) {
      out.push(targetPath);
    }
    return out;
  }
  if (!stat.isDirectory()) return out;

  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) {
        walkFiles(join(targetPath, entry.name), extensions, out);
      }
    } else if (entry.isFile() && extensions.has(extname(entry.name).toLowerCase())) {
      out.push(join(targetPath, entry.name));
    }
  }
  return out;
}

export function collectFiles(appConfig, globalConfig, reportIssue = () => {}) {
  if (!appConfig?.enabled || !Array.isArray(appConfig.paths) || !appConfig.paths.length) {
    return [];
  }
  const exts = new Set((appConfig.extensions || ['.md', '.txt', '.json']).map((e) => e.toLowerCase()));
  const filePaths = [];
  for (const p of appConfig.paths) {
    walkFiles(p, exts, filePaths);
  }

  const sources = [];
  for (const filePath of filePaths) {
    try {
      const stat = statSync(filePath);
      if (stat.size > 5 * 1024 * 1024) continue; // skip huge files > 5MB
      const raw = readFileSync(filePath, 'utf-8').trim();
      if (!raw) continue;
      const ext = extname(filePath).toLowerCase();
      const title = basename(filePath);
      const chunks = ext === '.md'
        ? chunkMarkdown(raw, {
            defaultHeading: title,
            maxChars: globalConfig.chunkSize,
            overlap: globalConfig.chunkOverlap
          })
        : chunkPlainText(raw, {
            heading: title,
            maxChars: globalConfig.chunkSize,
            overlap: globalConfig.chunkOverlap
          });
      if (!chunks.length) continue;

      sources.push({
        sourceId: `files:${filePath}`,
        app: 'files',
        kind: ext === '.md' ? 'markdown' : ext.slice(1),
        path: filePath,
        title,
        url: null,
        tags: ['files', ext.slice(1)],
        metadata: { bytes: stat.size },
        createdAt: stat.birthtime.toISOString(),
        updatedAt: stat.mtime.toISOString(),
        chunks
      });
    } catch (err) {
      reportIssue('file_read_failed', filePath);
      console.error(`[local-indexer] file read error (${filePath}): ${err.message}`);
    }
  }
  return sources;
}
