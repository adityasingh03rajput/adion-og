// og/workspace.js — Directory/file loader for adion-og MCP server.
// Serves .og files directly and converts .md, .js/.ts, .py, .json, .yaml,
// .docx, .xlsx, .pdf, and .txt files on the fly with an mtime+size cache.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseOg } from './parser.js';
import { detectFormat, transpileFile } from './convert.js';

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.og-cache', '.next', '__pycache__']);
const SUPPORTED_RE = /\.(og|md|markdown|js|mjs|cjs|jsx|ts|mts|cts|tsx|py|json|ya?ml|docx|xlsx|pdf|txt)$/i;

export function expandSupportedPaths(paths) {
  const out = [];
  const walk = (p) => {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const name of readdirSync(p).sort()) {
        if (IGNORE_DIRS.has(name)) continue;
        walk(join(p, name));
      }
    } else if (SUPPORTED_RE.test(p)) {
      out.push(p);
    }
  };
  for (const p of paths) walk(p);
  return out;
}

export function createWorkspaceLoader(paths) {
  const cache = new Map();
  return () => {
    const files = expandSupportedPaths(paths);
    const docs = [];
    for (const f of files) {
      const st = statSync(f);
      const cached = cache.get(f);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        docs.push({ name: f, doc: cached.doc });
        continue;
      }
      let doc;
      if (/\.og$/i.test(f)) {
        doc = parseOg(readFileSync(f, 'utf8'));
      } else {
        const fmt = detectFormat(f);
        const isBinary = fmt === 'docx' || fmt === 'xlsx' || fmt === 'pdf';
        const input = isBinary ? readFileSync(f) : readFileSync(f, 'utf8');
        doc = transpileFile(input, { filename: f }).doc;
      }
      cache.set(f, { mtimeMs: st.mtimeMs, size: st.size, doc });
      docs.push({ name: f, doc });
    }
    return docs;
  };
}
