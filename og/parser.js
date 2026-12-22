// og/parser.js — ObjectGraph (.og) parser implementing Appendix A of
// arXiv:2604.27820v2. Line-oriented, three states, no stack:
//   top -> inFileBlock -> top ; top -> inNode -> inBlock -> inNode -> top
// Tag lines: at most 3 spaces indent, "::name[attrs]", optional "# comment".
// Inside a Markdown code fence no line is a tag line. A block opened with
// the `raw` attribute reads its body literally until ::end.

export const RESERVED_NAMES = [
  'meta', 'schema', 'index', // file-level blocks
  'node',                    // container
  'dense', 'summary', 'full', 'steps', 'list', 'code', 'table', 'warning',
  'note', 'example', 'reference', 'policy', 'edges', 'assertion',
  'changelog', 'route', 'tests', // 17 content blocks
  'end',                     // terminator
];
export const FILE_BLOCKS = new Set(['meta', 'schema', 'index']);
export const BLOCK_NAMES = new Set(RESERVED_NAMES.filter(
  (n) => !FILE_BLOCKS.has(n) && n !== 'node' && n !== 'end'));
const RESERVED = new Set(RESERVED_NAMES);

export const KNOWN_NODE_TYPES = new Set(
  ['concept', 'step', 'warning', 'example', 'assertion', 'meta']);

/** Slugify heading text the way the transpiler/primplicit nodes do. */
export function slugify(text) {
  const s = String(text).toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'node';
}

/**
 * Parse an attribute list body (the inside of [...]) per the grammar:
 *   attributes = attribute { ws attribute }
 *   attribute  = key [ "=" value ]        (bare key means true)
 *   value      = bare | "…" (backslash escapes " and \) | '…'
 * Throws on unterminated quotes.
 */
export function parseAttributes(src) {
  const out = {};
  if (!src) return out;
  let i = 0;
  const toks = [];
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i++;
    if (i >= src.length) break;
    let tok = '';
    while (i < src.length && !/\s/.test(src[i])) {
      const c = src[i];
      if (c === '"' || c === "'") {
        const q = c; tok += c; i++;
        while (i < src.length && src[i] !== q) {
          if (q === '"' && src[i] === '\\') { tok += src[i] + (src[i + 1] || ''); i += 2; }
          else { tok += src[i]; i++; }
        }
        if (i >= src.length) throw new Error(`unterminated quote in attributes: ${src}`);
        tok += q; i++;
      } else { tok += c; i++; }
    }
    toks.push(tok);
  }
  for (const t of toks) {
    const eq = t.indexOf('=');
    if (eq < 0) out[t] = true;
    else {
      let v = t.slice(eq + 1);
      if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') {
        v = v.slice(1, -1).replace(/\\(["\\])/g, '$1');
      } else if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") {
        v = v.slice(1, -1);
      }
      out[t.slice(0, eq)] = v;
    }
  }
  return out;
}

/** Match a tag line. Returns {name, attrs, comment, raw} or null. */
export function matchTagLine(line) {
  const m = line.match(/^ {0,3}::([A-Za-z][A-Za-z0-9_-]*)(.*)$/);
  if (!m) return null;
  const [, name, rest0] = m;
  let rest = rest0;
  let attrs = {};
  let attrsRaw = '';
  if (rest.startsWith('[')) {
    // find closing ] respecting quotes
    let i = 1, q = null;
    for (; i < rest.length; i++) {
      const c = rest[i];
      if (q) { if (c === q && !(q === '"' && rest[i - 1] === '\\')) q = null; }
      else if (c === '"' || c === "'") q = c;
      else if (c === ']') break;
    }
    if (i >= rest.length) return { name, malformed: 'unterminated attribute list' };
    attrsRaw = rest.slice(1, i);
    rest = rest.slice(i + 1);
    try { attrs = parseAttributes(attrsRaw); }
    catch (e) { return { name, malformed: e.message }; }
  }
  rest = rest.trim();
  if (rest === '') return { name, attrs, attrsRaw, comment: null };
  if (rest.startsWith('#')) return { name, attrs, attrsRaw, comment: rest.slice(1).trim() };
  return { name, malformed: `unexpected trailing text: ${rest}` };
}

