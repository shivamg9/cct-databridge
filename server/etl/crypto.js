// Encryption of personal data at rest, and keyed hashes for matching people without storing the NIN in clear.
// One key (DATABRIDGE_PII_KEY) gives three: values (AES-256-GCM), files (AES-256-CTR) and hashes (HMAC-SHA-256).
// Without a key (demo mode, synthetic records only) values are stored as they are.
'use strict';
const crypto = require('node:crypto');

const PREFIX = 'enc1:'; // enc1:<key id>:<base64 of iv | tag | ciphertext>
const SEALED = '_sealed'; // the one key that holds a record's encrypted fields

function createCrypto(secret, piiFields) {
  const derive = (info) => Buffer.from(crypto.hkdfSync('sha256', secret || 'databridge-demo-without-a-key', 'databridge', info, 32));
  const valueKey = secret ? derive('value') : null;
  const fileKey = secret ? derive('file') : null;
  const hashKey = derive('hash');
  // Names the key a value was written with, so a wrong key gives a clear message (and keys can be rotated later).
  const keyId = secret ? derive('id').toString('hex').slice(0, 8) : null;
  const pii = new Set(piiFields || []);

  function seal(value) {
    if (!valueKey) return value;
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', valueKey, iv);
    const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
    return `${PREFIX}${keyId}:${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')}`;
  }
  function open(stored) {
    if (typeof stored !== 'string' || !stored.startsWith(PREFIX)) return stored;
    const [, id, data] = stored.split(':');
    if (id !== keyId) throw new Error('This value was encrypted with another DATABRIDGE_PII_KEY.');
    const buf = Buffer.from(data, 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', valueKey, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
  }
  // A record keeps its ordinary fields readable; the personal ones go into one encrypted value.
  function sealRecord(rec) {
    if (!valueKey) return rec;
    const open_ = {}, secretPart = {};
    for (const [k, v] of Object.entries(rec)) (pii.has(k) ? secretPart : open_)[k] = v;
    return Object.keys(secretPart).length ? { ...open_, [SEALED]: seal(secretPart) } : open_;
  }
  function openRecord(stored) {
    if (!stored || !stored[SEALED]) return stored;
    const { [SEALED]: s, ...rest } = stored;
    return { ...rest, ...open(s) };
  }
  // kind keeps hashes of different things apart ("nin", "person", ...).
  const hash = (kind, text) => crypto.createHmac('sha256', hashKey).update(`${kind}\0${text}`).digest('base64url');

  return { seal, open, sealRecord, openRecord, hash, fileKey, enabled: !!secret };
}

module.exports = { createCrypto };
