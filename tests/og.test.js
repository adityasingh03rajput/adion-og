import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as og from '../og/index.js';
import { transformPayload, toClaudeCodeHook } from '../hooks/read-interceptor.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const guideText = readFileSync(join(root, 'examples/objectgraph-guide.og'), 'utf8');
const guide = og.parseOg(guideText);

test('parses the example guide (16 nodes) with no diagnostics', () => {
  assert.equal(guide.nodes.length, 16);
  assert.equal(guide.diagnostics.length, 0);
});

test('example guide validates with no errors', () => {
  const diags = og.validateDocument(guide);
  assert.equal(og.hasErrors(diags), false, JSON.stringify(diags));
});

test('reader views: role and facets gate visibility', () => {
  const anon = og.searchIndex(guide, {});
  assert.ok(!anon.includes('api-keys|'));
  assert.ok(!anon.includes('deploy-window|'));
  const worker = og.searchIndex(guide, { role: 'worker' });
  assert.ok(worker.includes('api-keys|step|api key'));
  assert.ok(!worker.includes('vault'));
  const prod = og.searchIndex(guide, { facets: { env: 'prod' } });
  assert.ok(prod.includes('production deploy window'));
  assert.ok(!prod.includes('staging deploy window'));
});

test('resolve_context returns depth-bounded closure, prerequisites first', () => {
  const res = og.resolveContext(guide, ['delivery-and-budgets'], {}, { depth: 3 });
  assert.deepEqual(res.missing, []);
  const pos = Object.fromEntries(res.resolved.map((id, i) => [id, i]));
  assert.ok(pos['syntax'] < pos['nodes-and-blocks']);
  assert.ok(pos['nodes-and-blocks'] < pos['protocol']);
  assert.ok(pos['protocol'] < pos['delivery-and-budgets']);
  assert.ok(!res.resolved.includes('overview')); // distance 4
  assert.ok(!res.text.includes('when to load whole file')); // ::route never delivered
  const d1 = og.resolveContext(guide, ['delivery-and-budgets'], {}, { depth: 1 });
  assert.deepEqual(d1.resolved, ['protocol', 'delivery-and-budgets']);
});

test('budgets shorten nodes, never drop them, keep warnings/policies', () => {
  const res = og.resolveContext(guide, ['protocol'], {}, { budget: 40, query: 'dependency' });
  assert.ok(res.text.includes('must never deliver route')); // ::policy retained
  assert.ok(res.resolved.includes('protocol'));
});

test('passage delivery never cuts steps/code/table blocks', () => {
  const res = og.resolveContext(guide, ['protocol'], {}, { passages: 1, query: 'dependency resolution depth' });
  assert.ok(res.text.includes('search_index(D, q, r)'));
});

test('BM25 rank finds the delivery node', () => {
  const ranked = og.rank(guide, 'token budget passages');
  assert.ok(ranked.slice(0, 3).some((r) => r.id === 'delivery-and-budgets'));
});

test('transpiler converts Markdown with fidelity >= 0.95', () => {
  const md = readFileSync(join(root, 'examples/sample.md'), 'utf8');
  const { ogText, doc, fidelity } = og.transpileMarkdown(md);
  assert.ok(doc.nodes.some((n) => n.id === 'install-guide'));
  assert.ok(ogText.includes('::steps'));
  assert.ok(ogText.includes('::warning'));
  assert.ok(ogText.includes('::table'));
  assert.ok(fidelity.phi >= 0.95, JSON.stringify(fidelity));
});

test('transpiler splits long sections and adds contains edges', () => {
  const md = `# Big\n\n${'word '.repeat(30)}\n\n### Part One\n\n${'alpha '.repeat(30)}\n\n### Part Two\n\n${'beta '.repeat(30)}\n`;
  const { ogText, doc } = og.transpileMarkdown(md, { maxNodeTokens: 40 });
  assert.ok(doc.nodes.some((n) => n.id.includes('part-one')));
  assert.ok(ogText.includes('[:contains]'));
});

