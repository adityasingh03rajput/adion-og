// og/validate.js — validator with diagnostic codes (the paper's reference
// implementation has 24; this covers the structural core).

import { documentArcs, KNOWN_NODE_TYPES } from './parser.js';
import {
  denseTerms, indexRowObjects, storedIndexRows, variantsCanCoOccur, estimateTokens,
} from './model.js';

function d(code, level, line, message) { return { code, level, line, message }; }

export function validateDocument(doc) {
  const out = [...(doc.diagnostics || [])];
  const byId = new Map();
  for (const n of doc.nodes) {
    if (!byId.has(n.id)) byId.set(n.id, []);
    byId.get(n.id).push(n);
  }

  // duplicate ids that can co-occur in some view
  for (const [id, ns] of byId) {
    for (let i = 0; i < ns.length; i++) for (let j = i + 1; j < ns.length; j++) {
      if (variantsCanCoOccur(ns[i], ns[j])) {
        out.push(d('OG101', 'error', ns[j].line || 0,
          `duplicate id "${id}" can be visible to the same reader (scopes/facets overlap)`));
      }
    }
    for (const n of ns) {
      if (!n.id) out.push(d('OG005', 'error', n.line || 0, 'node without id'));
      const conf = n.attrs?.confidence;
      if (conf !== undefined) {
        const c = Number(conf);
        if (!Number.isFinite(c) || c < 0 || c > 1) {
          out.push(d('OG102', 'error', n.line || 0, `node ${n.id}: confidence "${conf}" outside [0,1]`));
        }
      }
      const upd = n.attrs?.updated;
      if (upd !== undefined && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(String(upd))) {
        out.push(d('OG103', 'warning', n.line || 0, `node ${n.id}: updated "${upd}" is not YYYY[-MM[-DD]]`));
      }
      const type = n.attrs?.type;
      if (type && !KNOWN_NODE_TYPES.has(String(type))) {
        const schemaText = (doc.fileBlocks || []).filter((b) => b.name === 'schema')
          .map((b) => b.body.join('\n')).join('\n');
        if (!schemaText.includes(String(type))) {
          out.push(d('OG104', 'warning', n.line || 0,
            `node ${n.id}: unknown type "${type}" (not a core type, not declared in ::schema)`));
        }
      }
      const terms = denseTerms(n);
      if (terms.length) {
        const words = terms.join(' ').split(/\s+/).filter(Boolean).length;
        if (words > 32) {
          out.push(d('OG105', 'warning', n.line || 0,
            `node ${n.id}: dense line is ~${words} tokens (paper recommends at most 32)`));
        }
      }
      if (!n.blocks.length && !n.implicitBody.some((l) => l.trim())) {
        out.push(d('OG106', 'warning', n.line || 0, `node ${n.id} is empty`));
      }
    }
  }

  // edges: targets must exist; requires cycles are suspicious
  const arcs = documentArcs(doc);
  for (const arc of arcs) {
    if (!byId.has(arc.to)) {
      out.push(d('OG107', arc.label === 'requires' ? 'error' : 'warning', 0,
        `edge from ${arc.from} (${arc.label}) targets missing node "${arc.to}"${arc.toFile ? ` in ${arc.toFile}` : ''}`));
    }
    if (!arc.toFile && !byId.has(arc.from)) {
      out.push(d('OG108', 'warning', 0, `edge source "${arc.from}" is not a node in this file`));
    }
  }
  const reqAdj = new Map();
  for (const a of arcs) {
    if (a.label !== 'requires' || a.toFile) continue;
    if (!reqAdj.has(a.from)) reqAdj.set(a.from, []);
    reqAdj.get(a.from).push(a.to);
  }
  const state = new Map();
  const visit = (id, stack) => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'visiting') {
      out.push(d('OG109', 'warning', 0, `requires cycle: ${[...stack, id].join(' -> ')}`));
      return;
    }
    state.set(id, 'visiting');
    for (const nx of reqAdj.get(id) || []) visit(nx, [...stack, id]);
    state.set(id, 'done');
  };
  for (const id of reqAdj.keys()) visit(id, []);

  // stored index must agree with nodes (it is a cache; formatter regenerates)
  const stored = storedIndexRows(doc);
  if (stored) {
    const expected = indexRowObjects(doc, null);
    if (stored.length !== expected.length) {
      out.push(d('OG110', 'error', 0,
        `::index has ${stored.length} rows but document has ${expected.length} nodes`));
    } else {
      stored.forEach((row, i) => {
        const e = expected[i];
        const confEq = Math.abs(Number(row.confidence || '1.00') - Number(e.confidence)) < 1e-9;
        const kwEq = row.keywords.join(',') === e.keywords.join(',');
        if (row.id !== e.id || row.type !== e.type || row.scope !== e.scope || !confEq || !kwEq) {
          out.push(d('OG111', 'error', 0,
            `::index row ${i + 1} disagrees with node ${e.id} (stored: ${row.raw}; regenerate with og fmt)`));
        }
      });
    }
  }

  out.sort((a, b) => (a.line - b.line) || a.code.localeCompare(b.code));
  return out;
}

export function hasErrors(diags) {
  return diags.some((x) => x.level === 'error');
}

export { estimateTokens };
