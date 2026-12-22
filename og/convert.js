// og/convert.js — Multi-extension -> ObjectGraph (.og) converters.
// Converts .md/.markdown (via transpileMarkdown), .js/.mjs/.cjs/.ts/.tsx/.jsx,
// .py, .json, .yaml/.yml, and generic text files into valid .og documents
// with ::dense keywords, ::code blocks, ::summary docstrings, and ::edges.

import { slugify, parseOg } from './parser.js';
import { estimateTokens } from './model.js';
import { tokenize } from './bm25.js';
import { serializeOg, transpileMarkdown } from './transpile.js';
import { extractDocx, extractXlsx, extractPdf } from './binary-extract.js';

const CODE_EXTS = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'jsx',
  '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx',
};

export function detectFormat(filename = '', explicitFormat = '') {
  const raw = (explicitFormat || '').trim().toLowerCase().replace(/^\./, '');
  if (raw) {
    if (raw === 'md' || raw === 'markdown') return 'markdown';
    if (raw in CODE_EXTS || ['js', 'ts', 'jsx', 'tsx', 'mjs', 'cjs'].includes(raw)) return 'jsts';
    if (raw === 'py' || raw === 'python') return 'python';
    if (raw === 'json') return 'json';
    if (raw === 'yaml' || raw === 'yml') return 'yaml';
    if (raw === 'docx') return 'docx';
    if (raw === 'xlsx') return 'xlsx';
    if (raw === 'pdf') return 'pdf';
    return 'text';
  }
  const m = String(filename).toLowerCase().match(/(\.[a-z0-9]+)$/);
  const ext = m ? m[1] : '';
  if (!ext || ext === '.md' || ext === '.markdown') return 'markdown';
  if (ext in CODE_EXTS) return 'jsts';
  if (ext === '.py') return 'python';
  if (ext === '.json') return 'json';
  if (ext === '.yaml' || ext === '.yml') return 'yaml';
  if (ext === '.docx') return 'docx';
  if (ext === '.xlsx') return 'xlsx';
  if (ext === '.pdf') return 'pdf';
  return 'text';
}

function codeLangFor(filename = '', explicitFormat = '') {
  const f = (explicitFormat || '').trim().toLowerCase().replace(/^\./, '');
  if (f) return f;
  const m = String(filename).toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : 'text';
}

function uniqueId(base, used) {
  let id = slugify(base) || 'section';
  if (!used.has(id)) { used.add(id); return id; }
  let n = 2;
  while (used.has(`${id}-${n}`)) n++;
  id = `${id}-${n}`;
  used.add(id);
  return id;
}

function denseKeywords(text, title = '', maxTerms = 8) {
  const counts = new Map();
  for (const t of tokenize(text)) counts.set(t, (counts.get(t) || 0) + 1);
  for (const t of tokenize(title)) counts.set(t, (counts.get(t) || 0) + 3);
  return [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1))
    .slice(0, maxTerms)
    .map(([t]) => t);
}

function buildNode({ id, type = 'concept', title, summary, code, lang, extraKeywords = [] }) {
  const blocks = [];
  const kw = [...new Set([...extraKeywords.map((k) => k.toLowerCase()), ...denseKeywords(code, title)])].slice(0, 10);
  if (kw.length) blocks.push({ name: 'dense', attrs: {}, body: [kw.join('|')] });
  if (summary) blocks.push({ name: 'summary', attrs: {}, body: summary.split('\n') });
  const codeAttrs = lang ? { lang } : {};
  blocks.push({ name: 'code', attrs: codeAttrs, body: code.split('\n') });
  const attrs = { id, type };
  if (title) attrs.title = title;
  return { id, attrs, blocks, implicitBody: [], line: 0, implicit: false };
}

function addSymbolEdges(nodes, symbolMap) {
  const symbols = [...symbolMap.keys()];
  if (symbols.length < 2) return;
  for (const node of nodes) {
    const codeBlock = node.blocks.find((b) => b.name === 'code');
    if (!codeBlock) continue;
    const body = codeBlock.body.join('\n');
    const deps = [];
    for (const sym of symbols) {
      const targetId = symbolMap.get(sym);
      if (targetId === node.id) continue;
      const re = new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
      if (re.test(body)) deps.push(targetId);
    }
    if (deps.length) {
      const uniq = [...new Set(deps)];
      node.blocks.push({
        name: 'edges',
        attrs: {},
        body: uniq.map((d) => `  ->[:requires] ${d}`),
      });
    }
  }
}