test('validator catches co-visible duplicate ids and dangling requires', () => {
  const dup = og.parseOg('::node[id=x type=concept]\n::full\nA\n::end\n::end\n::node[id=x type=concept]\n::full\nB\n::end\n::end\n');
  assert.ok(og.validateDocument(dup).some((d) => d.code === 'OG101'));
  const dangling = og.parseOg('::node[id=a type=concept]\n::edges\n  ->[:requires] ghost\n::end\n::full\nA\n::end\n::end\n');
  assert.ok(og.validateDocument(dangling).some((d) => d.code === 'OG107' && d.level === 'error'));
});

test('sessions: skip-if-known dependencies become stubs, direct requests stay full', () => {
  const doc = og.parseOg('::node[id=main type=concept]\n::full\nMain\n::end\n::edges\n  ->[:requires] bg\n::end\n::end\n::node[id=bg type=concept skip-if-known=true]\n::full\nBackground detail here.\n::end\n::end\n');
  const session = new Set();
  const r1 = og.resolveContext(doc, ['main'], {}, { session });
  const r2 = og.resolveContext(doc, ['main'], {}, { session });
  const r3 = og.resolveContext(doc, ['bg'], {}, { session });
  assert.ok(r1.text.includes('Background detail here'));
  assert.ok(!r2.text.includes('Background detail here'));
  assert.ok(r3.text.includes('Background detail here'));
});

test('workspace: cross-file requires via path#id', () => {
  const d1 = og.parseOg('::node[id=a type=concept]\n::full\nA\n::end\n::edges\n  ->[:requires] other#b\n::end\n::end\n');
  const d2 = og.parseOg('::node[id=b type=concept]\n::full\nB\n::end\n::end\n');
  const docs = [{ name: 'shared', doc: d1 }, { name: 'other', doc: d2 }];
  const res = og.resolveContext(docs, ['shared#a'], {}, { workspace: true });
  assert.deepEqual(res.resolved, ['other#b', 'shared#a']);
});

test('MCP handler: initialize, tools/list, search + resolve', async () => {
  const handle = og.createMcpHandler([{ name: 'guide.og', doc: guide }]);
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'og-resolver');
  const tools = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.ok(tools.result.tools.some((t) => t.name === 'og_resolve_context'));
  const search = await handle({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'og_search_index', arguments: {} },
  });
  assert.ok(search.result.content[0].text.includes('overview|concept'));
  const resolve = await handle({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'og_resolve_context', arguments: { ids: ['syntax'] } },
  });
  assert.ok(resolve.result.structuredContent.resolved.includes('overview'));
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('read hook rewrites .og reads, passes other files through', () => {
  const load = () => guideText;
  const idx = transformPayload({ tool_name: 'Read', tool_input: { file_path: 'guide.og' } }, load);
  assert.equal(idx.action, 'rewrite');
  assert.equal(idx.tool, 'og_search_index');
  const q = transformPayload({ file_path: 'guide.og', query: 'token budget passages' }, load);
  assert.equal(q.action, 'rewrite');
  assert.ok(q.resolved.includes('delivery-and-budgets'));
  assert.equal(transformPayload({ file_path: 'x.md' }, load).action, 'passthrough');
});

test('CLI: validate / resolve / transpile / stats in-memory', async () => {
  const files = {
    'guide.og': guideText,
    'sample.md': readFileSync(join(root, 'examples/sample.md'), 'utf8'),
  };
  const written = {};
  let out = '';
  const io = {
    readFile: async (p) => files[p],
    writeFile: async (p, t) => { written[p] = t; },
    stdout: async (t) => { out += t; },
    stderr: async () => {},
  };
  assert.equal(await og.runCli(['validate', 'guide.og'], io), 0);
  out = '';
  assert.equal(await og.runCli(['resolve', 'guide.og', 'syntax'], io), 0);
  assert.ok(out.includes('overview'), `resolve output: ${out.slice(0, 200)}`);
  assert.equal(await og.runCli(['transpile', 'sample.md', '--out', 'sample.og'], io), 0);
  assert.ok((written['sample.og'] || '').includes('::node[id=install-guide '),
    `written keys=${Object.keys(written)} prefix=${String(written['sample.og'] || '').slice(0, 120)}`);
  out = '';
  assert.equal(await og.runCli(['stats', 'guide.og', '--json'], io), 0);
  assert.ok(out.includes('"nodes": 16'), `stats output: ${out.slice(0, 200)}`);
});

