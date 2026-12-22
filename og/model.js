// og/model.js — document model helpers: attrs access, reader views,
// index rows, token estimation. Depends only on og/parser.js shapes.

export function parseWhen(node) {
  const raw = node.attrs?.when;
  if (raw === undefined || raw === true) return null;
  const out = {};
  for (const part of String(raw).split(/\s+/).filter(Boolean)) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1).split(',').filter(Boolean);
  }
  return out;
}

export function scopeList(node) {
  const raw = node.attrs?.scope;
  if (raw === undefined || raw === '') return ['all'];
  // implementation choice (paper leaves representation open): comma- or
  // whitespace-separated role names; empty means all.
  const parts = String(raw).split(/[\s,]+/).filter(Boolean);
  return parts.length ? parts : ['all'];
}

export function nodeType(node) {
  return node.attrs?.type ? String(node.attrs.type) : 'concept';
}

export function nodeTitle(node) {
  if (node.attrs?.title) return String(node.attrs.title);
  const firstBlock = node.blocks?.find((b) => b.body?.some((l) => /^#{1,6}\s+/.test(l)));
  if (firstBlock) {
    const h = firstBlock.body.find((l) => /^(#{1,6})\s+/.test(l));
    if (h) return h.replace(/^#{1,6}\s+/, '').replace(/\s*#+\s*$/, '').trim();
  }
  const ih = (node.implicitBody || []).find((l) => /^#{1,6}\s+/.test(l));
  if (ih) return ih.replace(/^#{1,6}\s+/, '').replace(/\s*#+\s*$/, '').trim();
  return node.id;
}

export function blocksNamed(node, name) {
  return (node.blocks || []).filter((b) => b.name === name);
}

/** Dense keywords: terms of the (first) ::dense block, split on |. */
export function denseTerms(node) {
  const d = blocksNamed(node, 'dense')[0];
  if (!d) return [];
  return d.body.join(' ').split('|').map((s) => s.trim()).filter(Boolean);
}

/** Keywords used for index rows: dense terms, else the title (paper §2.9). */
export function nodeKeywords(node) {
  const d = denseTerms(node);
  if (d.length) return d;
  const t = nodeTitle(node);
  return t ? [t] : [];
}

/**
 * Reader view (paper §7.1): node is visible iff not a draft, its scope
 * admits the role (or `all`), and every facet it names matches the
 * reader's context. A reader without context sees no faceted node.
 * reader = { role?: string|null, facets?: {name: value} }
 */
export function viewNodes(doc, reader = {}) {
  const role = reader.role ?? null;
  const facets = reader.facets || {};
  return doc.nodes.filter((node) => {
    if (node.attrs?.status === 'draft') return false;
    const scopes = scopeList(node);
    if (!(scopes.includes('all') || (role && scopes.includes(role)))) return false;
    const when = parseWhen(node);
    if (when) {
      for (const [f, vals] of Object.entries(when)) {
        if (!(f in facets) || !vals.includes(String(facets[f]))) return false;
      }
    }
    return true;
  });
}

export function lookupInView(view, id) {
  return view.find((n) => n.id === id) || null;
}

/** Index row objects in file order (paper §2.9 definition). */
export function indexRowObjects(doc, reader = null) {
  const nodes = reader ? viewNodes(doc, reader) : doc.nodes;
  return nodes.map((node) => ({
    id: node.id,
    type: nodeType(node),
    scope: node.attrs?.scope !== undefined ? String(node.attrs.scope) : 'all',
    confidence: node.attrs?.confidence !== undefined ? String(node.attrs.confidence) : '1.00',
    keywords: nodeKeywords(node),
  }));
}

/** Stored ::index block rows, parsed tolerantly (5-col grammar form). */
export function storedIndexRows(doc) {
  const fb = (doc.fileBlocks || []).find((b) => b.name === 'index');
  if (!fb) return null;
  const rows = [];
  for (const line of fb.body) {
    if (!line.trim()) continue;
    const parts = line.split('|').map((s) => s.trim());
    rows.push({
      id: parts[0] || '',
      type: parts[1] || '',
      scope: parts[2] || '',
      confidence: parts[3] || '',
      keywords: (parts[4] || '').split(',').map((s) => s.trim()).filter(Boolean),
      raw: line.trim(),
    });
  }
  return rows;
}

/**
 * Rough token estimate (no tokenizer dependency):
 * ~1.3 tokens per whitespace-separated word, min 1 per nonblank run.
 * Used for budgets/whole-vs-selective decisions; flagged as an estimate
 * in the README (the paper uses tiktoken o200k_base).
 */
export function estimateTokens(text) {
  const words = String(text).match(/\S+/g);
  if (!words) return 0;
  return Math.max(1, Math.ceil(words.length * 1.3));
}

/** Text a resolver may match against a node for BM25 (paper §7.2). */
export function nodeMatchText(node, { includeRoute = true, includeTests = false } = {}) {
  const parts = [nodeTitle(node)];
  for (const b of node.blocks || []) {
    if (b.name === 'route') { if (includeRoute) parts.push(b.body.join('\n')); continue; }
    if (b.name === 'tests') { if (includeTests) parts.push(b.body.join('\n')); continue; }
    parts.push(b.body.join('\n'));
  }
  if (node.implicitBody?.length) parts.push(node.implicitBody.join('\n'));
  return parts.join('\n');
}

/**
 * Can two nodes with the same id ever be visible to the same reader?
 * Pairwise lemma from the paper (§7.1): co-visible iff scopes share a
 * role (or either contains all) AND no shared facet has disjoint values.
 */
export function variantsCanCoOccur(a, b) {
  const sa = scopeList(a), sb = scopeList(b);
  const scopeOverlap = sa.includes('all') || sb.includes('all') || sa.some((x) => sb.includes(x));
  if (!scopeOverlap) return false;
  const fa = parseWhen(a) || {}, fb = parseWhen(b) || {};
  for (const f of Object.keys(fa)) {
    if (f in fb && !fa[f].some((x) => fb[f].includes(x))) return false;
  }
  return true;
}