function finalizeDoc(nodes, fileBlocks = []) {
  const doc = { fileBlocks, nodes, diagnostics: [] };
  const ogText = serializeOg(doc);
  const parsed = parseOg(ogText);
  return { ogText, doc: parsed, diagnostics: parsed.diagnostics };
}

// ---------------------------------------------------------------------------
// JS / TS converter
// ---------------------------------------------------------------------------

function countBracesOutsideStrings(line) {
  let delta = 0;
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') delta++;
    else if (ch === '}') delta--;
  }
  return delta;
}

function cleanCommentBlock(lines) {
  return lines
    .map((l) => l.trim().replace(/^\/\*\*?/, '').replace(/\*\/$/, '').replace(/^\*\s?/, '').replace(/^\/\/\s?/, '').trim())
    .filter(Boolean)
    .join('\n');
}

export function transpileJsTs(text, opts = {}) {
  const lang = codeLangFor(opts.filename || 'file.js', opts.format);
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const used = new Set();
  const nodes = [];
  const symbolMap = new Map();
  const importLines = [];
  const miscLines = [];

  const declRe = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|interface\s+([A-Za-z_$][\w$]*)|type\s+([A-Za-z_$][\w$]*)\s*=|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b)/;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // Collect leading JSDoc / // comments immediately preceding a declaration
    if (/^\s*(\/\*\*?|\/\/)/.test(line)) {
      const commentStart = i;
      if (/^\s*\/\*/.test(line)) {
        while (i < lines.length && !lines[i].includes('*/')) i++;
        if (i < lines.length) i++;
      } else {
        while (i < lines.length && /^\s*\/\//.test(lines[i])) i++;
      }
      const next = lines[i] ?? '';
      const dm = next.match(declRe);
      if (dm) {
        const sym = dm[1] || dm[2] || dm[3] || dm[4] || dm[5] || dm[6];
        const summary = cleanCommentBlock(lines.slice(commentStart, i));
        const start = i;
        let depth = countBracesOutsideStrings(lines[i]);
        let seenBrace = depth > 0 || lines[i].includes('{');
        i++;
        while (i < lines.length && (seenBrace ? depth > 0 : !lines[i - 1].trim().endsWith(';'))) {
          const d = countBracesOutsideStrings(lines[i]);
          if (lines[i].includes('{')) seenBrace = true;
          depth += d;
          i++;
          if (seenBrace && depth <= 0) break;
        }
        const id = uniqueId(sym, used);
        symbolMap.set(sym, id);
        nodes.push(buildNode({
          id,
          type: 'concept',
          title: sym,
          summary,
          code: lines.slice(start, i).join('\n'),
          lang,
          extraKeywords: [sym],
        }));
        continue;
      }
      miscLines.push(...lines.slice(commentStart, i));
      continue;
    }

    if (/^\s*import\b/.test(line)) {
      const start = i;
      while (i < lines.length && !lines[i].includes(';') && !/from\s+['"]/.test(lines[i])) i++;
      if (i < lines.length) i++;
      importLines.push(...lines.slice(start, i));
      continue;
    }

    const dm = line.match(declRe);
    if (dm) {
      const sym = dm[1] || dm[2] || dm[3] || dm[4] || dm[5] || dm[6];
      const start = i;
      let depth = countBracesOutsideStrings(lines[i]);
      let seenBrace = depth > 0 || lines[i].includes('{');
      i++;
      while (i < lines.length && (seenBrace ? depth > 0 : !lines[i - 1].trim().endsWith(';'))) {
        const d = countBracesOutsideStrings(lines[i]);
        if (lines[i].includes('{')) seenBrace = true;
        depth += d;
        i++;
        if (seenBrace && depth <= 0) break;
      }
      const id = uniqueId(sym, used);
      symbolMap.set(sym, id);
      nodes.push(buildNode({
        id,
        type: 'concept',
        title: sym,
        code: lines.slice(start, i).join('\n'),
        lang,
        extraKeywords: [sym],
      }));
      continue;
    }

    miscLines.push(line);
    i++;
  }

  const finalNodes = [];
  if (importLines.some((l) => l.trim())) {
    finalNodes.push(buildNode({
      id: uniqueId('module-imports', used),
      type: 'meta',
      title: 'Module imports',
      code: importLines.join('\n').trim(),
      lang,
      extraKeywords: ['imports', 'dependencies'],
    }));
  }
  finalNodes.push(...nodes);
  if (miscLines.some((l) => l.trim())) {
    finalNodes.push(buildNode({
      id: uniqueId('module-top-level', used),
      type: 'concept',
      title: 'Top-level statements',
      code: miscLines.join('\n').trim(),
      lang,
    }));
  }
  if (!finalNodes.length) {
    finalNodes.push(buildNode({ id: 'empty-file', type: 'meta', title: 'Empty file', code: '', lang }));
  }
  addSymbolEdges(finalNodes, symbolMap);
  return { ...finalizeDoc(finalNodes), format: lang };
}

// ---------------------------------------------------------------------------
// Python converter
// ---------------------------------------------------------------------------

export function transpilePython(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const used = new Set();
  const nodes = [];
  const symbolMap = new Map();
  const importLines = [];
  const miscLines = [];

  const defRe = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)\b/;
  let i = 0;
  let pendingDecorators = [];
  while (i < lines.length) {
    const line = lines[i];
    if (/^(?:import|from)\s+/.test(line)) {
      if (pendingDecorators.length) { miscLines.push(...pendingDecorators); pendingDecorators = []; }
      importLines.push(line);
      i++;
      continue;
    }
    if (/^@[A-Za-z_]/.test(line)) {
      pendingDecorators.push(line);
      i++;
      continue;
    }
    const dm = line.match(defRe);
    if (dm) {
      const sym = dm[1];
      const start = i;
      i++;
      while (i < lines.length && (lines[i].trim() === '' || /^\s+/.test(lines[i]))) i++;
      while (i > start + 1 && lines[i - 1].trim() === '') i--;
      const bodyLines = [...pendingDecorators, ...lines.slice(start, i)];
      pendingDecorators = [];
      let summary = '';
      const docMatch = lines.slice(start + 1, i).join('\n').match(/^\s+(?:"""([\s\S]*?)"""|'''([\s\S]*?)''')/);
      if (docMatch) summary = (docMatch[1] ?? docMatch[2]).trim();
      const id = uniqueId(sym, used);
      symbolMap.set(sym, id);
      nodes.push(buildNode({
        id,
        type: 'concept',
        title: sym,
        summary,
        code: bodyLines.join('\n'),
        lang: 'python',
        extraKeywords: [sym],
      }));
      continue;
    }
    if (pendingDecorators.length && line.trim() !== '') {
      miscLines.push(...pendingDecorators);
      pendingDecorators = [];
    }
    miscLines.push(line);
    i++;
  }
  if (pendingDecorators.length) miscLines.push(...pendingDecorators);

  const finalNodes = [];
  if (importLines.length) {
    finalNodes.push(buildNode({
      id: uniqueId('module-imports', used),
      type: 'meta',
      title: 'Python imports',
      code: importLines.join('\n'),
      lang: 'python',
      extraKeywords: ['imports'],
    }));
  }
  finalNodes.push(...nodes);
  if (miscLines.some((l) => l.trim())) {
    finalNodes.push(buildNode({
      id: uniqueId('module-top-level', used),
      type: 'concept',
      title: 'Top-level statements',
      code: miscLines.join('\n').trim(),
      lang: 'python',
    }));
  }
  if (!finalNodes.length) {
    finalNodes.push(buildNode({ id: 'empty-file', type: 'meta', title: 'Empty file', code: '', lang: 'python' }));
  }
  addSymbolEdges(finalNodes, symbolMap);
  return { ...finalizeDoc(finalNodes), format: 'python' };
}

