// og/resolver.js — the two-call query protocol (paper §3), delivery
// levels, budgets, passage delivery, sessions, and workspaces.
//
// This is the component that must sit between the model and the file:
// searchIndex() returns index rows, resolveContext() returns exactly the
// requested nodes plus their `requires` closure (prerequisites first).
// A plain whole-file Read bypasses all of it.

import { nodeArcs, splitTarget } from './parser.js';
import {
  scopeList, parseWhen, nodeType, nodeKeywords, nodeMatchText,
  estimateTokens, blocksNamed,
} from './model.js';
import { rankEntries, tokenize } from './bm25.js';

/** Is a single node visible to this reader? (paper §2.6 / §7.1) */
export function nodeVisible(node, reader = {}) {
  if (node.attrs?.status === 'draft') return false;
  const scopes = scopeList(node);
  const role = reader.role ?? null;
  if (!(scopes.includes('all') || (role && scopes.includes(role)))) return false;
  const when = parseWhen(node);
  if (when) {
    const facets = reader.facets || {};
    for (const [f, vals] of Object.entries(when)) {
      if (!(f in facets) || !vals.includes(String(facets[f]))) return false;
    }
  }
  return true;
}

function normalizeDocs(input) {
  if (Array.isArray(input)) return input.map((d) => ({ name: d.name || '', doc: d.doc || d }));
  if (input && Array.isArray(input.nodes)) return [{ name: '', doc: input }];
  throw new Error('expected a parsed document or an array of {name, doc}');
}

function prepareWorkspace(input, reader, { workspace = false } = {}) {
  const docs = normalizeDocs(input);
  const wsMode = workspace || docs.length > 1;
  const entries = [];
  docs.forEach(({ name, doc }) => {
    doc.nodes.forEach((node, nodeIndex) => {
      entries.push({
        key: `${name}\u0000${nodeIndex}`,
        docName: name,
        doc,
        node,
        id: node.id,
        displayId: wsMode ? `${name}#${node.id}` : node.id,
        visible: nodeVisible(node, reader),
      });
    });
  });
  return { docs, wsMode, entries, view: entries.filter((e) => e.visible) };
}

function docNameMatches(docName, fileRef) {
  if (!fileRef) return true;
  const norm = (s) => String(s).replace(/\\/g, '/');
  const a = norm(docName), b = norm(fileRef);
  return a === b || a.endsWith('/' + b) || b.endsWith('/' + a);
}

function findEntry(prep, { id, file }, preferredDocName) {
  let cands = prep.view.filter((e) => e.id === id);
  if (file) cands = cands.filter((e) => docNameMatches(e.docName, file));
  if (!cands.length) return null;
  if (preferredDocName !== undefined) {
    const same = cands.find((e) => e.docName === preferredDocName);
    if (same) return same;
  }
  return cands[0];
}

function conditionHolds(condition, query) {
  if (!condition) return true;
  const m = String(condition).match(/query\s+contains\s+(.+)/is);
  const needle = (m ? m[1] : String(condition)).trim().toLowerCase();
  return String(query || '').toLowerCase().includes(needle);
}

/** Build requires-adjacency over view entries. */
function buildRequires(prep, query) {
  const adj = new Map();
  for (const e of prep.view) {
    for (const arc of nodeArcs(e.node)) {
      if (arc.label !== 'requires') continue;
      if (!conditionHolds(arc.condition, query)) continue;
      const fromEntry = findEntry(prep,
        { id: arc.from, file: arc.fromFile || null }, e.docName);
      const toEntry = findEntry(prep,
        { id: arc.to, file: arc.toFile || null }, e.docName);
      if (!fromEntry || !toEntry) continue;
      if (!adj.has(fromEntry.key)) adj.set(fromEntry.key, []);
      adj.get(fromEntry.key).push(toEntry.key);
    }
  }
  return adj;
}

