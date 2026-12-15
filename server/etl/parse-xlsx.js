// Rows of the first sheet of an .xlsx file, as a stream of text cells. Nothing is evaluated: a formula cell is
// returned as "=...", which the validation rules refuse. Dates come back as YYYY-MM-DD.
// The sheet is read row by row. Excel keeps repeated text in one shared table, which has to be in memory; its
// size and the total unpacked size are limited, so a small file cannot unpack into an unbounded one.
'use strict';
const yauzl = require('yauzl');
const { StringDecoder } = require('node:string_decoder');
const { UnreadableFile } = require('./errors.js');

const NS = '(?:[A-Za-z0-9]+:)?'; // some programs write <x:row> instead of <row>
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s) => (s.includes('&') ? s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()];
  const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}) : s);
const attr = (tag, name) => { const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`).exec(tag); return m ? unescapeXml(m[1]) : null; };
const TEXT = new RegExp(`<${NS}t(?:\\s[^>]*)?>([\\s\\S]*?)</${NS}t>`, 'g');
const PHONETIC = new RegExp(`<${NS}rPh[\\s\\S]*?</${NS}rPh>`, 'g');
const CELL = new RegExp(`<${NS}c(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</${NS}c>)`, 'g');
const VALUE = new RegExp(`<${NS}v(?:\\s[^>]*)?>([\\s\\S]*?)</${NS}v>`);
const FORMULA = new RegExp(`<${NS}f(?:\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</${NS}f>)`);
const textOf = (xml) => { let out = ''; for (const m of xml.replace(PHONETIC, '').matchAll(TEXT)) out += unescapeXml(m[1]); return out; };

const columnOf = (ref) => { let n = 0; for (const ch of ref) { const c = ch.charCodeAt(0) - 64; if (c < 1 || c > 26) break; n = n * 26 + c; } return n - 1; };
const MAX_COLUMNS = 16384; // the .xlsx format's own limit

// Number formats that show a date: the built-in ones, and custom formats with a day or a year in them.
const isDateFormat = (id, code) => (id >= 14 && id <= 17) || id === 22 || (!!code && /[dy]/i.test(code.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '')));
function serialToIso(n, date1904) {
  const days = Math.floor(n) + (date1904 ? 1462 : 0);
  const d = new Date(Date.UTC(1899, 11, 30) + days * 86400000);
  return isNaN(d) ? String(n) : d.toISOString().slice(0, 10);
}

class StoredFile extends yauzl.RandomAccessReader {
  constructor(file) { super(); this.file = file; }
  _readStreamForRange(start, end) { return this.file.stream(start, end); }
}

function openZip(file) {
  return new Promise((ok, no) => yauzl.fromRandomAccessReader(new StoredFile(file), file.size, { lazyEntries: true, autoClose: false }, (e, zip) => (e ? no(e) : ok(zip))));
}
function listEntries(zip) {
  return new Promise((ok, no) => {
    const entries = new Map();
    zip.on('entry', (e) => { entries.set(e.fileName.replace(/^\//, ''), e); zip.readEntry(); });
    zip.on('end', () => ok(entries));
    zip.on('error', no);
    zip.readEntry();
  });
}

async function* xlsxRows(file, limits) {
  let zip;
  try {
    zip = await openZip(file);
    const entries = await listEntries(zip);
    let unpacked = 0;
    // The text of one entry, in pieces.
    async function* read(entry) {
      const s = await new Promise((ok, no) => zip.openReadStream(entry, (e, x) => (e ? no(e) : ok(x))));
      const dec = new StringDecoder('utf8');
      try {
        for await (const c of s) {
          unpacked += c.length;
          if (unpacked > limits.maxUnpackedBytes) throw new UnreadableFile('The Excel file unpacks to more than the allowed size. Save it as CSV and upload that.');
          yield dec.write(c);
        }
        yield dec.end();
      } finally { s.destroy(); }
    }
    async function whole(name, max) {
      const e = entries.get(name);
      if (!e) return '';
      let out = '';
      for await (const p of read(e)) { out += p; if (out.length > max) throw new UnreadableFile(`The Excel file has an unusually large ${name}. Save it as CSV and upload that.`); }
      return out;
    }
    // Elements <name>...</name> of an entry, one at a time.
    async function* elements(entry, name, max) {
      const closing = new RegExp(`</${NS}${name}\\s*>|<${NS}${name}(?:\\s[^>]*)?/>`, 'g');
      const opening = new RegExp(`<${NS}${name}[\\s/>]`);
      let buf = '';
      for await (const piece of read(entry)) {
        buf += piece;
        let from = 0;
        closing.lastIndex = 0;
        for (let m = closing.exec(buf); m; m = closing.exec(buf)) {
          const part = buf.slice(from, closing.lastIndex);
          const at = part.search(opening);
          if (at > -1) yield part.slice(at);
          from = closing.lastIndex;
        }
        buf = buf.slice(from);
        if (buf.length > max) throw new UnreadableFile('A row of the Excel file is larger than the allowed size.');
      }
    }

    const small = limits.maxStringsBytes;
    const workbook = await whole('xl/workbook.xml', small);
    if (!workbook) throw new UnreadableFile('This is not a readable Excel workbook.');
    const sheet = new RegExp(`<${NS}sheet\\s[^>]*>`).exec(workbook);
    const rels = await whole('xl/_rels/workbook.xml.rels', small);
    const relId = sheet && (/\s(?:[A-Za-z0-9]+:)?id\s*=\s*"([^"]*)"/.exec(sheet[0].replace(/\ssheetId="[^"]*"/, '')) || [])[1];
    const rel = [...rels.matchAll(/<(?:[A-Za-z0-9]+:)?Relationship\s[^>]*>/g)].map((m) => m[0]).find((r) => attr(r, 'Id') === relId);
    const target = rel ? attr(rel, 'Target') : 'worksheets/sheet1.xml';
    const sheetEntry = entries.get(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
    if (!sheetEntry) throw new UnreadableFile('The Excel file has no readable sheet.');
    const date1904 = /date1904\s*=\s*"(1|true)"/.test(workbook);

    const styles = await whole('xl/styles.xml', small);
    const formats = new Map([...styles.matchAll(new RegExp(`<${NS}numFmt\\s[^>]*>`, 'g'))].map((m) => [Number(attr(m[0], 'numFmtId')), attr(m[0], 'formatCode')]));
    const cellXfs = (new RegExp(`<${NS}cellXfs[\\s\\S]*?</${NS}cellXfs>`).exec(styles) || [''])[0];
    const dateStyle = [...cellXfs.matchAll(new RegExp(`<${NS}xf[\\s>][^>]*>?`, 'g'))].map((m) => { const id = Number(attr(m[0], 'numFmtId')); return isDateFormat(id, formats.get(id)); });

    const strings = [];
    const sst = entries.get('xl/sharedStrings.xml');
    if (sst) {
      let held = 0;
      for await (const si of elements(sst, 'si', limits.maxRowBytes)) {
        const s = textOf(si);
        held += Buffer.byteLength(s);
        if (held > limits.maxStringsBytes) throw new UnreadableFile('The Excel file has too much distinct text to read safely. Save it as CSV and upload that.');
        strings.push(s);
      }
    }

    for await (const xml of elements(sheetEntry, 'row', limits.maxRowBytes)) {
      const row = [];
      let next = 0;
      for (const m of xml.matchAll(CELL)) {
        const tag = m[1] || '', body = m[2] || '';
        const ref = attr(tag, 'r');
        const col = ref ? columnOf(ref) : next;
        if (col < 0 || col >= MAX_COLUMNS) throw new UnreadableFile('The Excel file has a cell outside the sheet.');
        next = col + 1;
        const type = attr(tag, 't');
        const f = FORMULA.exec(body);
        let v = '';
        if (f) v = `=${unescapeXml(f[1] || '') || 'formula'}`;
        else if (type === 'inlineStr') v = textOf(body);
        else {
          const raw = VALUE.exec(body);
          const text = raw ? unescapeXml(raw[1]) : '';
          if (type === 's') v = strings[Number(text)] === undefined ? '' : strings[Number(text)];
          else if (type === 'b') v = text === '1' ? 'TRUE' : text === '' ? '' : 'FALSE';
          else if (type === 'str' || type === 'e' || type === 'd' || text === '') v = text;
          else {
            const n = Number(text);
            v = !Number.isFinite(n) ? text : dateStyle[Number(attr(tag, 's') || 0)] ? serialToIso(n, date1904) : String(n);
          }
        }
        while (row.length < col) row.push('');
        row[col] = v;
      }
      if (row.some((c) => c.trim() !== '')) yield row;
    }
  } catch (e) {
    if (e instanceof UnreadableFile || e.code === 'ENOENT') throw e;
    throw new UnreadableFile(`The Excel file cannot be read: it is damaged or protected with a password (${e.message}).`);
  } finally { if (zip) zip.close(); }
}

module.exports = { xlsxRows };