function fenceOpen(line) {
  const m = line.trimStart().match(/^(```+|~~~+)/);
  return m ? { ch: m[1][0], len: m[1].length } : null;
}

/** Extension names declared under "blocks" in a ::schema block (pre-scan). */
function declaredExtensions(lines) {
  const set = new Set();
  let inSchema = false;
  for (const line of lines) {
    const t = matchTagLine(line);
    if (t && !t.malformed) {
      if (t.name === 'schema') { inSchema = true; continue; }
      if (t.name === 'end' && inSchema) { inSchema = false; continue; }
    }
    if (inSchema) {
      for (const mm of line.matchAll(/\bx-[A-Za-z0-9_-]+\b/g)) set.add(mm[0]);
    }
  }
  return set;
}

function diag(code, level, line, message) {
  return { code, level, line, message };
}

/**
 * Parse .og text into a document:
 * { fileBlocks:[{name,attrs,body[],line}], nodes:[...], items:[...], diagnostics:[] }
 * Node: { id, attrs, blocks:[{name,attrs,body[],line}], implicitBody:[],
 *         line, implicit?:bool }
 * Content outside nodes becomes implicit nodes (H1/H2 slugs, _preamble),
 * interleaved in document order per the paper's formal model.
 */
export function parseOg(sourceText, options = {}) {
  const text = String(sourceText).replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const extensions = declaredExtensions(lines);
  const diagnostics = [];
  const items = []; // {kind:'fileBlock'|'node'|'content', ref|lines:[{text,fenced}]}
  let state = 'top'; // top | inFileBlock | inNode | inBlock
  let curFile = null, curNode = null, curBlock = null;
  let rawBlock = false;
  let fence = null; // {ch,len} while inside a fence
  let curChunk = null;

  const isTagName = (n) => RESERVED.has(n) || extensions.has(n);

  function addContent(line, fenced) {
    if (state === 'inBlock') curBlock.body.push(line);
    else if (state === 'inNode') curNode.implicitBody.push(line);
    else if (state === 'inFileBlock') curFile.body.push(line);
    else {
      if (!curChunk) { curChunk = { kind: 'content', lines: [] }; items.push(curChunk); }
      curChunk.lines.push({ text: line, fenced: !!fenced });
    }
  }

  for (let ln = 1; ln <= lines.length; ln++) {
    const line = lines[ln - 1];

    // Inside a fence: every line is content; a fence of the same char with
    // run length >= opening run closes it.
    if (fence) {
      const f = fenceOpen(line);
      addContent(line, true);
      if (f && f.ch === fence.ch && f.len >= fence.len) fence = null;
      continue;
    }

    const tag = rawBlock ? null : matchTagLine(line);
    if (rawBlock) {
      // literal body: only a clean ::end closes the block
      const t2 = matchTagLine(line);
      if (t2 && !t2.malformed && t2.name === 'end') {
        curNode.blocks.push(curBlock); curBlock = null; rawBlock = false; state = 'inNode';
      } else {
        curBlock.body.push(line);
      }
      continue;
    }

    const fo = fenceOpen(line);
    if (fo && state !== 'top') {
      // fence opens inside a node/block (or file block body): content from here
      fence = fo;
      addContent(line, true);
      continue;
    }
    if (fo && state === 'top') {
      fence = fo;
      addContent(line, true);
      continue;
    }

    if (tag && isTagName(tag.name)) {
      if (tag.malformed) {
        diagnostics.push(diag('OG001', 'error', ln, `malformed tag line (${tag.malformed}): ${line.trim().slice(0, 80)}`));
        addContent(line, false);
        continue;
      }
      const { name, attrs } = tag;
      if (name === 'end') {
        if (state === 'inBlock') {
          curNode.blocks.push(curBlock); curBlock = null; state = 'inNode';
        } else if (state === 'inNode') {
          items.push({ kind: 'node', ref: curNode }); curNode = null; state = 'top'; curChunk = null;
        } else if (state === 'inFileBlock') {
          items.push({ kind: 'fileBlock', ref: curFile }); curFile = null; state = 'top'; curChunk = null;
        } else {
          diagnostics.push(diag('OG002', 'error', ln, '::end with nothing open'));
        }
        continue;
      }
      if (FILE_BLOCKS.has(name)) {
        if (state !== 'top') {
          diagnostics.push(diag('OG003', 'error', ln, `file block ::${name} opened inside ${state}`));
          addContent(line, false); continue;
        }
        curFile = { name, attrs, body: [], line: ln }; state = 'inFileBlock'; curChunk = null;
        continue;
      }
      if (name === 'node') {
        if (state !== 'top') {
          diagnostics.push(diag('OG004', 'error', ln, `::node opened while ${state}; nodes do not nest`));
          addContent(line, false); continue;
        }
        if (attrs.id === undefined) {
          diagnostics.push(diag('OG005', 'error', ln, '::node without required id attribute'));
        }
        curNode = {
          id: attrs.id !== undefined ? String(attrs.id) : '',
          attrs, blocks: [], implicitBody: [], line: ln, implicit: false,
        };
        state = 'inNode'; curChunk = null;
        continue;
      }
      // content block (core or declared extension)
      if (state !== 'inNode') {
        diagnostics.push(diag('OG006', 'error', ln, `block ::${name} opened outside a node (state=${state})`));
        addContent(line, false); continue;
      }
      curBlock = { name, attrs, body: [], line: ln };
      rawBlock = attrs.raw !== undefined;
      state = 'inBlock';
      continue;
    }

    // A reserved-looking but malformed/non-tag :: line is content per spec
    // (unless reserved name with trailing junk, which matchTagLine flagged
    // only when it otherwise looked like a tag; check that case):
    if (tag && RESERVED.has(tag.name) && tag.malformed) {
      diagnostics.push(diag('OG001', 'error', ln, `malformed tag line (${tag.malformed}): ${line.trim().slice(0, 80)}`));
    }
    addContent(line, false);
  }

  if (state === 'inBlock') {
    diagnostics.push(diag('OG007', 'error', lines.length, `unclosed block ::${curBlock.name} (opened line ${curBlock.line})`));
    if (curNode) { curNode.blocks.push(curBlock); curBlock = null; }
  }
  if (state === 'inNode' && curNode) {
    diagnostics.push(diag('OG008', 'error', lines.length, `unclosed node ${curNode.id} (opened line ${curNode.line})`));
    items.push({ kind: 'node', ref: curNode }); curNode = null;
  }
  if (state === 'inFileBlock' && curFile) {
    diagnostics.push(diag('OG009', 'error', lines.length, `unclosed file block ::${curFile.name}`));
    items.push({ kind: 'fileBlock', ref: curFile }); curFile = null;
  }

  // Materialise nodes in document order, expanding content chunks into
  // implicit nodes (H1/H2 ATX headings outside fences; _preamble first).
  const nodes = [];
  const fileBlocks = [];
  const usedIds = new Set();
  const uniqueImplicitId = (base) => {
    let id = base, n = 2;
    while (usedIds.has(id)) id = `${base}-${n++}`;
    return id;
  };
  for (const n of items.flatMap((i) => (i.kind === 'node' ? [i.ref] : []))) usedIds.add(n.id);

  for (const item of items) {
    if (item.kind === 'fileBlock') { fileBlocks.push(item.ref); continue; }
    if (item.kind === 'node') { nodes.push(item.ref); continue; }
    // content chunk -> implicit nodes
    const segs = [];
    let cur = null;
    for (const { text: l, fenced } of item.lines) {
      const h = !fenced && l.match(/^(#{1,2})\s+(.*?)\s*#*\s*$/);
      if (h) {
        cur = { title: h[2], level: h[1].length, lines: [l] };
        segs.push(cur);
      } else {
        if (!cur) { cur = { title: null, level: 0, lines: [] }; segs.push(cur); }
        cur.lines.push(l);
      }
    }
    for (const seg of segs) {
      if (seg.title === null && seg.lines.every((x) => !x.trim())) continue;
      const id = seg.title === null ? uniqueImplicitId('_preamble') : uniqueImplicitId(slugify(seg.title));
      usedIds.add(id);
      const isStep = seg.lines.some((x) => /^\s*\d+[.)]\s/.test(x));
      nodes.push({
        id,
        attrs: { id, type: isStep ? 'step' : 'concept', title: seg.title || undefined, 'heading-level': seg.level || undefined },
        blocks: [],
        implicitBody: seg.lines.slice(),
        line: 0,
        implicit: true,
      });
    }
  }

  return { fileBlocks, nodes, items, diagnostics, extensions: [...extensions], sourceText: text };
}

const EDGE_RE = /^\s*(->|<-|<>)\[:([A-Za-z0-9_-]+)(?:\s+condition\s*=\s*(?:'([^']*)'|"([^"]*)"))?\]\s+(\S+)\s*$/;

/** Parse one edge line. Returns {arrow,label,condition,targetRaw} or null. */
export function parseEdgeLine(line) {
  const m = String(line).match(EDGE_RE);
  if (!m) return null;
  let condition = m[3] ?? m[4] ?? null;
  return { arrow: m[1], label: m[2], condition, targetRaw: m[5] };
}

/** Split a target into {file|null, id} (workspace form path#id). */
export function splitTarget(raw) {
  const i = raw.lastIndexOf('#');
  if (i > 0) return { file: raw.slice(0, i), id: raw.slice(i + 1) };
  return { file: null, id: raw };
}

/**
 * Normalised arcs declared by a node (including <> expansion).
 * from/to are node identifiers in the node's own document unless a
 * cross-file path#id target was written.
 */
export function nodeArcs(node) {
  const arcs = [];
  for (const block of node.blocks) {
    if (block.name !== 'edges') continue;
    for (const line of block.body) {
      if (!line.trim()) continue;
      const e = parseEdgeLine(line);
      if (!e) continue;
      const t = splitTarget(e.targetRaw);
      const mk = (from, to, fromFile, toFileVal) => arcs.push({
        from, to, fromFile: fromFile ?? null,
        toFile: toFileVal === undefined ? t.file : toFileVal,
        label: e.label, condition: e.condition,
        arrow: e.arrow, declaredIn: node.id, raw: line.trim(),
      });
      if (e.arrow === '->') mk(node.id, t.id);
      else if (e.arrow === '<-') mk(t.id, node.id, t.file, null);
      else { mk(node.id, t.id); mk(t.id, node.id, t.file, null); }
    }
  }
  return arcs;
}

/** All arcs of a document (single-file view). */
export function documentArcs(doc) {
  return doc.nodes.flatMap((n) => nodeArcs(n));
}
