// og/binary-extract.js — Zero-dependency binary extractors for .docx, .xlsx, and .pdf
// using Node's built-in node:zlib.

import { inflateRawSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// Minimal ZIP reader (for OOXML: .docx, .xlsx)
// ---------------------------------------------------------------------------

export function unzipEntries(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  // Find End of Central Directory (0x06054b50) scanning backwards from end
  let eocd = -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid ZIP/OOXML archive (EOCD not found)');

  const cdOffset = buf.readUInt32LE(eocd + 16);
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const entries = new Map();

  let off = cdOffset;
  for (let n = 0; n < totalEntries && off + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localHeaderOff = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    off += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOff + 30 > buf.length || buf.readUInt32LE(localHeaderOff) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localHeaderOff + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOff + 28);
    const dataStart = localHeaderOff + 30 + lNameLen + lExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compSize);

    if (method === 0) entries.set(name, compressed);
    else if (method === 8) entries.set(name, inflateRawSync(compressed));
  }
  return entries;
}

function decodeXmlEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripXmlText(xml) {
  return decodeXmlEntities(
    String(xml)
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<[^>]+>/g, ''),
  );
}

// ---------------------------------------------------------------------------
// Word (.docx)
// ---------------------------------------------------------------------------

export function extractDocx(buf) {
  const entries = unzipEntries(buf);
  const docXml = entries.get('word/document.xml')?.toString('utf8');
  if (!docXml) throw new Error('Invalid .docx: missing word/document.xml');

  const blocks = [];
  // Match top-level tables and paragraphs inside <w:body>
  const bodyMatch = docXml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
  const body = bodyMatch ? bodyMatch[1] : docXml;

  // Replace tables with placeholders first so paragraphs inside tables aren't double-counted
  const tables = [];
  const withoutTables = body.replace(/<w:tbl\b[\s\S]*?<\/w:tbl>/g, (tblXml) => {
    const idx = tables.length;
    const rows = [];
    for (const rm of tblXml.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)) {
      const cells = [];
      for (const cm of rm[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)) {
        const cellText = [...cm[0].matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)]
          .map((pm) => stripXmlText(pm[0]).trim())
          .filter(Boolean)
          .join(' ');
        cells.push(cellText.replace(/\|/g, '\\|'));
      }
      if (cells.length) rows.push(cells);
    }
    tables.push(rows);
    return `<w:p>__OG_TABLE_${idx}__</w:p>`;
  });

  for (const pm of withoutTables.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)) {
    const pXml = pm[0];
    const tMarker = pXml.match(/__OG_TABLE_(\d+)__/);
    if (tMarker) {
      const rows = tables[Number(tMarker[1])] || [];
      if (rows.length) {
        const hdr = rows[0];
        const sep = hdr.map(() => '---');
        const mdRows = [hdr, sep, ...rows.slice(1)].map((r) => `| ${r.join(' | ')} |`);
        blocks.push(mdRows.join('\n'));
      }
      continue;
    }

    const text = stripXmlText(pXml).trim();
    if (!text) continue;

    const styleMatch = pXml.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/);
    const style = styleMatch ? styleMatch[1] : '';
    const hMatch = style.match(/^(?:Heading|heading)\s*([1-6])$/);
    if (style === 'Title') {
      blocks.push(`# ${text}`);
    } else if (hMatch) {
      blocks.push(`${'#'.repeat(Number(hMatch[1]))} ${text}`);
    } else if (/<w:numPr\b/.test(pXml)) {
      blocks.push(`- ${text}`);
    } else {
      blocks.push(text);
    }
  }

  return { markdown: blocks.join('\n\n') };
}

// ---------------------------------------------------------------------------
// Excel (.xlsx)
// ---------------------------------------------------------------------------

