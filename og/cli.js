// og/cli.js — command line interface. Pure-ish core (runCli takes an io
// object) so it can be unit-tested without touching disk; bin/og.js wires
// it to node:fs and process stdio.

import { parseOg } from './parser.js';
import { estimateTokens } from './model.js';
import { searchIndex, resolveContext, rank, readDocument } from './resolver.js';
import { transpileMarkdown, renderMarkdown, formatOg } from './transpile.js';
import { transpileFile, detectFormat } from './convert.js';
import { validateDocument, hasErrors } from './validate.js';
import { initProject } from './init.js';

export const USAGE = `og — ObjectGraph (.og) converter, resolver and validator

Usage:
  og validate <file.og...>                  check structure, ids, edges, index
  og index <file.og...> [--form plain|compact|hinted|full] [--query Q]
                      [--role R] [--facet k=v]...     print index rows (protocol call 1)
  og resolve <file.og...> <id...>           print nodes + requires closure (call 2)
                      [--depth N] [--level full|dense] [--dep-level full|dense]
                      [--budget TOKENS] [--passages N] [--query Q]
                      [--role R] [--facet k=v]...
  og rank <file.og...> <query words...> [--k N] [--role R] [--facet k=v]...
                                            BM25 ranking, no model call
  og read <file.og...> [--query Q] [--k N] [--budget TOKENS] [--passages N]
                      [--whole-threshold 0..1] [--role R] [--facet k=v]...
                                            whole-or-selective reading
  og transpile <in.file> [--out file.og] [--format ext] [--max-node-tokens N]
                                            convert md/js/ts/py/json/yaml/docx/xlsx/pdf/txt -> .og
  og render <file.og...>                    .og -> plain Markdown
  og fmt <file.og>                          regenerate ::index in place
  og stats <file.og...> [--json]            node/block/edge counts
  og init [dir] [--mcp-target .] [--no-mcp] [--no-agents] [--no-hook]
                                            configure MCP, AGENTS.md, and Read hook
  og mcp <file-or-dir...>                   start the MCP resolver server (stdio)
  og hook                                   run the PreToolUse Read interceptor

Options may appear before or after files. --facet may be repeated.
`;
function parseArgs(argv) {
  const pos = [];
  const opts = { facet: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    const val = eq > 0 ? a.slice(eq + 1) : (i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : true);
    if (key === 'facet') opts.facet.push(val);
    else opts[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = val;
  }
  return { pos, opts };
}

function readerFrom(opts) {
  const facets = {};
  for (const f of opts.facet || []) {
    const s = String(f); const eq = s.indexOf('=');
    if (eq > 0) facets[s.slice(0, eq)] = s.slice(eq + 1);
  }
  return { role: opts.role || null, facets };
}

const num = (v, dflt) => (v === undefined ? dflt : Number(v));

export async function runCli(argv, io) {
  const out = (s) => io.stdout(s.endsWith('\n') || s === '' ? s : s + '\n');
  const err = (s) => io.stderr(s.endsWith('\n') ? s : s + '\n');
  try {
    const [cmd, ...rest] = argv;
    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { await io.stdout(USAGE); return cmd ? 0 : 2; }
    const { pos, opts } = parseArgs(rest);
    const reader = readerFrom(opts);

    const loadDocs = async (files) => {
      const docs = [];
      for (const f of files) docs.push({ name: f, doc: parseOg(await io.readFile(f)) });
      return docs;
    };
    const needFiles = () => {
      if (!pos.length) throw new Error(`og ${cmd}: missing file argument`);
    };

    switch (cmd) {
      case 'validate': {
        needFiles();
        let bad = false;
        for (const f of pos) {
          const doc = parseOg(await io.readFile(f));
          const diags = validateDocument(doc);
          for (const d of diags) {
            await io.stderr(`${f}:${d.line || 0} [${d.code}] ${d.level}: ${d.message}\n`);
          }
          if (hasErrors(diags)) bad = true;
          else await io.stderr(`${f}: ok (${doc.nodes.length} nodes, ${diags.length} warning(s))\n`);
        }
        return bad ? 1 : 0;
      }
      case 'index': {
        needFiles();
        const docs = await loadDocs(pos);
        const text = searchIndex(docs, reader, {
          form: opts.form || 'plain', query: opts.query || '', workspace: docs.length > 1,
        });
        await out(text);
        return 0;
      }
      case 'resolve': {
        if (pos.length < 2) throw new Error('og resolve: usage: og resolve <file.og...> <id...>');
        // heuristics: arguments ending in .og are files; the rest are ids.
        const files = pos.filter((p) => /\.og$/i.test(p));
        const ids = pos.filter((p) => !/\.og$/i.test(p));
        if (!files.length || !ids.length) throw new Error('og resolve: need at least one .og file and one node id');
        const docs = await loadDocs(files);
        const res = resolveContext(docs, ids, reader, {
          depth: num(opts.depth, 3),
          requestedLevel: opts.level || 'full',
          dependencyLevel: opts.depLevel || 'full',
          budget: opts.budget !== undefined ? num(opts.budget) : null,
          passages: num(opts.passages, 0),
          query: opts.query || '',
          workspace: docs.length > 1,
        });
        await out(res.text);
        for (const m of res.missing) await err(`warning: identifier not visible/found: ${m}\n`);
        if (res.overBudget) await err('warning: result still exceeds budget after all shortening steps\n');
        return res.resolved.length ? 0 : 1;
      }
      case 'rank': {
        if (pos.length < 2) throw new Error('og rank: usage: og rank <file.og...> <query words...>');
        const files = pos.filter((p) => /\.og$/i.test(p));
        const words = pos.filter((p) => !/\.og$/i.test(p));
        const docs = await loadDocs(files);
        const ranked = rank(docs, words.join(' '), reader, { k: num(opts.k, 5), workspace: docs.length > 1 });
        await out(ranked.map((r) => `${r.id}\t${r.type}\t${r.score.toFixed(3)}`).join('\n'));
        return 0;
      }
      case 'read': {
        needFiles();
        const docs = await loadDocs(pos);
        const res = readDocument(docs, reader, {
          query: opts.query || '',
          k: num(opts.k, 3),
          budget: opts.budget !== undefined ? num(opts.budget) : null,
          passages: num(opts.passages, 0),
          wholeThreshold: num(opts.wholeThreshold, 0.85),
          depth: num(opts.depth, 3),
          workspace: docs.length > 1,
        });
        await out(res.text);
        await err(`og read: mode=${res.mode} predictedShare=${res.predictedShare.toFixed(3)} tokens~${res.tokens}\n`);
        return 0;
      }
      case 'transpile': {
        needFiles();
        const fmt = detectFormat(pos[0], opts.format || '');
        const isBinary = fmt === 'docx' || fmt === 'xlsx' || fmt === 'pdf';
        const input = isBinary && io.readFileBuffer
          ? await io.readFileBuffer(pos[0])
          : await io.readFile(pos[0]);
        const res = transpileFile(input, {
          filename: pos[0],
          format: opts.format || '',
          maxNodeTokens: num(opts.maxNodeTokens, 600),
        });
        if (opts.out) await io.writeFile(opts.out, res.ogText);
        else await io.stdout(res.ogText.endsWith('\n') ? res.ogText : res.ogText + '\n');
        if (res.fidelity) {
          await io.stderr(`og transpile: fidelity phi=${res.fidelity.phi.toFixed(3)} exact=${res.fidelity.exact} lost=${res.fidelity.lost} added=${res.fidelity.added}\n`);
          return res.fidelity.phi >= 0.95 ? 0 : 1;
        }
        await io.stderr(`og transpile: format=${res.format} nodes=${res.doc.nodes.length}\n`);
        return 0;
      }
      case 'render': {
        needFiles();
        const docs = await loadDocs(pos);
        await out(docs.map((d) => renderMarkdown(d.doc).trimEnd()).join('\n\n'));
        return 0;
      }
      case 'fmt': {
        needFiles();
        for (const f of pos) {
          const { text, diagnostics } = formatOg(await io.readFile(f));
          await io.writeFile(f, text);
          for (const d of diagnostics) await io.stderr(`${f}:${d.line || 0} [${d.code}] ${d.level}: ${d.message}\n`);
        }
        return 0;
      }
      case 'stats': {
        needFiles();
        const docs = await loadDocs(pos);
        const rows = docs.map(({ name, doc }) => {
          const blocks = {};
          let edges = 0;
          for (const n of doc.nodes) {
            for (const b of n.blocks) {
              blocks[b.name] = (blocks[b.name] || 0) + 1;
              if (b.name === 'edges') edges += b.body.filter((l) => l.trim()).length;
            }
          }
          return {
            file: name, nodes: doc.nodes.length, blocks, nodeEdges: edges,
            diagnostics: doc.diagnostics.length,
            tokensApprox: estimateTokens(doc.sourceText || ''),
          };
        });
        if (opts.json) await io.stdout(JSON.stringify(rows.length === 1 ? rows[0] : rows, null, 2) + '\n');
        else for (const r of rows) {
          await io.stdout(`${r.file}: ${r.nodes} nodes, ${r.nodeEdges} edge lines, ~${r.tokensApprox} tokens, blocks=${JSON.stringify(r.blocks)}\n`);
        }
        return 0;
      }
      case 'init': {
        const res = await initProject({
          dir: pos[0] || '.',
          mcpTarget: opts.mcpTarget || '.',
          mcp: opts.noMcp !== true,
          agents: opts.noAgents !== true,
          hook: opts.noHook !== true,
        }, io);
        for (const a of res.actions) await out(`adion-og init: ${a}`);
        return 0;
      }
      case 'mcp': {
        await io.stderr('og mcp must be started via bin/og-mcp.js (needs process stdio)\n');
        return 2;
      }
      case 'hook': {
        await io.stderr('og hook must be started via bin/og.js or hooks/read-interceptor.js (needs process stdin)\n');
        return 2;
      }
      default:
        await io.stderr(`og: unknown command "${cmd}"\n\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    await io.stderr(`og: ${e.message}\n`);
    return 1;
  }
}