// ---------------------------------------------------------------------------
// JSON & YAML converters
// ---------------------------------------------------------------------------

export function transpileJson(text) {
  const used = new Set();
  const nodes = [];
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const entries = Object.entries(parsed);
      if (!entries.length) {
        nodes.push(buildNode({ id: 'root', type: 'meta', title: 'Empty JSON object', code: '{}', lang: 'json' }));
      } else {
        for (const [k, v] of entries) {
          const id = uniqueId(k, used);
          const snippet = JSON.stringify({ [k]: v }, null, 2);
          nodes.push(buildNode({
            id,
            type: 'concept',
            title: k,
            code: snippet,
            lang: 'json',
            extraKeywords: [k],
          }));
        }
      }
      return { ...finalizeDoc(nodes), format: 'json' };
    }
  } catch {
    // Fall through to raw JSON node
  }
  nodes.push(buildNode({ id: 'root', type: 'concept', title: 'JSON document', code: String(text).trim(), lang: 'json' }));
  return { ...finalizeDoc(nodes), format: 'json' };
}

export function transpileYaml(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const used = new Set();
  const nodes = [];
  let curKey = null;
  let curLines = [];

  const flush = () => {
    if (!curLines.some((l) => l.trim())) return;
    const title = curKey || 'preamble';
    const id = uniqueId(curKey ? curKey : '_preamble', used);
    nodes.push(buildNode({
      id,
      type: curKey ? 'concept' : 'meta',
      title,
      code: curLines.join('\n').trimEnd(),
      lang: 'yaml',
      extraKeywords: curKey ? [curKey] : [],
    }));
  };

  for (const line of lines) {
    const km = line.match(/^([A-Za-z0-9_.-]+)\s*:(?:\s|$)/);
    if (km) {
      flush();
      curKey = km[1];
      curLines = [line];
    } else {
      curLines.push(line);
    }
  }
  flush();
  if (!nodes.length) {
    nodes.push(buildNode({ id: 'root', type: 'meta', title: 'Empty YAML', code: '', lang: 'yaml' }));
  }
  return { ...finalizeDoc(nodes), format: 'yaml' };
}