export function extractXlsx(buf) {
  const entries = unzipEntries(buf);
  const sharedStrings = [];
  const ssXml = entries.get('xl/sharedStrings.xml')?.toString('utf8');
  if (ssXml) {
    for (const si of ssXml.matchAll(/<si\b[\s\S]*?<\/si>/g)) {
      const text = [...si[0].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
        .map((m) => decodeXmlEntities(m[1]))
        .join('');
      sharedStrings.push(text);
    }
  }

  // Sheet names from xl/workbook.xml
  const sheetNames = [];
  const wbXml = entries.get('xl/workbook.xml')?.toString('utf8');
  if (wbXml) {
    for (const sm of wbXml.matchAll(/<sheet\b[^>]*name="([^"]+)"/g)) {
      sheetNames.push(decodeXmlEntities(sm[1]));
    }
  }

  const sheetFiles = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/(\d+)\.xml$/)[1]);
      const nb = Number(b.match(/(\d+)\.xml$/)[1]);
      return na - nb;
    });

  if (!sheetFiles.length) throw new Error('Invalid .xlsx: no worksheet XML files found');

  const sheets = sheetFiles.map((file, idx) => {
    const xml = entries.get(file).toString('utf8');
    const name = sheetNames[idx] || `Sheet ${idx + 1}`;
    const rows = [];
    for (const rm of xml.matchAll(/<row\b[\s\S]*?<\/row>/g)) {
      const rowCells = [];
      for (const cm of rm[0].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cm[1];
        const inner = cm[2];
        const tMatch = attrs.match(/\bt="([^"]+)"/);
        const type = tMatch ? tMatch[1] : '';
        let val = '';
        if (type === 'inlineStr') {
          val = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1])).join('');
        } else {
          const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          if (vMatch) {
            const raw = decodeXmlEntities(vMatch[1]);
            if (type === 's') val = sharedStrings[Number(raw)] ?? raw;
            else if (type === 'b') val = raw === '1' ? 'TRUE' : 'FALSE';
            else val = raw;
          }
        }
        rowCells.push(val);
      }
      if (rowCells.some((c) => c !== '')) rows.push(rowCells);
    }
    return { name, rows };
  });

  return { sheets };
}

// ---------------------------------------------------------------------------
// PDF (.pdf)
// ---------------------------------------------------------------------------

function decodePdfLiteral(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch !== '\\') { out += ch; continue; }
    const nx = s[++i];
    if (nx === undefined) break;
    if (nx === 'n') out += '\n';
    else if (nx === 'r') out += '\r';
    else if (nx === 't') out += '\t';
    else if (nx === 'b') out += '\b';
    else if (nx === 'f') out += '\f';
    else if (nx === '(' || nx === ')' || nx === '\\') out += nx;
    else if (/[0-7]/.test(nx)) {
      let oct = nx;
      if (i + 1 < s.length && /[0-7]/.test(s[i + 1])) oct += s[++i];
      if (i + 1 < s.length && /[0-7]/.test(s[i + 1])) oct += s[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += nx;
    }
  }
  return out;
}

function decodePdfHex(hex) {
  const clean = hex.replace(/\s+/g, '');
  const padded = clean.length % 2 ? clean + '0' : clean;
  const bytes = [];
  for (let i = 0; i < padded.length; i += 2) {
    bytes.push(parseInt(padded.slice(i, i + 2), 16));
  }
  // UTF-16BE with BOM (FE FF) or 2-byte ASCII-in-UTF-16BE (00 XX)
  if ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes.length >= 4 && bytes.length % 2 === 0 && bytes[0] === 0x00 && bytes[1] >= 0x20)) {
    const start = (bytes[0] === 0xfe && bytes[1] === 0xff) ? 2 : 0;
    let out = '';
    for (let i = start; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i] << 8) | bytes[i + 1];
      if (code >= 32 && code !== 127) out += String.fromCharCode(code);
    }
    return out;
  }
  return bytes.filter((c) => c >= 32 && c !== 127).map((c) => String.fromCharCode(c)).join('');
}

