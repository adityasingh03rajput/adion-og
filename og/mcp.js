// og/mcp.js — Model Context Protocol server core (stdio, NDJSON JSON-RPC).
// This is the integration point that makes .og different from Markdown:
// the model calls og_search_index / og_resolve_context instead of a
// whole-file Read, and the server (which holds the files and a fixed
// reader view) enforces scope/facet visibility host-side.

import { searchIndex, resolveContext, rank, readDocument } from './resolver.js';
import { validateDocument, hasErrors } from './validate.js';

export const SERVER_INFO = { name: 'og-resolver', version: '0.3.0' };

const str = { type: 'string' };
const readerProps = {
  role: { type: ['string', 'null'], description: 'Reader role for scope filtering (default: none = only scope=all nodes)' },
  facets: { type: 'object', additionalProperties: str, description: 'Reader context facets, e.g. {"env":"prod"}' },
};

export const TOOLS = [
  {
    name: 'og_list_files',
    description: 'List the .og documents this resolver serves, with node counts. Call this first if you do not know the file names.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'og_search_index',
    description: 'Protocol call 1: return the index rows (id|type|keywords) of the reader view. Choose node ids from these rows, then fetch them with og_resolve_context. Use this instead of reading a whole .og file.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { ...str, description: 'Optional; used only for hinted form marks' },
        form: { type: 'string', enum: ['plain', 'compact', 'hinted', 'full'], default: 'plain' },
        hintCount: { type: 'integer', default: 3 },
        file: { ...str, description: 'Optional: restrict to one served file (path or basename fragment)' },
        ...readerProps,
      },
    },
  },
  {
    name: 'og_resolve_context',
    description: 'Protocol call 2: fetch the given node ids plus their transitive `requires` closure (depth-limited, prerequisites first), honouring role/facet scope. route/tests content is never delivered; warnings and policies always are.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: str, description: 'Node ids from og_search_index (path#id when multiple files are served)' },
        depth: { type: 'integer', default: 3 },
        level: { type: 'string', enum: ['full', 'dense'], default: 'full', description: 'Level for requested nodes' },
        dependencyLevel: { type: 'string', enum: ['full', 'dense'], default: 'full' },
        budget: { type: 'number', description: 'Optional token-estimate budget; nodes are shortened (passages, then dense), never dropped' },
        passages: { type: 'integer', default: 0, description: 'If >0, deliver only that many best-matching paragraphs per requested node' },
        query: { ...str, description: 'Original question; enables conditional edges and passage cutting' },
        file: { ...str, description: 'Optional: restrict to one served file' },
        ...readerProps,
      },
      required: ['ids'],
    },
  },
  {
    name: 'og_rank',
    description: 'BM25 ranking of nodes for a query (no model call). Returns best node ids to pass to og_resolve_context.',
    inputSchema: {
      type: 'object',
      properties: {
        query: str,
        k: { type: 'integer', default: 5 },
        file: str,
        ...readerProps,
      },
      required: ['query'],
    },
  },
  {
    name: 'og_read',
    description: 'Whole-or-selective reading: returns the whole file when the predicted selective share is high (short files), otherwise BM25-selects k nodes and resolves their closure. Budget/passages as in og_resolve_context.',
    inputSchema: {
      type: 'object',
      properties: {
        query: str,
        k: { type: 'integer', default: 3 },
        budget: { type: 'number' },
        passages: { type: 'integer', default: 0 },
        wholeThreshold: { type: 'number', default: 0.85 },
        file: str,
        ...readerProps,
      },
    },
  },
  {
    name: 'og_validate',
    description: 'Validate served .og documents (structure, duplicate ids, dangling edges, index drift).',
    inputSchema: {
      type: 'object',
      properties: { file: str },
    },
  },
];

function readerFrom(args = {}) {
  return { role: args.role ?? null, facets: args.facets || {} };
}

export function selectDocs(docs, file) {
  if (!file) return docs;
  const norm = (s) => String(s).replace(/\\/g, '/').toLowerCase();
  const want = norm(file);
  const picked = docs.filter((d) => norm(d.name) === want || norm(d.name).endsWith('/' + want) || norm(d.name).includes(want));
  return picked.length ? picked : docs;
}

/**
 * Create a request handler. `getDocs` may be an array of {name, doc} or a
 * function returning one (called per request, so disk edits are picked up
 * if the bin loader re-reads files).
 */
