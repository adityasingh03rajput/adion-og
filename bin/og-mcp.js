#!/usr/bin/env node
// og-mcp — MCP stdio server exposing the .og resolver as tools:
//   og_search_index · og_resolve_context · og_rank · og_read ·
//   og_list_files · og_validate
// Usage: adion-og-mcp <file | dir> [...more paths]
// Serves .og files directly and converts .md, .js/.ts, .py, .json, .yaml,
// .docx, .xlsx, .pdf, and .txt files on the fly.

import { expandSupportedPaths, createWorkspaceLoader } from '../og/workspace.js';
import { runMcp } from '../og/mcp.js';

const initialPaths = process.argv.slice(2);
if (!initialPaths.length) {
  process.stderr.write('usage: adion-og-mcp <file | dir> [...more paths]\n');
  process.exit(2);
}
const files = expandSupportedPaths(initialPaths);
if (!files.length) {
  process.stderr.write('adion-og-mcp: no supported files found in the given paths\n');
  process.exit(2);
}

const loadDocs = createWorkspaceLoader(initialPaths);

async function* stdinLines() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      yield buf.slice(0, idx);
      buf = buf.slice(idx + 1);
    }
  }
  if (buf.trim()) yield buf;
}

await runMcp({
  getDocs: loadDocs,
  lines: stdinLines(),
  write: (s) => process.stdout.write(s),
});