function formatAttrs(attrs, skip = []) {
  const parts = [];
  for (const [k, v] of Object.entries(attrs || {})) {
    if (skip.includes(k)) continue;
    if (v === true) parts.push(k);
    else if (v === undefined) continue;
    else {
      const s = String(v);
      parts.push(/[\s"'\]]/.test(s) ? `${k}="${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : `${k}=${s}`);
    }
  }
  return parts.length ? `[${parts.join(' ')}]` : '';
}

const PASSAGE_ELIGIBLE = new Set(['full', 'note', 'example', 'reference']);

function cutPassages(block, f, query) {
  if (!PASSAGE_ELIGIBLE.has(block.name) || !query) return block.body;
  const paras = block.body.join('\n').split(/\n{2,}/).map((p) => p).filter((p) => p.trim() !== '' || true);
  const nonEmpty = paras.filter((p) => p.trim() !== '');
  if (nonEmpty.length <= f) return block.body;
  const ranked = rankEntries(nonEmpty.map((text, i) => ({ key: i, text })), query);
  const keep = new Set(ranked.slice(0, f).map((r) => r.key));
  if (!keep.size) return block.body;
  const kept = nonEmpty.filter((_, i) => keep.has(i));
  const omitted = nonEmpty.length - kept.length;
  return [...kept.join('\n\n').split('\n'), ...(omitted ? [`[... ${omitted} passage(s) omitted ...]`] : [])];
}

/** Render one node as an .og fragment at the given level. */
export function renderNode(entry, { level = 'full', passages = 0, query = '', stub = false, wsMode = false } = {}) {
  const { node } = entry;
  if (stub) return `::node[id=${entry.displayId}]\n(already delivered in this session)\n::end`;
  const headerAttrs = { id: entry.displayId };
  if (node.attrs?.type) headerAttrs.type = node.attrs.type;
  if (node.attrs?.scope && node.attrs.scope !== 'all') headerAttrs.scope = node.attrs.scope;
  const out = [`::node${formatAttrs(headerAttrs)}`];
  const emitBlock = (b, bodyOverride) => {
    const a = formatAttrs(b.attrs || {});
    out.push(`::${b.name}${a}`, ...(bodyOverride || b.body), '::end');
  };
  if (level === 'dense') {
    const dense = blocksNamed(node, 'dense')[0];
    const summary = blocksNamed(node, 'summary')[0];
    if (dense) emitBlock(dense);
    else if (summary) emitBlock(summary);
    for (const b of node.blocks) {
      if (b.name === 'warning' || b.name === 'policy') emitBlock(b);
    }
  } else {
    if (node.implicitBody?.length) out.push(...node.implicitBody);
    for (const b of node.blocks) {
      if (b.name === 'route' || b.name === 'tests') continue; // never delivered
      if (passages > 0) emitBlock(b, cutPassages(b, passages, query));
      else emitBlock(b);
    }
  }
  out.push(`::end # ${node.id}`);
  return out.join('\n');
}

/**
 * resolve_context(doc|docs, identifiers, reader, opts)
 * opts: { depth=3, query='', requestedLevel='full', dependencyLevel='full',
 *         budget=null (token estimate), passages=0, session=Set|null,
 *         workspace=false }
 * Returns { text, resolved:[displayIds], missing:[], levels:{}, tokens, overBudget }
 */
export function resolveContext(input, identifiers, reader = {}, opts = {}) {
  const {
    depth = 3, query = '', requestedLevel = 'full', dependencyLevel = 'full',
    budget = null, passages = 0, session = null, workspace = false,
  } = opts;
  const prep = prepareWorkspace(input, reader, { workspace });
  const byKey = new Map(prep.view.map((e) => [e.key, e]));
  const adj = buildRequires(prep, query);

  // roots + missing
  const roots = [];
  const missing = [];
  const requestedKeys = new Set();
  for (const rawId of identifiers || []) {
    const raw = String(rawId);
    let entry = null;
    if (raw.includes('#')) {
      const t = splitTarget(raw);
      entry = findEntry(prep, { id: t.id, file: t.file });
      if (!entry && prep.wsMode) entry = findEntry(prep, { id: t.id, file: t.file }, undefined);
    }
    if (!entry) entry = findEntry(prep, { id: raw, file: null });
    if (!entry) { missing.push(raw); continue; }
    if (!roots.includes(entry)) roots.push(entry);
    requestedKeys.add(entry.key);
  }

  // BFS closure within depth
  const dist = new Map();
  const queue = [];
  for (const r of roots) { dist.set(r.key, 0); queue.push(r.key); }
  while (queue.length) {
    const k = queue.shift();
    const d = dist.get(k);
    if (d >= depth) continue;
    for (const nk of adj.get(k) || []) {
      if (!dist.has(nk)) { dist.set(nk, d + 1); queue.push(nk); }
    }
  }
  const closure = new Set(dist.keys());

  // DFS post-order within closure: prerequisites first, each once.
  const orderedKeys = [];
  const state = new Map();
  const visit = (k) => {
    if (state.get(k) === 2 || state.get(k) === 1) return;
    state.set(k, 1);
    for (const nk of adj.get(k) || []) if (closure.has(nk)) visit(nk);
    state.set(k, 2);
    orderedKeys.push(k);
  };
  for (const r of roots) visit(r.key);

  const modes = new Map(); // key -> {level, passages}
  for (const k of orderedKeys) {
    modes.set(k, requestedKeys.has(k)
      ? { level: requestedLevel, passages }
      : { level: dependencyLevel, passages: 0 });
  }

  const renderAll = () => orderedKeys.map((k) => {
    const e = byKey.get(k);
    const m = modes.get(k);
    const isStub = session && !requestedKeys.has(k)
      && (e.node.attrs?.['skip-if-known'] !== undefined)
      && session.has(e.displayId);
    return renderNode(e, { level: m.level, passages: m.passages, query, stub: !!isStub, wsMode: prep.wsMode });
  }).join('\n');

  let overBudget = false;
  if (budget !== null && budget !== undefined) {
    let text = renderSource(input, prep);
    if (estimateTokens(text) > budget) {
      const steps = [];
      const deps = orderedKeys.filter((k) => !requestedKeys.has(k))
        .sort((a, b) => (dist.get(b) - dist.get(a)));
      for (const k of deps) steps.push([k, 'dense']);
      const reqs = orderedKeys.filter((k) => requestedKeys.has(k)).reverse();
      for (const k of reqs) {
        if (query) steps.push([k, 'passage3'], [k, 'passage2'], [k, 'passage1']);
        steps.push([k, 'dense']);
      }
      for (const [k, action] of steps) {
        const m = modes.get(k);
        if (action === 'dense') { m.level = 'dense'; m.passages = 0; }
        else { m.level = 'full'; m.passages = Number(action.replace('passage', '')); }
        text = renderSource(input, prep);
        if (estimateTokens(text) <= budget) break;
      }
      overBudget = estimateTokens(text) > budget;
    }
  }

  const text = orderedKeys.length ? renderAll() : '';
  const tokens = estimateTokens(text);
  if (session) for (const k of orderedKeys) session.add(byKey.get(k).displayId);
  const levels = {};
  for (const k of orderedKeys) {
    const m = modes.get(k);
    levels[byKey.get(k).displayId] = m.level === 'dense' ? 'dense' : (m.passages ? `passage${m.passages}` : 'full');
  }
  return {
    text,
    resolved: orderedKeys.map((k) => byKey.get(k).displayId),
    missing,
    distances: Object.fromEntries(orderedKeys.map((k) => [byKey.get(k).displayId, dist.get(k)])),
    levels,
    tokens,
    overBudget: budget !== null && budget !== undefined ? estimateTokens(renderAll()) > budget : false,
  };

  function renderSource() {
    return orderedKeys.map((k) => {
      const e = byKey.get(k);
      const m = modes.get(k);
      const isStub = session && !requestedKeys.has(k)
        && (e.node.attrs?.['skip-if-known'] !== undefined)
        && session.has(e.displayId);
      return renderNode(e, { level: m.level, passages: m.passages, query, stub: !!isStub, wsMode: prep.wsMode });
    }).join('\n');
  }
}

/**
 * search_index(doc|docs, reader, {query, form, hintCount})
 * forms: 'plain' id|type|keywords · 'compact' (drops type + id-word keywords)
 *        'hinted' compact with '* ' marking top-h BM25 rows · 'full' stored form
 */
export function searchIndex(input, reader = {}, opts = {}) {
  const { query = '', form = 'plain', hintCount = 3, workspace = false } = opts;
  const prep = prepareWorkspace(input, reader, { workspace });
  let hinted = new Set();
  if (form === 'hinted' && query) {
    const ranked = rankEntries(
      prep.view.map((e) => ({ key: e.key, text: nodeMatchText(e.node) })), query);
    hinted = new Set(ranked.slice(0, hintCount).map((r) => r.key));
  }
  const idWords = (id) => new Set(tokenize(id));
  const rows = prep.view.map((e) => {
    const node = e.node;
    let kws = nodeKeywords(node);
    if (form === 'compact' || form === 'hinted') {
      const iw = idWords(node.id);
      kws = kws.filter((kw) => !tokenize(kw).some((t) => iw.has(t)));
    }
    let row;
    if (form === 'full') {
      row = `${e.displayId}|${nodeType(node)}|${node.attrs?.scope !== undefined ? node.attrs.scope : 'all'}|${node.attrs?.confidence !== undefined ? node.attrs.confidence : '1.00'}|${kws.join(',')}`;
    } else if (form === 'compact' || form === 'hinted') {
      row = `${e.displayId}|${kws.join(',')}`;
    } else {
      row = `${e.displayId}|${nodeType(node)}|${kws.join(',')}`;
    }
    return form === 'hinted' && hinted.has(e.key) ? `* ${row}` : row;
  });
  return rows.join('\n');
}

/** BM25 ranking over the view (no model call). opts: {k, includeRoute} */
export function rank(input, query, reader = {}, opts = {}) {
  const { k = 5, includeRoute = true, workspace = false } = opts;
  const prep = prepareWorkspace(input, reader, { workspace });
  const ranked = rankEntries(
    prep.view.map((e) => ({ key: e.key, text: nodeMatchText(e.node, { includeRoute }) })), query);
  const byKey = new Map(prep.view.map((e) => [e.key, e]));
  return ranked.slice(0, k).map((r) => ({
    id: byKey.get(r.key).displayId, type: nodeType(byKey.get(r.key).node), score: r.score,
  }));
}

/**
 * Whole-or-selective reading (paper §7.5 `read`): predicted share from
 * node-size concentration; load whole when predicted share >= threshold.
 * opts: {query, k=3, budget, passages, wholeThreshold=0.85, ...resolverOpts}
 */
export function readDocument(input, reader = {}, opts = {}) {
  const { query = '', k = 3, wholeThreshold = 0.85, workspace = false } = opts;
  const prep = prepareWorkspace(input, reader, { workspace });
  const sizes = prep.view.map((e) => nodeMatchText(e.node).length);
  const total = sizes.reduce((s, x) => s + x, 0);
  const indexText = searchIndex(input, reader, { form: 'plain', workspace });
  let share = 1;
  if (total > 0) {
    const eta = sizes.reduce((s, x) => s + (x / total) ** 2, 0);
    share = Math.min(1, (indexText.length + k * eta * total) / total);
  }
  if (!query || share >= wholeThreshold) {
    const docs = normalizeDocs(input);
    const text = docs.map((d) => d.doc.sourceText || d.doc.nodes.map((n) => {
      const e = prep.entries.find((x) => x.doc === d.doc && x.node === n);
      return e ? renderNode(e, {}) : '';
    }).join('\n')).join('\n');
    return { mode: 'whole', predictedShare: share, text, tokens: estimateTokens(text), resolved: [] };
  }
  const top = rank(input, query, reader, { k, workspace });
  const res = resolveContext(input, top.map((t) => t.id), reader, { ...opts, query, workspace });
  return {
    mode: 'selective', predictedShare: share, ...res,
    ranked: top,
  };
}