test('format round-trip preserves node ids and validates', () => {
  const { text } = og.formatOg(guideText);
  const again = og.parseOg(text);
  assert.deepEqual(again.nodes.map((n) => n.id), guide.nodes.map((n) => n.id));
  assert.equal(again.diagnostics.length, 0);
  assert.equal(og.hasErrors(og.validateDocument(again)), false);
});

test('transpileFile converts JS/TS with symbol requires edges and validates', () => {
  const src = [
    "import { readFile } from 'node:fs';",
    '',
    '/** Helper that adds one. */',
    'function helper(x) {',
    '  return x + 1;',
    '}',
    '',
    'export function main(n) {',
    '  return helper(n) * 2;',
    '}',
  ].join('\n');
  const { ogText, doc, format } = og.transpileFile(src, { filename: 'app.js' });
  assert.equal(format, 'js');
  assert.equal(og.hasErrors(og.validateDocument(doc)), false);
  assert.ok(doc.nodes.some((n) => n.id === 'module-imports'));
  assert.ok(ogText.includes('Helper that adds one.'));
  const res = og.resolveContext(doc, ['main'], {});
  assert.deepEqual(res.resolved, ['helper', 'main']);
});

test('transpileFile converts Python with docstrings and requires edges', () => {
  const py = [
    'import os',
    '',
    'def load_cfg(path):',
    '    """Load config from path."""',
    '    return os.path.exists(path)',
    '',
    'def run():',
    '    return load_cfg("a.json")',
  ].join('\n');
  const { doc, format } = og.transpileFile(py, { filename: 'main.py' });
  assert.equal(format, 'python');
  assert.equal(og.hasErrors(og.validateDocument(doc)), false);
  const res = og.resolveContext(doc, ['run'], {});
  assert.deepEqual(res.resolved, ['load-cfg', 'run']);
});

test('transpileFile converts JSON and YAML into key nodes', () => {
  const jsonText = JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }, null, 2);
  const jRes = og.transpileFile(jsonText, { filename: 'package.json' });
  assert.equal(jRes.format, 'json');
  assert.equal(og.hasErrors(og.validateDocument(jRes.doc)), false);
  assert.deepEqual(jRes.doc.nodes.map((n) => n.id), ['name', 'scripts']);

  const yamlText = 'server:\n  port: 8080\ndatabase:\n  host: localhost\n';
  const yRes = og.transpileFile(yamlText, { filename: 'config.yaml' });
  assert.equal(yRes.format, 'yaml');
  assert.equal(og.hasErrors(og.validateDocument(yRes.doc)), false);
  assert.deepEqual(yRes.doc.nodes.map((n) => n.id), ['server', 'database']);
});

test('transpileFile converts generic .txt and CLI auto-detects extension', async () => {
  const tRes = og.transpileFile('First paragraph.\n\nSecond paragraph.', { filename: 'notes.txt' });
  assert.equal(tRes.format, 'txt');
  assert.equal(og.hasErrors(og.validateDocument(tRes.doc)), false);

  const written = {};
  const io = {
    readFile: async () => '{"alpha": 1, "beta": 2}',
    writeFile: async (p, t) => { written[p] = t; },
    stdout: async () => {},
    stderr: async () => {},
  };
  assert.equal(await og.runCli(['transpile', 'cfg.json', '--out', 'cfg.og'], io), 0);
  assert.ok(written['cfg.og'].includes('::node[id=alpha '));
});

function buildTestZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(content, 'utf8');
    const comp = deflateRawSync(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += 30 + nameBuf.length + comp.length;
  }
  const cdSize = cdParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...cdParts, eocd]);
}

