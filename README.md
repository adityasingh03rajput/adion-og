# adion-og (`.OG` Converter + Resolver)

Convert Markdown to [ObjectGraph](https://arxiv.org/abs/2604.27820) (`.og`)
files — and, more importantly, **resolve** them, so an agent reads only the
nodes it needs instead of the whole file.

Zero dependencies. Node ≥ 18, ES modules.

## The point: a file format alone changes nothing

The paper behind `.og` (Dubey, *".OG: A Native File Format for the Agentic
Era"*, arXiv:2604.27820) adds typed nodes, edges, role scopes and an index to
Markdown, plus a two-call protocol: `search_index` → `resolve_context`.
But if your harness reads files with a blind whole-file **Read** tool, the
model still receives every token — the format is inert.

This repo exists to put the resolver **in the reading path**. There are
three integration points, in descending order of leverage:

```
model ──► MCP tools ──► og-mcp server ──► resolver ──► *.og files
model ──► `og read/resolve` CLI ────────► resolver ──► *.og files
model ──► Read ──► hook rewrites result ─► resolver ──► *.og files
```

1. **MCP server** (`bin/og-mcp.js`) — the model calls `og_search_index` /
   `og_resolve_context` as tools instead of Read. The server holds the
   files and the reader view, so scope/facet filtering is enforced
   host-side and the model cannot widen its own view.
2. **CLI** (`bin/og.js») — sanction the `og read` / `og resolve` commands
   as *the* way to read `.og` files (e.g. in your `AGENTS.md` / system
   prompt, or a shell-command allowlist). `og rank` gives BM25 selection
   with no model call at all.
3. **Read hook** (`hooks/read-interceptor.js`) — a PreToolUse-style shim
   that rewrites Read results for `.og` files: bare reads get the index
   only; reads with a query get the ranked closure.

Honest expectation-setting (from the paper's own benchmark): selective
reading trades accuracy for tokens (93.9% @ 59% of file vs 97.2% whole-file
in their test), does **not** beat BM25 at equal budget, and only pays off
on longer files (load files under ~1,200 tokens whole). What you gain is
cheaper long-document reading at equal accuracy, dependency-aware delivery
(`requires` closures, prerequisites first), role/facet views enforced by
the host, `::policy`/`::warning` blocks that survive every budget, and
cross-file workspaces with constant cost per question. This repo
implements those guarantees; it does not oversell them.

## Quick start

### One-command setup (any project, from GitHub)
```bash
npm install -g github:adityasingh03rajput/adion-og
adion-og init
```
Or run directly without global install:
```bash
npx -y github:adityasingh03rajput/adion-og init
```
Configures `.mcp.json` (`adion-og-mcp`, which serves `.og` files and converts `.md`, `.js/.ts`, `.py`, `.json`, `.yaml`, `.docx`, `.xlsx`, `.pdf`, `.txt` on the fly), `AGENTS.md`, and `.claude/settings.local.json` (`PreToolUse` `Read` hook).

### CLI examples

```bash
npm test                                   # node --test suite
node bin/og.js validate examples/objectgraph-guide.og
node bin/og.js transpile examples/sample.md --out examples/sample.og
node bin/og.js index examples/sample.og
node bin/og.js resolve examples/sample.og installation
node bin/og.js rank examples/sample.og "port conflict logs"
node bin/og.js read examples/sample.og --query "which port does it use" --budget 800
node bin/og.js render examples/sample.og   # back to plain Markdown
```

Or install as a CLI: `npm link` (binaries `og` and `og-mcp`), or run via
`npx` from a published copy. `chmod +x bin/*.js` if you clone without npm.

### MCP setup

Point your MCP-capable client at the server (see `examples/mcp.json`):

```json
{
  "mcpServers": {
    "og-resolver": {
      "command": "node",
      "args": ["/path/to/og-converter-repo/bin/og-mcp.js", "/path/to/your/docs"]
    }
  }
}
```

Tools served: `og_list_files`, `og_search_index`, `og_resolve_context`,
`og_rank`, `og_read`, `og_validate`. Files are re-read on each call, so
edits on disk are picked up without restarting the server. Also include
an instruction in your system prompt / `AGENTS.md`, e.g.:

> For `.og` files, do not Read the whole file. Call `og_search_index`
> first, then `og_resolve_context` with the node ids you need.

### Read hook

```bash
echo '{"tool_name":"Read","tool_input":{"file_path":"docs/runbook.og"}}' \
  | node hooks/read-interceptor.js
# → {"action":"rewrite","tool":"og_search_index","content":"<index rows> ..."}
```

Payloads may carry `query`, `ids`, `k`, `budget`, `passages`, `role`,
`facets`. `toClaudeCodeHook()` in the same file shows one adaptation to a
PreToolUse `additionalContext` shape — check your harness's hook schema
and adapt the output envelope; the resolver logic (`transformPayload`)
is harness-agnostic.

## Commands

| Command | What it does |
|---|---|
| `og validate <f.og...>` | Structure, duplicate-id visibility, dangling edges, index drift (exit 1 on errors) |
| `og index <f.og...>` | Protocol call 1: index rows. `--form plain\|compact\|hinted\|full`, `--query`, `--role`, `--facet k=v` |
| `og resolve <f.og> <id...>` | Protocol call 2: nodes + `requires` closure, prerequisites first. `--depth` (default 3), `--level/--dep-level full\|dense`, `--budget`, `--passages`, `--query` |
| `og rank <f.og> <words...>` | BM25 ranking over nodes (incl. never-delivered `::route` text), no model call |
| `og read <f.og>` | Whole-or-selective reading by predicted share (`--whole-threshold`, default 0.85) |
| `og transpile <in.md> [--out f.og]` | Markdown → `.og`: H1/H2 nodes (split past `--max-node-tokens`, default 600), block typing, TF-IDF `::dense`, `contains` edges, regenerated index. Fidelity φ reported on stderr; exit 1 if φ < 0.95 |
| `og render <f.og>` | `.og` → plain Markdown |
| `og fmt <f.og>` | Canonical re-serialisation with regenerated `::index` |
| `og stats <f.og> [--json]` | Node/block/edge counts, approximate tokens |
| `og mcp <file-or-dir...>` | Start the MCP resolver server on stdio |

## Library API

```js
import * as og from './og/index.js';

const doc = og.parseOg(text);                       // Appendix-A parser
og.validateDocument(doc);                           // diagnostics [{code,level,line,message}]
og.searchIndex(doc, { role: 'worker', facets: { env: 'prod' } }, { form: 'hinted', query: 'deploy' });
og.resolveContext(doc, ['delivery-and-budgets'], {}, { depth: 3, budget: 2000, passages: 2, query: '...' });
og.rank(doc, 'token budget');                       // BM25, k1=1.2 b=0.75
og.readDocument(doc, {}, { query: '...', k: 3 });   // whole-or-selective
const { ogText, fidelity } = og.transpileMarkdown(mdText);
og.renderMarkdown(doc); og.formatOg(text); og.serializeOg(doc);
const handler = og.createMcpHandler([{ name: 'docs/runbook.og', doc }]);
```

Multi-file workspaces: pass `[{name, doc}, ...]` anywhere a single doc is
accepted; ids become `path#id`, and `requires` edges may target `path#id`
in another file.

## Design decisions where the paper leaves room

Implemented faithfully where the paper specifies (grammar, 22 reserved
names, delivery levels, closure guarantees, BM25 parameters, fidelity
formula). Explicitly our choices, documented so you can diff against the
spec:

- `scope` accepts comma/whitespace-separated role lists.
- Protocol **plain** index rows are `id|type|keywords` (§3.5); the stored
  `::index` block uses the 5-column grammar form
  `id|type|scope|confidence|keywords`. Both implemented (`--form full`
  prints the stored form; `og fmt` regenerates it).
- Hinted rows are marked with a leading `* `.
- Token counts are an estimate (~1.3/word) — no tokenizer dependency.
  The paper uses tiktoken `o200k_base`; swap `estimateTokens` in
  `og/model.js` if you need exact budgets.
- `read`'s whole-file threshold defaults to a predicted share of 0.85
  (the paper leaves θ to the implementation).
- Transpiler: ATX headings (setext handled in the fidelity classifier),
  alert blockquotes → `::warning`/`::note`, node ids are heading slugs
  (parent-prefixed on collision), `heading-level` kept as a preserved
  attribute so `og render` round-trips.

## Repo layout

```
og/parser.js      Appendix-A parser (3-state), edge parsing, implicit nodes
og/model.js       views (role+facets), keywords, index rows, token estimate
og/bm25.js        BM25 exactly as specified (§3.5)
og/resolver.js    search_index / resolve_context / rank / read + budgets,
                  passages, sessions, workspaces
og/transpile.js   Markdown ⇄ .og, serializer, renderer, fidelity check
og/validate.js    diagnostics (OG1xx codes)
og/cli.js         runCli(argv, io) — injectable IO for tests
og/mcp.js         MCP handler + NDJSON loop
bin/og.js         CLI entry (also `og mcp ...`)
bin/og-mcp.js     MCP server entry (files/dirs on argv, reload per call)
hooks/read-interceptor.js
examples/         objectgraph-guide.og (annotated tour of the format),
                  sample.md (transpile input), mcp.json (client config)
tests/og.test.js  node:test suite
```

## Status & limitations

- Pre-1.0 (`0.3.0`). Independent implementation written against the
  arXiv paper's specification; **not** the author's reference
  implementation (the paper states its code is Apache-2.0 open source
  but the arXiv HTML/PDF contain no repository URL to fetch it from —
  compatibility testing against the reference `og` tool is the first
  roadmap item once that URL is known).
- Assertions are parsed and validated structurally; executing `check:`
  commands is deliberately left to hosts, and must be treated as
  untrusted input (per the paper's own warning).
- Cross-file `requires` cycle handling and workspace search use the same
  closure machinery; very large workspaces (30k files) would want the
  paper's persistent SQLite index — currently everything is parsed on
  load / per MCP call.

Roadmap ideas: reference-implementation compatibility fixtures; npm
publish; a `prebuild` that transpiles a docs tree and generates the
`.og` index; tree-sitter grammar; VS Code extension wiring the hook.

## License

MIT — see `LICENSE` (edit the copyright line to your name/org before
publishing). The `.og` format itself is described in Dubey (2026),
arXiv:2604.27820, CC BY 4.0.