export function createMcpHandler(getDocs) {
  const load = () => (typeof getDocs === 'function' ? getDocs() : getDocs);
  const session = new Set();
  const textResult = (text, extra = {}) => ({
    content: [{ type: 'text', text }],
    ...extra,
  });

  async function handle(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const isNotification = msg.id === undefined || msg.id === null;
    if (isNotification) return null; // notifications/initialized etc.
    const id = msg.id;
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const replyErr = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

    try {
      const method = msg.method;
      const params = msg.params || {};
      switch (method) {
        case 'initialize':
          return reply({
            protocolVersion: params.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions: 'For .og files, do NOT read the whole file. Call og_search_index to see node ids, then og_resolve_context with the ids you need (their prerequisites are included automatically).',
          });
        case 'ping':
          return reply({});
        case 'tools/list':
          return reply({ tools: TOOLS });
        case 'tools/call': {
          const name = params.name;
          const args = params.arguments || {};
          const reader = readerFrom(args);
          const allDocs = load();
          const docs = selectDocs(allDocs, args.file);
          const ws = docs.length > 1;
          switch (name) {
            case 'og_list_files': {
              const lines = allDocs.map((d) => `${d.name}\t${d.doc.nodes.length} nodes`);
              return reply(textResult(lines.join('\n') || '(no files served)'));
            }
            case 'og_search_index': {
              const text = searchIndex(docs, reader, {
                query: args.query || '', form: args.form || 'plain',
                hintCount: args.hintCount ?? 3, workspace: ws,
              });
              return reply(textResult(text || '(index empty for this reader)'));
            }
            case 'og_resolve_context': {
              if (!Array.isArray(args.ids) || !args.ids.length) {
                return reply(textResult('Error: ids (array) is required', { isError: true }));
              }
              const res = resolveContext(docs, args.ids, reader, {
                depth: args.depth ?? 3,
                requestedLevel: args.level || 'full',
                dependencyLevel: args.dependencyLevel || 'full',
                budget: args.budget ?? null,
                passages: args.passages ?? 0,
                query: args.query || '',
                workspace: ws,
                session: args.dedup === false ? null : session,
              });
              const header = [
                `resolved: ${res.resolved.join(', ') || '(none)'}`,
                ...(res.missing.length ? [`missing/not visible: ${res.missing.join(', ')}`] : []),
                `tokens~${res.tokens}${res.overBudget ? ' (over budget after shortening)' : ''}`,
                '',
              ].join('\n');
              return reply(textResult(header + res.text, {
                structuredContent: { resolved: res.resolved, missing: res.missing, tokens: res.tokens, levels: res.levels },
              }));
            }
            case 'og_rank': {
              const ranked = rank(docs, args.query || '', reader, { k: args.k ?? 5, workspace: ws });
              const text = ranked.map((r) => `${r.id}\t${r.type}\t${r.score.toFixed(3)}`).join('\n');
              return reply(textResult(text || '(no matches)', { structuredContent: { ranked } }));
            }
            case 'og_read': {
              const res = readDocument(docs, reader, {
                query: args.query || '', k: args.k ?? 3,
                budget: args.budget ?? null, passages: args.passages ?? 0,
                wholeThreshold: args.wholeThreshold ?? 0.85, workspace: ws,
                session: args.dedup === false ? null : session,
              });
              const header = `mode=${res.mode} predictedShare=${res.predictedShare.toFixed(3)}\n\n`;
              return reply(textResult(header + res.text));
            }
            case 'og_validate': {
              const lines = [];
              let bad = false;
              for (const d of docs) {
                const diags = validateDocument(d.doc);
                if (hasErrors(diags)) bad = true;
                for (const x of diags) lines.push(`${d.name}:${x.line || 0} [${x.code}] ${x.level}: ${x.message}`);
                if (!diags.length) lines.push(`${d.name}: ok (${d.doc.nodes.length} nodes)`);
              }
              return reply(textResult(lines.join('\n'), { isError: bad }));
            }
            default:
              return reply(textResult(`Error: unknown tool "${name}"`, { isError: true }));
          }
        }
        default:
          return replyErr(-32601, `Method not found: ${method}`);
      }
    } catch (e) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: String(e?.message || e) } };
    }
  }
  return handle;
}

/** NDJSON loop: lines = async iterable of strings; write = (string) => void. */
export async function runMcp({ getDocs, lines, write }) {
  const handle = createMcpHandler(getDocs);
  for await (const line of lines) {
    const trimmed = String(line).trim();
    if (!trimmed) continue;
    let msg;
    try { msg = JSON.parse(trimmed); }
    catch { continue; }
    const resp = await handle(msg);
    if (resp) write(JSON.stringify(resp) + '\n');
  }
}
