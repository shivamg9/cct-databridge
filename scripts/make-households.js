// Synthetic households in the import template's layout: complete households, one head each, unique NINs that
// start with 99 (test data only). Used by the tests, the benchmark and for trying an upload by hand:
//
//   node scripts/make-households.js 4000 households-4000.csv [first number]
//
// Give another first number for a second file with other people in it.
'use strict';
const fs = require('node:fs');
const SCHEMA = require('../prototype/schema.js');

const COLUMNS = SCHEMA.fields.filter((f) => f.fill === 'source').map((f) => f.name);
const GIVEN = ['Amina', 'Chinedu', 'Funke', 'Tobi', 'Ada', 'Musa', 'Kemi', 'Ibrahim', 'Ngozi', 'Yusuf', 'Halima', 'Emeka'];
const FAMILY = ['Testperson', 'Okafor', 'Bello', 'Adeyemi', 'Danjuma', 'Eze', 'Lawal', 'Nwosu', 'Sani', 'Balogun'];
const pad = (n, w) => String(n).padStart(w, '0');

// Member m of household h. Every value follows from (h, m), so the same numbers always give the same person.
function member(h, m, size) {
  const n = h * 10 + m;
  const adult = m < 2;
  return {
    nsr_household_serial: `SYN-HH-${pad(h, 7)}`, household_address: `${1 + (h % 80)} Market Road`, consent_to_share_data: '1',
    state_id: 'NG-KN', state_name: 'Kano', lga_id: `NG-KN-${pad(1 + (h % 44), 2)}`, lga_name: `Test LGA ${1 + (h % 44)}`, ward: `Ward ${1 + (h % 12)}`, community: 'Sample Community',
    latitude: '9.0765', longitude: '7.3986', roof_material: '1', rooms_occupied: String(1 + (h % 4)),
    given_name: GIVEN[(h + m) % GIVEN.length], family_name: FAMILY[h % FAMILY.length],
    birth_date: `${adult ? 1960 + (h % 35) : 2008 + (n % 14)}-${pad(1 + (n % 12), 2)}-${pad(1 + (n % 28), 2)}`,
    gender: String(m % 2), phone_number: adult ? `080${pad(n % 1e8, 8)}` : '', relationship_to_head: m === 0 ? '1' : m === 1 ? '2' : '3', marital_status: adult ? '1' : '5',
    has_valid_nin: '1', nin_type: '1', nin: `99${pad(n, 9)}`, _size: size,
  };
}
// Household h with 1 to 5 members (or the given size).
function household(h, size) {
  const k = size || 1 + (h % 5);
  return Array.from({ length: k }, (_, m) => member(h, m, k));
}
// Yields `rows` members in complete households, starting at household `first`.
function* people(rows, first) {
  for (let h = first || 1, n = 0; n < rows; h++) {
    const members = household(h, Math.min(1 + (h % 5), rows - n));
    n += members.length;
    yield* members;
  }
}
const cell = (v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const line = (o) => COLUMNS.map((c) => cell(String(o[c] === undefined ? '' : o[c]))).join(',');
const csv = (rows) => [COLUMNS.join(','), ...rows.map(line)].join('\r\n') + '\r\n';

async function writeCsv(file, rows, first) {
  const out = fs.createWriteStream(file);
  const write = (s) => (out.write(s) ? null : new Promise((ok) => out.once('drain', ok)));
  await write(COLUMNS.join(',') + '\r\n');
  let part = '', n = 0;
  for (const p of people(rows, first)) {
    part += line(p) + '\r\n';
    if (++n % 500 === 0) { await write(part); part = ''; }
  }
  await write(part);
  await new Promise((ok, no) => out.end((e) => (e ? no(e) : ok())));
}

if (require.main === module) {
  const [rows, file, first] = process.argv.slice(2);
  if (!(Number(rows) > 0) || !file) { console.error('Usage: node scripts/make-households.js <rows> <file.csv> [first household number]'); process.exit(1); }
  writeCsv(file, Number(rows), Number(first) || 1).then(() => console.log(`${rows} rows written to ${file}`));
}

module.exports = { COLUMNS, member, household, people, csv, writeCsv };
