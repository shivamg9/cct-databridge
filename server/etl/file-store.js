// Uploaded files on disk. A file is streamed in while its SHA-256 is computed, so it is never held in memory.
// With a key it is encrypted with AES-256-CTR: the SHA-256 in control.file_object already proves the content,
// and CTR can be read from any position, which Excel files need.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');

const MAGIC = Buffer.from('DBFILE1\0');
const HEADER = MAGIC.length + 16; // magic, then the 16-byte counter block
const BLOCK = 16;

class FileTooLarge extends Error {}

function createFileStore({ kind, root, fileKey }) {
  if (kind !== 'fs') throw new Error(`Unknown file store: ${kind}`);
  const full = (name) => {
    const p = path.resolve(root, name);
    if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error('File path outside the store');
    return p;
  };
  // Called at startup, so a missing or read-only folder is reported then and not at the first upload.
  function check() {
    try {
      fs.mkdirSync(root, { recursive: true });
      const probe = path.join(root, `.probe-${process.pid}`);
      fs.writeFileSync(probe, ''); fs.unlinkSync(probe);
    } catch (e) { throw new Error(`DATABRIDGE_FILE_STORE_PATH (${root}) is not writable: ${e.message}`); }
  }

  // Streams input to <name>. Returns { size, sha256, head } of the content; head: its first 8 bytes.
  async function write(name, input, maxBytes) {
    const file = full(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const hash = crypto.createHash('sha256');
    let size = 0, head = Buffer.alloc(0);
    const meter = new Transform({
      transform(chunk, enc, cb) {
        size += chunk.length;
        if (size > maxBytes) return cb(new FileTooLarge());
        if (head.length < 8) head = Buffer.concat([head, chunk]).subarray(0, 8);
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    const out = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 });
    try {
      if (fileKey) {
        const iv = crypto.randomBytes(BLOCK);
        out.write(Buffer.concat([MAGIC, iv]));
        await pipeline(input, meter, crypto.createCipheriv('aes-256-ctr', fileKey, iv), out);
      } else await pipeline(input, meter, out);
    } catch (e) {
      if (!out.closed) await new Promise((ok) => { out.once('close', ok); out.destroy(); });
      await remove(name);
      throw e;
    }
    return { size, sha256: hash.digest('hex'), head: [...head] };
  }

  // Opens a stored file for reading at any position. size is the size of the content.
  async function open(name) {
    const file = full(name);
    const fh = await fs.promises.open(file, 'r');
    let iv = null, length;
    try {
      const h = Buffer.alloc(HEADER);
      const { bytesRead } = await fh.read(h, 0, HEADER, 0);
      length = (await fh.stat()).size;
      if (bytesRead === HEADER && h.subarray(0, MAGIC.length).equals(MAGIC)) iv = Buffer.from(h.subarray(MAGIC.length));
    } finally { await fh.close(); }
    if (iv && !fileKey) throw new Error('This file is encrypted and DATABRIDGE_PII_KEY is not set.');
    const offset = iv ? HEADER : 0;
    // end is exclusive.
    function stream(start, end) {
      start = start || 0;
      const last = end === undefined ? length - offset : end;
      if (!iv) return fs.createReadStream(file, { start, end: last - 1 });
      const block = Math.floor(start / BLOCK), skip = start - block * BLOCK;
      const counter = ((BigInt(`0x${iv.toString('hex')}`) + BigInt(block)) & ((1n << 128n) - 1n)).toString(16).padStart(32, '0');
      const d = crypto.createDecipheriv('aes-256-ctr', fileKey, Buffer.from(counter, 'hex'));
      let drop = skip;
      const trim = new Transform({ transform(c, enc, cb) { if (!drop) return cb(null, c); const n = Math.min(drop, c.length); drop -= n; return cb(null, c.subarray(n)); } });
      const src = fs.createReadStream(file, { start: offset + block * BLOCK, end: offset + last - 1 });
      src.on('error', (e) => trim.destroy(e));
      trim.on('close', () => src.destroy());
      return src.pipe(d).pipe(trim);
    }
    return { size: length - offset, stream };
  }

  async function sha256(name) {
    const hash = crypto.createHash('sha256');
    for await (const c of (await open(name)).stream()) hash.update(c);
    return hash.digest('hex');
  }
  const remove = (name) => fs.promises.rm(full(name), { force: true });
  // Removes files of a folder that nobody has written to for this long. Returns how many.
  async function sweep(folder, olderThanMs) {
    let n = 0;
    for (const f of await fs.promises.readdir(full(folder)).catch((e) => { if (e.code === 'ENOENT') return []; throw e; })) {
      const name = `${folder}/${f}`, st = await fs.promises.stat(full(name)).catch(() => null);
      if (st && st.isFile() && Date.now() - st.mtimeMs > olderThanMs) { await remove(name); n++; }
    }
    return n;
  }
  const rename = async (from, to) => { await fs.promises.mkdir(path.dirname(full(to)), { recursive: true }); await fs.promises.rename(full(from), full(to)); };

  return { kind, check, write, open, sha256, remove, sweep, rename };
}

module.exports = { createFileStore, FileTooLarge };