// ---------------------------------------------------------------------------
// Generic text fallback converter
// ---------------------------------------------------------------------------

export function transpileText(text, opts = {}) {
  const maxNodeTokens = opts.maxNodeTokens || 600;
  const lang = codeLangFor(opts.filename || 'file.txt', opts.format);
  const paras = String(text).replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const used = new Set();
  const nodes = [];
  let buf = [];
  let idx = 1;

  const flush = () => {
    const body = buf.join('\n\n').trim();
    if (!body) return;
    const id = uniqueId(`section-${idx++}`, used);
    nodes.push(buildNode({ id, type: 'concept', title: `Section ${idx - 1}`, code: body, lang }));
    buf = [];
  };

  for (const p of paras) {
    if (!p.trim()) continue;
    const candidate = [...buf, p].join('\n\n');
    if (buf.length && estimateTokens(candidate) > maxNodeTokens) flush();
    buf.push(p);
  }
  flush();
  if (!nodes.length) {
    nodes.push(buildNode({ id: 'empty-file', type: 'meta', title: 'Empty file', code: '', lang }));
  }
  return { ...finalizeDoc(nodes), format: lang };
}

// ---------------------------------------------------------------------------
// Word (.docx), Excel (.xlsx), PDF (.pdf) converters
// ---------------------------------------------------------------------------

export function transpileDocx(buf, opts = {}) {
  const { markdown } = extractDocx(buf);
  const res = transpileMarkdown(markdown || '_(empty Word document)_', opts);
  return { ...res, format: 'docx' };
}