test('transpileFile converts Word (.docx) with headings and tables', () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Project Overview</w:t></w:r></w:p>
        <w:p><w:r><w:t>This is a Word document.</w:t></w:r></w:p>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>Name</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Role</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>Alice</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Admin</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
      </w:body>
    </w:document>`;
  const zip = buildTestZip([['word/document.xml', docXml]]);
  const { ogText, doc, format } = og.transpileFile(zip, { filename: 'spec.docx' });
  assert.equal(format, 'docx');
  assert.equal(og.hasErrors(og.validateDocument(doc)), false);
  assert.ok(doc.nodes.some((n) => n.id === 'project-overview'));
  assert.ok(ogText.includes('::table'));
  assert.ok(ogText.includes('Alice'));
});

test('transpileFile converts Excel (.xlsx) sheets into table nodes', () => {
  const wbXml = '<workbook><sheets><sheet name="Users" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const ssXml = '<sst><si><t>Name</t></si><si><t>Status</t></si><si><t>Alice</t></si></sst>';
  const sheetXml = `<worksheet><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
    <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="inlineStr"><is><t>Active</t></is></c></row>
  </sheetData></worksheet>`;
  const zip = buildTestZip([
    ['xl/workbook.xml', wbXml],
    ['xl/sharedStrings.xml', ssXml],
    ['xl/worksheets/sheet1.xml', sheetXml],
  ]);
  const { ogText, doc, format } = og.transpileFile(zip, { filename: 'data.xlsx' });
  assert.equal(format, 'xlsx');
  assert.equal(og.hasErrors(og.validateDocument(doc)), false);
  assert.deepEqual(doc.nodes.map((n) => n.id), ['users']);
  assert.ok(ogText.includes('| Alice | Active |'));
});

test('transpileFile converts PDF (.pdf) FlateDecode text streams and warns on empty PDFs', () => {
  const streamContent = 'BT /F1 12 Tf 72 720 Td (Hello ObjectGraph) Tj [(From ) (PDF)] TJ ET';
  const compressed = deflateSync(Buffer.from(streamContent, 'latin1'));
  const pdfBuf = Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
    compressed,
    Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
  ]);
  const res = og.transpileFile(pdfBuf, { filename: 'report.pdf' });
  assert.equal(res.format, 'pdf');
  assert.equal(og.hasErrors(og.validateDocument(res.doc)), false);
  assert.ok(res.ogText.includes('Hello ObjectGraph'));
  assert.ok(res.ogText.includes('From PDF'));

  const emptyPdf = Buffer.from('%PDF-1.4\n%%EOF', 'latin1');
  const emptyRes = og.transpileFile(emptyPdf, { filename: 'scan.pdf' });
  assert.equal(og.hasErrors(og.validateDocument(emptyRes.doc)), false);
  assert.ok(emptyRes.ogText.includes('::warning'));
});

test('init command creates .mcp.json, AGENTS.md, and Read hook idempotently', async () => {
  const fsMap = {};
  let out = '';
  const io = {
    readFile: async (p) => { if (!(p in fsMap)) throw new Error('ENOENT'); return fsMap[p]; },
    writeFile: async (p, t) => { fsMap[p] = t; },
    stdout: async (t) => { out += t; },
    stderr: async () => {},
  };
  assert.equal(await og.runCli(['init', 'proj', '--mcp-target', 'docs'], io), 0);
  const mcp = JSON.parse(fsMap['proj/.mcp.json']);
  assert.deepEqual(mcp.mcpServers['adion-og'].args, ['-y', 'github:adityasingh03rajput/adion-og', 'mcp', 'docs']);
  assert.ok(fsMap['proj/AGENTS.md'].includes('og_search_index'));
  const hook = JSON.parse(fsMap['proj/.claude/settings.local.json']);
  assert.equal(hook.hooks.PreToolUse[0].matcher, 'Read');
  assert.ok(hook.hooks.PreToolUse[0].hooks[0].command.includes('github:adityasingh03rajput/adion-og'));

  // Re-run is idempotent (no duplicate AGENTS.md snippet or hook)
  assert.equal(await og.runCli(['init', 'proj'], io), 0);
  assert.equal(fsMap['proj/AGENTS.md'].split('<!-- adion-og -->').length - 1, 1);
  assert.equal(JSON.parse(fsMap['proj/.claude/settings.local.json']).hooks.PreToolUse.length, 1);
});

test('createWorkspaceLoader converts non-.og files on the fly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adion-og-ws-'));
  try {
    writeFileSync(join(dir, 'app.js'), 'export function ping() { return 1; }\n', 'utf8');
    writeFileSync(join(dir, 'cfg.json'), '{"port": 3000}\n', 'utf8');
    const load = og.createWorkspaceLoader([dir]);
    const docs = load();
    assert.equal(docs.length, 2);
    assert.ok(docs.some((d) => d.name.endsWith('app.js') && d.doc.nodes.some((n) => n.id === 'ping')));
    assert.ok(docs.some((d) => d.name.endsWith('cfg.json') && d.doc.nodes.some((n) => n.id === 'port')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Python decorators stay attached to their function node', () => {
  const py = '@lru_cache\n@staticmethod\ndef compute(x):\n    return x * 2\n';
  const { ogText, doc } = og.transpileFile(py, { filename: 'dec.py' });
  assert.equal(doc.nodes.length, 1);
  assert.equal(doc.nodes[0].id, 'compute');
  assert.ok(ogText.includes('@lru_cache\n@staticmethod\ndef compute'));
});

test('PDF extractor decodes hex, UTF-16BE, and ASCII85Decode+FlateDecode streams', () => {
  const hexPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length 40 >>\nstream\nBT <00480069> Tj ET\nendstream\nendobj\n%%EOF', 'latin1');
  const res = og.transpileFile(hexPdf, { filename: 'hex.pdf' });
  assert.ok(res.ogText.includes('Hi'));

  // Encode "BT (ASCII85 Works) Tj ET" with zlib + ASCII85
  const comp = deflateSync(Buffer.from('BT (ASCII85 Works) Tj ET', 'latin1'));
  const a85 = [];
  for (let i = 0; i < comp.length; i += 4) {
    const slice = comp.subarray(i, i + 4);
    const pad = 4 - slice.length;
    let v = 0;
    for (let j = 0; j < 4; j++) v = v * 256 + (j < slice.length ? slice[j] : 0);
    if (v === 0 && pad === 0) { a85.push('z'); continue; }
    const digits = [];
    for (let j = 0; j < 5; j++) { digits.unshift(String.fromCharCode((v % 85) + 33)); v = Math.floor(v / 85); }
    a85.push(digits.slice(0, 5 - pad).join(''));
  }
  const a85Stream = a85.join('') + '~>';
  const a85Pdf = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Filter [/ASCII85Decode /FlateDecode] >>\nstream\n${a85Stream}\nendstream\nendobj\n%%EOF`, 'latin1');
  const a85Res = og.transpileFile(a85Pdf, { filename: 'a85.pdf' });
  assert.ok(a85Res.ogText.includes('ASCII85 Works'));
});

test('toClaudeCodeHook denies raw Read and returns index in permissionDecisionReason', () => {
  const load = () => guideText;
  const rewritten = transformPayload({ tool_name: 'Read', tool_input: { file_path: 'guide.og' } }, load);
  const cc = toClaudeCodeHook(rewritten);
  assert.equal(cc.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(cc.hookSpecificOutput.permissionDecisionReason.includes('overview|concept'));
});

test('MCP handler deduplicates skip-if-known dependencies across calls', async () => {
  const doc = og.parseOg('::node[id=main type=concept]\n::full\nMain\n::end\n::edges\n  ->[:requires] bg\n::end\n::end\n::node[id=bg type=concept skip-if-known=true]\n::full\nBackground detail here.\n::end\n::end\n');
  const handle = og.createMcpHandler([{ name: 'd.og', doc }]);
  const r1 = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'og_resolve_context', arguments: { ids: ['main'] } } });
  const r2 = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'og_resolve_context', arguments: { ids: ['main'] } } });
  assert.ok(r1.result.content[0].text.includes('Background detail here'));
  assert.ok(!r2.result.content[0].text.includes('Background detail here'));
});