function extractTextFromPdfStream(content) {
  const chunks = [];
  const btBlocks = [...content.matchAll(/\bBT\b([\s\S]*?)\bET\b/g)].map((m) => m[1]);
  const targets = btBlocks.length ? btBlocks : [content];

  for (const blk of targets) {
    const lines = [];
    // Parse (...) Tj, <hex> Tj, [...] TJ, (...) ', (...) "
    const tokenRe = /\(((?:\\.|[^\\()])*)\)\s*(?:Tj|'|")|<([0-9a-fA-F\s]+)>\s*(?:Tj|'|")|\[((?:[^[\]]|\((?:\\.|[^\\()])*\))*)\]\s*TJ/g;
    for (const m of blk.matchAll(tokenRe)) {
      if (m[1] !== undefined) {
        const t = decodePdfLiteral(m[1]).trim();
        if (t) lines.push(t);
      } else if (m[2] !== undefined) {
        const t = decodePdfHex(m[2]).trim();
        if (t) lines.push(t);
      } else if (m[3] !== undefined) {
        const parts = [];
        for (const pm of m[3].matchAll(/\(((?:\\.|[^\\()])*)\)|<([0-9a-fA-F\s]+)>/g)) {
          if (pm[1] !== undefined) parts.push(decodePdfLiteral(pm[1]));
          else if (pm[2] !== undefined) parts.push(decodePdfHex(pm[2]));
        }
        const joined = parts.join('').trim();
        if (joined) lines.push(joined);
      }
    }
    if (lines.length) chunks.push(lines.join(' '));
  }
  return chunks.join('\n').trim();
}

function decodeAscii85(str) {
  let s = str.replace(/\s+/g, '');
  if (s.startsWith('<~')) s = s.slice(2);
  const eod = s.indexOf('~>');
  if (eod >= 0) s = s.slice(0, eod);
  const out = [];
  let group = [];
  const flush = (padLen = 0) => {
    while (group.length < 5) group.push(84); // 'u' - 33 = 84
    let v = 0;
    for (const d of group) v = v * 85 + d;
    const bytes = [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
    const keep = padLen ? 4 - padLen : 4;
    for (let i = 0; i < keep; i++) out.push(bytes[i]);
    group = [];
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === 'z' && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    const code = s.charCodeAt(i) - 33;
    if (code < 0 || code > 84) continue;
    group.push(code);
    if (group.length === 5) flush(0);
  }
  if (group.length >= 2) flush(5 - group.length);
  return Buffer.from(out);
}

function decodeAsciiHex(str) {
  const clean = str.replace(/[^0-9a-fA-F]/g, '');
  const padded = clean.length % 2 ? clean + '0' : clean;
  return Buffer.from(padded, 'hex');
}

export function extractPdf(buf) {
  const raw = (Buffer.isBuffer(buf) ? buf : Buffer.from(buf)).toString('latin1');
  const pages = [];
  const warnings = [];

  for (const m of raw.matchAll(/<<([\s\S]*?)>>\s*stream(?:\r\n|\n|\r)([\s\S]*?)(?:\r\n|\n|\r)?endstream/g)) {
    const dict = m[1];
    let curBuf = Buffer.from(m[2], 'latin1');
    const filters = [...dict.matchAll(/\/(ASCII85Decode|ASCIIHexDecode|FlateDecode)\b/g)].map((f) => f[1]);

    let failed = false;
    for (const filter of filters) {
      if (filter === 'ASCII85Decode') {
        curBuf = decodeAscii85(curBuf.toString('latin1'));
      } else if (filter === 'ASCIIHexDecode') {
        curBuf = decodeAsciiHex(curBuf.toString('latin1'));
      } else if (filter === 'FlateDecode') {
        try {
          curBuf = inflateSync(curBuf);
        } catch {
          try {
            curBuf = inflateRawSync(curBuf);
          } catch {
            failed = true;
            break;
          }
        }
      }
    }
    if (failed) continue;

    const txt = extractTextFromPdfStream(curBuf.toString('latin1'));
    if (txt) pages.push(txt);
  }

  if (!pages.length) {
    warnings.push('No extractable text streams found in PDF (it may be scanned/image-only or use unsupported encoding).');
  }
  return { pages, warnings };
}
