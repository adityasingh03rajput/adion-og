// og/transpile.js — Markdown -> ObjectGraph transpiler (paper §4),
// .og serializer, Markdown renderer, and the fidelity check (§4.3).
// The transpiler never paraphrases content: structural extraction is
// deterministic, routing metadata (dense lines + index) is insert-only,
// and fidelityReport() verifies the round trip against an independently
// written line classifier.

import { parseOg, slugify } from './parser.js';
import { estimateTokens, indexRowObjects, nodeTitle } from './model.js';
import { tokenize } from './bm25.js';

const ATTR_ORDER = ['id', 'type', 'scope', 'confidence', 'updated', 'entry',
  'skip-if-known', 'when', 'status', 'owner', 'review-by', 'title', 'heading-level'];

function formatAttrValue(k, v) {
  if (v === true) return k;
  const s = String(v);
  if (s === '' || /[\s"'\]]/.test(s)) return `${k}="${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return `${k}=${s}`;
}

export function serializeAttributes(attrs) {
  const parts = [];
  const seen = new Set();
  for (const k of ATTR_ORDER) {
    if (attrs[k] !== undefined) { parts.push(formatAttrValue(k, attrs[k])); seen.add(k); }
  }
  for (const k of Object.keys(attrs)) {
    if (!seen.has(k) && attrs[k] !== undefined) parts.push(formatAttrValue(k, attrs[k]));
  }
  return parts.length ? `[${parts.join(' ')}]` : '';
}

export function serializeNode(node) {
  const attrs = { ...(node.attrs || {}), id: node.id };
  const out = [`::node${serializeAttributes(attrs)}`];
  if (node.implicitBody?.length) out.push(...node.implicitBody);
  for (const b of node.blocks || []) {
    out.push(`::${b.name}${serializeAttributes(b.attrs || {})}`, ...(b.body || []), '::end');
  }
  out.push(node.id && !/\s/.test(node.id) ? `::end # ${node.id}` : '::end');
  return out.join('\n');
}

/**
 * Serialise a document. The ::index block is regenerated from the nodes
 * by default (it is a cache, paper §2.9); pass regenerateIndex:false to
 * keep a stored index verbatim.
 */
export function serializeOg(doc, { regenerateIndex = true } = {}) {
  const parts = [];
  for (const fb of doc.fileBlocks || []) {
    if (fb.name === 'index') continue;
    parts.push([`::${fb.name}${serializeAttributes(fb.attrs || {})}`, ...(fb.body || []), '::end'].join('\n'));
  }
  let indexBody = null;
  if (!regenerateIndex) {
    const stored = (doc.fileBlocks || []).find((b) => b.name === 'index');
    if (stored) indexBody = stored.body;
  }
  if (!indexBody) {
    indexBody = indexRowObjects(doc, null).map((r) =>
      `${r.id} | ${r.type} | ${r.scope} | ${r.confidence} | ${r.keywords.join(',')}`);
  }
  parts.push(['::index', ...indexBody, '::end'].join('\n'));
  for (const node of doc.nodes || []) parts.push(serializeNode(node));
  return parts.join('\n\n') + '\n';
}

const RENDER_SKIP = new Set(['dense', 'route', 'tests', 'edges']);

/** Render a document as plain Markdown (the `og render` direction). */
export function renderMarkdown(doc) {
  const chunks = [];
  for (const node of doc.nodes || []) {
    const lines = [];
    const implicit = (node.implicitBody || []).filter((l, i, a) => !(i === 0 && !l.trim() && a.length > 1));
    const bodyLines = [...implicit, ...(node.blocks || []).flatMap((b) => b.body || [])];
    const hasHeading = bodyLines.some((l) => /^#{1,6}\s+/.test(l));
    const headingLevel = Number(node.attrs?.['heading-level'] ?? 2);
    if (!hasHeading && headingLevel > 0) {
      lines.push(`${'#'.repeat(Math.min(6, headingLevel))} ${nodeTitle(node)}`, '');
    }
    lines.push(...implicit);
    const hasFull = (node.blocks || []).some((b) =>
      ['full', 'list', 'steps', 'example', 'note', 'reference', 'code', 'table'].includes(b.name)
      && (b.body || []).some((l) => l.trim()));
    for (const b of node.blocks || []) {
      if (RENDER_SKIP.has(b.name)) continue;
      if (b.name === 'summary') { if (!hasFull) lines.push(...(b.body || [])); continue; }
      if (b.name === 'warning') {
        for (const l of b.body || []) lines.push(l.trim() ? `> ${l}` : '>');
        continue;
      }
      lines.push(...(b.body || []));
    }
    chunks.push(lines.join('\n').replace(/\n{3,}/g, '\n\n').trim());
  }
  return chunks.filter(Boolean).join('\n\n') + '\n';
}

// ---------------------------------------------------------------------------
// Transpiler
// ---------------------------------------------------------------------------

function annotateLines(md) {
  const raw = String(md).replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  let fence = null;
  for (let i = 0; i < raw.length; i++) {
    const text = raw[i];
    const fm = text.trimStart().match(/^(```+|~~~+)/);
    let heading = null;
    if (!fence) {
      const atx = text.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (atx) heading = { level: atx[1].length, text: atx[2] };
    }
    lines.push({ text, inFence: !!fence, heading });
    if (fence) {
      if (fm && fm[1][0] === fence.ch && fm[1].length >= fence.len) fence = null;
    } else if (fm) {
      fence = { ch: fm[1][0], len: fm[1].length };
      lines[lines.length - 1].inFence = true;
    }
  }
  return lines;
}

function splitIntoSegments(lines, opts) {
  // front matter
  let frontMatter = null;
  let rest = lines;
  if (lines[0]?.text.trim() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && (l.text.trim() === '---' || l.text.trim() === '...'));
    if (end > 0) {
      frontMatter = { level: 0, title: null, lines: lines.slice(1, end).map((l) => l.text), frontMatter: true, parent: null };
      rest = lines.slice(end + 1);
    }
  }
  // top-level segments at H1/H2
  const segs = [];
  let cur = { level: 0, title: null, lines: [], parent: null };
  segs.push(cur);
  for (const l of rest) {
    if (!l.inFence && l.heading && l.heading.level <= 2) {
      cur = { level: l.heading.level, title: l.heading.text, lines: [l], parent: null };
      segs.push(cur);
    } else cur.lines.push(l);
  }
  const top = segs.filter((s) => s.title !== null || s.lines.some((l) => (typeof l === 'string' ? l.trim() : l.text.trim())));
  const all = frontMatter ? [frontMatter, ...top] : top;

  const segText = (s) => s.lines.map((l) => (typeof l === 'string' ? l : l.text)).join('\n');
  const segTitleOf = (s) => s.title || (s.lines.find((l) => l && l.heading)?.heading?.text) || null;

  function splitLong(seg) {
    if (estimateTokens(segText(seg)) <= opts.maxNodeTokens) return [seg];
    const deeper = [3, 4].filter((lv) => lv > seg.level
      && seg.lines.some((l) => l && !l.inFence && l.heading && l.heading.level === lv));
    if (!deeper.length) return [seg];
    const lv = Math.min(...deeper);
    const head = { level: seg.level, title: seg.title, lines: [], parent: seg.parent, frontMatter: seg.frontMatter };
    const parts = [head];
    let cur = head;
    for (const l of seg.lines) {
      if (l && !l.inFence && l.heading && l.heading.level === lv) {
        cur = { level: lv, title: l.heading.text, lines: [l], parent: head };
        parts.push(cur);
      } else cur.lines.push(l);
    }
    const out = [];
    for (const p of parts) {
      if (p === head) out.push(p);
      else out.push(...splitLong(p));
    }
    return out;
  }

  const flat = [];
  for (const s of all) flat.push(...splitLong(s));
  return flat;
}

const ALERT_RE = /^\s*>\s*\[!(WARNING|CAUTION|DANGER|IMPORTANT|NOTE|TIP|INFO)\]\s*$/i;
const TABLE_DELIM_RE = /^\s*\|?[\s:|-]+\|[\s:|-]*$/;

function typeBlocks(segLines) {
  const lines = segLines.map((l) => (typeof l === 'string' ? l : l.text));
  const blocks = [];
  let full = [];
  const flushFull = () => {
    const body = trimBlankLines(full);
    if (body.length) blocks.push({ name: 'full', attrs: {}, body });
    full = [];
  };
  const pushBlock = (name, body) => {
    flushFull();
    const b = trimBlankLines(body);
    if (b.length) blocks.push({ name, attrs: {}, body: b });
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fenceM = line.trimStart().match(/^(```+|~~~+)/);
    if (fenceM) {
      const ch = fenceM[1][0], len = fenceM[1].length;
      const body = [line]; i++;
      while (i < lines.length) {
        body.push(lines[i]);
        const cm = lines[i].trimStart().match(/^(```+|~~~+)/);
        const close = cm && cm[1][0] === ch && cm[1].length >= len;
        i++;
        if (close) break;
      }
      pushBlock('code', body);
      continue;
    }
    const alert = line.match(ALERT_RE);
    if (alert) {
      const kind = alert[1].toUpperCase();
      const name = ['NOTE', 'TIP', 'INFO'].includes(kind) ? 'note' : 'warning';
      const body = [`[!${kind}]`]; i++;
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        body.push(lines[i].replace(/^\s*>\s?/, '')); i++;
      }
      pushBlock(name, body);
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_DELIM_RE.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const body = [line, lines[i + 1]]; i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) { body.push(lines[i]); i++; }
      pushBlock('table', body);
      continue;
    }
    if (/^\s*\d{1,9}[.)]\s+/.test(line)) {
      const body = [];
      while (i < lines.length && (/^\s*\d{1,9}[.)]\s+/.test(lines[i]) || /^\s{2,}\S/.test(lines[i]))) {
        body.push(lines[i]); i++;
      }
      pushBlock('steps', body);
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const body = [];
      while (i < lines.length && (/^\s*[-*+]\s+/.test(lines[i]) || /^\s{2,}\S/.test(lines[i]))) {
        body.push(lines[i]); i++;
      }
      pushBlock('list', body);
      continue;
    }
    full.push(line); i++;
  }
  flushFull();
  return blocks;
}

function trimBlankLines(a) {
  let s = 0, e = a.length;
  while (s < e && !a[s].trim()) s++;
  while (e > s && !a[e - 1].trim()) e--;
  return a.slice(s, e);
}

const STOPWORDS = new Set(('the of and a an to in is was were are be been being for on with as by at from or that this it its into over under between within per via than then such each other more most also when where which who whom into not no yes if but so'.split(' ')));

function denseForSegment(seg, df, N, want) {
  const title = seg.title || '';
  const counts = new Map();
  const add = (text, extra) => {
    for (const t of tokenize(text)) {
      if (STOPWORDS.has(t) || t.length < 3) continue;
      counts.set(t, (counts.get(t) || 0) + extra);
    }
  };
  add(title, 2);
  for (const l of seg.lines) add(typeof l === 'string' ? l : l.text, 1);
  const scored = [...counts.entries()].map(([term, tf]) => {
    const idfv = Math.log(1 + (N - (df.get(term) || 0) + 0.5) / ((df.get(term) || 0) + 0.5));
    return { term, score: tf * idfv };
  }).sort((a, b) => (b.score - a.score) || (a.term < b.term ? -1 : 1));
  return scored.slice(0, want).map((s) => s.term);
}

/**
 * Transpile Markdown to .og. Returns { ogText, doc, fidelity, diagnostics }.
 * opts: { maxNodeTokens=600 (paper tau_max), denseTerms=8 }
 */
export function transpileMarkdown(mdText, opts = {}) {
  const { maxNodeTokens = 600, denseTerms = 8 } = opts;
  const lines = annotateLines(mdText);
  const segs = splitIntoSegments(lines, { maxNodeTokens });

  // document frequencies for dense generation
  const df = new Map();
  for (const seg of segs) {
    const terms = new Set(tokenize(seg.lines.map((l) => (typeof l === 'string' ? l : l.text)).join('\n')));
    for (const t of terms) df.set(t, (df.get(t) || 0) + 1);
  }

  const used = new Map();
  const nodes = [];
  const nodeBySeg = new Map();
  for (const seg of segs) {
    const base = seg.frontMatter ? 'front-matter'
      : seg.title ? slugify(seg.title)
      : '_preamble';
    let id = base;
    if (used.has(id)) {
      const parentNode = seg.parent ? nodeBySeg.get(seg.parent) : null;
      if (parentNode) id = `${parentNode.id}-${base}`;
    }
    if (used.has(id)) {
      let n = 2;
      while (used.has(`${id}-${n}`)) n++;
      id = `${id}-${n}`;
    }
    used.set(id, seg);
    const blocks = typeBlocks(seg.lines);
    const type = blocks.some((b) => b.name === 'steps') ? 'step' : (seg.frontMatter ? 'meta' : 'concept');
    const attrs = { id, type };
    if (seg.title) attrs.title = seg.title;
    attrs['heading-level'] = seg.frontMatter ? 0 : (seg.level || 0);
    const node = { id, attrs, blocks, implicitBody: [], line: 0, implicit: false };
    // dense keywords (insert-only routing metadata)
    if (!seg.frontMatter) {
      const terms = denseForSegment(seg, df, segs.length, denseTerms);
      if (terms.length) blocks.unshift({ name: 'dense', attrs: {}, body: [terms.join('|')] });
    }
    nodes.push(node);
    nodeBySeg.set(seg, node);
  }
  // parent contains edges
  for (const seg of segs) {
    if (!seg.parent) continue;
    const parent = nodeBySeg.get(seg.parent);
    const child = nodeBySeg.get(seg);
    if (!parent || !child) continue;
    let eb = parent.blocks.find((b) => b.name === 'edges');
    if (!eb) { eb = { name: 'edges', attrs: {}, body: [] }; parent.blocks.push(eb); }
    eb.body.push(`  ->[:contains] ${child.id}`);
  }

  const doc = { fileBlocks: [], nodes, diagnostics: [] };
  const ogText = serializeOg(doc);
  const parsed = parseOg(ogText);
  const fidelity = fidelityReport(mdText, ogText);
  return { ogText, doc: parsed, fidelity, diagnostics: parsed.diagnostics };
}

// ---------------------------------------------------------------------------
// Fidelity check (paper §4.3): independent line classifier kappa.
// ---------------------------------------------------------------------------

function classify(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const code = [], tables = [], headings = [], others = [], seq = [];
  const collapse = (s) => s.replace(/\s+/g, ' ').trim();
  // YAML front matter: delimiters are not content headings; the lines
  // between them classify as ordinary lines on both sides of the check.
  let fmClose = -1;
  if (lines[0]?.trim() === '---') {
    fmClose = lines.findIndex((l, i) => i > 0 && (l.trim() === '---' || l.trim() === '...'));
  }
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    if (i === 0 && fmClose > 0) continue;
    if (i === fmClose) continue;
    const line = lines[i];
    const fm = line.trimStart().match(/^(```+|~~~+)/);
    if (fence) {
      if (fm && fm[1][0] === fence.ch && fm[1].length >= fence.len) { fence = null; continue; }
      code.push(line); seq.push(`code:${line}`);
      continue;
    }
    if (fm) { fence = { ch: fm[1][0], len: fm[1].length }; continue; }
    // setext heading? (not when the underline is a front-matter delimiter)
    if (line.trim() && i + 1 < lines.length && i + 1 !== fmClose && /^(=+|-+)\s*$/.test(lines[i + 1])) {
      const lvl = lines[i + 1].trim().startsWith('=') ? 1 : 2;
      const h = `${lvl}:${collapse(line.toLowerCase())}`;
      headings.push(h); seq.push(`h:${h}`); i++; continue;
    }
    const atx = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (atx) {
      const h = `${atx[1].length}:${collapse(atx[2].toLowerCase())}`;
      headings.push(h); seq.push(`h:${h}`); continue;
    }
    if (/^\s*\|[\s:|-]+\|\s*$/.test(line) && line.includes('-')) { seq.push('tdelim'); continue; }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const t = `t:${collapse(line)}`;
      tables.push(t); seq.push(t); continue;
    }
    if (!line.trim()) continue;
    const o = collapse(line.replace(/^\s*>\s?/, ''));
    others.push(o); seq.push(`o:${o}`);
  }
  return { code, tables, headings, others, seq };
}

function multisetDiff(a, b) {
  const counts = new Map();
  for (const x of b) counts.set(x, (counts.get(x) || 0) + 1);
  let lost = 0;
  for (const x of a) {
    const c = counts.get(x) || 0;
    if (c > 0) counts.set(x, c - 1); else lost++;
  }
  return lost;
}

/** Compare Markdown source with the rendering of its .og conversion. */
export function fidelityReport(mdText, ogText) {
  const a = classify(mdText);
  const rendered = renderMarkdown(parseOg(ogText));
  const b = classify(rendered);
  const lost = multisetDiff(a.code, b.code) + multisetDiff(a.tables, b.tables)
    + multisetDiff(a.headings, b.headings) + multisetDiff(a.others, b.others);
  const added = multisetDiff(b.code, a.code) + multisetDiff(b.tables, a.tables)
    + multisetDiff(b.headings, a.headings) + multisetDiff(b.others, a.others);
  const total = a.code.length + a.tables.length + a.headings.length + a.others.length;
  const lambda = 0.02;
  const phi = total === 0 ? 1 : Math.max(0, 1 - lost / total - lambda * added);
  const seqEqual = a.seq.length === b.seq.length && a.seq.every((x, i) => x === b.seq[i]);
  return { phi, exact: lost === 0 && added === 0 && seqEqual, lost, added, total, rendered };
}

/** Reformat an .og text: canonical serialisation with regenerated index. */
export function formatOg(text) {
  const doc = parseOg(text);
  return { text: serializeOg(doc), doc, diagnostics: doc.diagnostics };
}