export function transpileXlsx(buf) {
  const { sheets } = extractXlsx(buf);
  const used = new Set();
  const nodes = [];

  for (const sheet of sheets) {
    const id = uniqueId(sheet.name, used);
    const blocks = [];
    const headerRow = sheet.rows[0] || [];
    const kw = [...new Set([...tokenize(sheet.name), ...headerRow.flatMap((c) => tokenize(c))])].slice(0, 10);
    if (kw.length) blocks.push({ name: 'dense', attrs: {}, body: [kw.join('|')] });

    if (sheet.rows.length) {
      const cols = Math.max(...sheet.rows.map((r) => r.length));
      const pad = (r) => Array.from({ length: cols }, (_, i) => String(r[i] ?? '').replace(/\|/g, '\\|'));
      const hdr = pad(sheet.rows[0]);
      const sep = hdr.map(() => '---');
      const tableLines = [hdr, sep, ...sheet.rows.slice(1).map(pad)].map((r) => `| ${r.join(' | ')} |`);
      blocks.push({ name: 'table', attrs: {}, body: tableLines });
    } else {
      blocks.push({ name: 'full', attrs: {}, body: ['_(empty sheet)_'] });
    }
    nodes.push({ id, attrs: { id, type: 'concept', title: sheet.name }, blocks, implicitBody: [], line: 0, implicit: false });
  }

  return { ...finalizeDoc(nodes), format: 'xlsx' };
}

export function transpilePdf(buf, opts = {}) {
  const { pages, warnings } = extractPdf(buf);
  const maxNodeTokens = opts.maxNodeTokens || 600;
  const used = new Set();
  const nodes = [];

  if (warnings.length) {
    nodes.push({
      id: uniqueId('pdf-notice', used),
      attrs: { id: 'pdf-notice', type: 'warning', title: 'PDF extraction notice' },
      blocks: [
        { name: 'dense', attrs: {}, body: ['pdf|warning|extraction'] },
        { name: 'warning', attrs: {}, body: warnings },
      ],
      implicitBody: [], line: 0, implicit: false,
    });
  }

  pages.forEach((pageText, idx) => {
    const paras = pageText.split(/\n{2,}/).filter((p) => p.trim());
    let bufParas = [];
    let part = 1;
    const flush = (multi) => {
      const body = bufParas.join('\n\n').trim();
      if (!body) return;
      const baseTitle = multi ? `Page ${idx + 1} (part ${part++})` : `Page ${idx + 1}`;
      const id = uniqueId(baseTitle, used);
      const kw = denseKeywords(body, baseTitle);
      const blocks = [];
      if (kw.length) blocks.push({ name: 'dense', attrs: {}, body: [kw.join('|')] });
      blocks.push({ name: 'full', attrs: {}, body: body.split('\n') });
      nodes.push({ id, attrs: { id, type: 'concept', title: baseTitle }, blocks, implicitBody: [], line: 0, implicit: false });
      bufParas = [];
    };
    let split = false;
    for (const p of paras) {
      if (bufParas.length && estimateTokens([...bufParas, p].join('\n\n')) > maxNodeTokens) {
        split = true;
        flush(true);
      }
      bufParas.push(p);
    }
    flush(split);
  });

  if (!nodes.length) {
    nodes.push(buildNode({ id: 'empty-pdf', type: 'meta', title: 'Empty PDF', code: '', lang: 'pdf' }));
  }
  return { ...finalizeDoc(nodes), format: 'pdf' };
}

/**
 * Convert any supported file into .og based on filename extension or explicit format.
 * Returns { ogText, doc, format, fidelity?, diagnostics }.
 */
export function transpileFile(textOrBuf, opts = {}) {
  const fmt = detectFormat(opts.filename, opts.format);
  if (fmt === 'docx') return transpileDocx(textOrBuf, opts);
  if (fmt === 'xlsx') return transpileXlsx(textOrBuf);
  if (fmt === 'pdf') return transpilePdf(textOrBuf, opts);
  const text = Buffer.isBuffer(textOrBuf) ? textOrBuf.toString('utf8') : textOrBuf;
  if (fmt === 'markdown') {
    const res = transpileMarkdown(text, opts);
    return { ...res, format: 'markdown' };
  }
  if (fmt === 'jsts') return transpileJsTs(text, opts);
  if (fmt === 'python') return transpilePython(text, opts);
  if (fmt === 'json') return transpileJson(text);
  if (fmt === 'yaml') return transpileYaml(text);
  return transpileText(text, opts);
}
