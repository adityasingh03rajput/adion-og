#!/usr/bin/env node
// hooks/read-interceptor.js — rewrite whole-file Reads of .og files into
// resolver calls. This is the third integration point (after MCP tools and
// the `og` CLI): a PreToolUse-style hook that sits in the harness's tool
// dispatch and swaps the Read result for search_index/resolve_context output.
//
// Generic stdin/stdout contract (adapt the shell wrapper to your harness):
//   stdin : JSON payload, any of
//     { "path": "...", "query": "...", "ids": [...], "k": 3,
//       "budget": 2000, "passages": 2, "role": "...", "facets": {"env":"prod"} }
//     { "tool_name": "Read", "tool_input": { "file_path": "...", ... } }
//   stdout: JSON result from transformPayload():
//     { "action": "rewrite"|"passthrough", ... }
//
// Without a query or ids the interceptor returns the index only — that is
// the point: the model sees node ids cheaply instead of the whole file.
// With a query it BM25-ranks and resolves the top-k closure; with explicit
// ids it resolves exactly those.
//
// toClaudeCodeHook() below shows one adaptation shape (PreToolUse
// additionalContext). Check your harness version's hook schema and adapt.

import { parseOg } from '../og/parser.js';
import { searchIndex, resolveContext, rank } from '../og/resolver.js';
import { nodeVisible } from '../og/resolver.js';

function pickPath(p) {
  return p?.file_path || p?.path || p?.tool_input?.file_path || p?.toolInput?.file_path
    || p?.input?.file_path || p?.arguments?.file_path || p?.arguments?.path || null;
}
function pickQuery(p) {
  return p?.query || p?.tool_input?.query || p?.toolInput?.query || p?.input?.query || null;
}
function pickIds(p) {
  const ids = p?.ids || p?.tool_input?.ids || p?.toolInput?.ids;
  return Array.isArray(ids) && ids.length ? ids : null;
}

/**
 * loadText(path) -> string | null (sync). Returns a decision object:
 * { action:'passthrough', reason } |
 * { action:'rewrite', tool, path, content, resolved?, missing?, tokens? }
 */
export function transformPayload(payload, loadText) {
  const path = pickPath(payload);
  if (!path || !/\.og$/i.test(String(path))) {
    return { action: 'passthrough', reason: 'not an .og file' };
  }
  let text = null;
  try { text = loadText(path); } catch { text = null; }
  if (text == null) return { action: 'passthrough', reason: `cannot read ${path}` };

  const doc = parseOg(text);
  const reader = {
    role: payload?.role ?? payload?.tool_input?.role ?? null,
    facets: payload?.facets || payload?.tool_input?.facets || {},
  };
  const base = { action: 'rewrite', path: String(path) };

  const ids = pickIds(payload);
  if (ids) {
    const res = resolveContext(doc, ids, reader, {
      depth: payload?.depth ?? 3,
      budget: payload?.budget ?? null,
      passages: payload?.passages ?? 0,
      query: pickQuery(payload) || '',
    });
    return { ...base, tool: 'og_resolve_context', content: res.text, resolved: res.resolved, missing: res.missing, tokens: res.tokens };
  }

  const query = pickQuery(payload);
  if (query) {
    const k = payload?.k ?? payload?.tool_input?.k ?? 3;
    const top = rank(doc, query, reader, { k });
    const res = resolveContext(doc, top.map((t) => t.id), reader, {
      depth: payload?.depth ?? 3,
      budget: payload?.budget ?? null,
      passages: payload?.passages ?? 0,
      query,
    });
    return { ...base, tool: 'og_rank+og_resolve_context', content: res.text, resolved: res.resolved, missing: res.missing, tokens: res.tokens, ranked: top };
  }

  const index = searchIndex(doc, reader, { form: 'plain' });
  const visibleIds = doc.nodes.filter((n) => nodeVisible(n, reader)).map((n) => n.id);
  return {
    ...base,
    tool: 'og_search_index',
    content: `${index}\n\n(Index only — no query/ids were supplied with this Read. Choose node ids from the index above and resolve them to fetch just those nodes plus their prerequisites.)`,
    resolved: [],
    visibleIds,
  };
}

/**
 * Adaptation for Claude Code PreToolUse hooks:
 * Denies the raw whole-file Read on .og files so the full file is not loaded,
 * and returns the compact index / resolved nodes in permissionDecisionReason.
 */
export function toClaudeCodeHook(result) {
  if (!result || result.action !== 'rewrite') return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `Blocked full Read of ${result.path} by adion-og. Use og_resolve_context (or the index/context below):\n\n${result.content}`,
    },
  };
}

// --- direct execution: read JSON payload on stdin, write JSON decision ---
const isDirect = typeof process !== 'undefined' && Array.isArray(process.argv)
  && String(process.argv[1] || '').replace(/\\/g, '/').endsWith('read-interceptor.js');

if (isDirect) {
  const { readFileSync } = await import('node:fs');
  let buf = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) buf += chunk;
  let payload = {};
  try { payload = JSON.parse(buf || '{}'); } catch { payload = {}; }
  const result = transformPayload(payload, (p) => {
    try { return readFileSync(p, 'utf8'); } catch { return null; }
  });
  const claudeMode = process.argv.includes('--claude') || payload?.hook_event_name === 'PreToolUse';
  const out = claudeMode ? toClaudeCodeHook(result) : result;
  process.stdout.write(JSON.stringify(out) + '\n');
}
