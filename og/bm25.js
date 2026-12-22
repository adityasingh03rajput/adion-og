// og/bm25.js — BM25 ranking exactly as specified in the paper (§3.5):
// k1 = 1.2, b = 0.75, terms are lower-cased alphanumeric runs with a
// plural trailing "s" removed.

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

export function tokenize(text) {
  const runs = String(text).toLowerCase().match(/[a-z0-9]+/g) || [];
  return runs.map((t) => (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t));
}

export function buildIndex(texts) {
  const docs = texts.map((t) => {
    const toks = tokenize(t);
    const tf = new Map();
    for (const tok of toks) tf.set(tok, (tf.get(tok) || 0) + 1);
    return { tf, len: toks.length };
  });
  const df = new Map();
  for (const d of docs) for (const term of d.tf.keys()) df.set(term, (df.get(term) || 0) + 1);
  const avgdl = docs.length ? docs.reduce((s, d) => s + d.len, 0) / docs.length : 0;
  return { docs, df, avgdl, N: docs.length };
}

export function idf(index, term) {
  const df = index.df.get(term) || 0;
  return Math.log(1 + (index.N - df + 0.5) / (df + 0.5));
}

export function score(index, docIdx, queryTokens) {
  const d = index.docs[docIdx];
  if (!d || index.N === 0) return 0;
  let s = 0;
  const seen = new Set();
  for (const t of queryTokens) {
    if (seen.has(t)) continue;
    seen.add(t);
    const tf = d.tf.get(t) || 0;
    if (!tf) continue;
    const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (index.avgdl ? d.len / index.avgdl : 1));
    s += idf(index, t) * (tf * (BM25_K1 + 1)) / denom;
  }
  return s;
}

/**
 * Rank entries [{key, text}] for a query. Returns [{key, score}] sorted
 * desc, ties broken by original order; zero scores excluded unless
 * includeZero is set.
 */
export function rankEntries(entries, query, { includeZero = false } = {}) {
  const q = tokenize(query);
  const index = buildIndex(entries.map((e) => e.text));
  return entries
    .map((e, i) => ({ key: e.key, score: score(index, i, q), ord: i }))
    .filter((r) => includeZero || r.score > 0)
    .sort((a, b) => (b.score - a.score) || (a.ord - b.ord))
    .map(({ key, score: sc }) => ({ key, score: sc }));
}
