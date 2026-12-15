// CSV rows as a stream. file: { stream() } from the file store. Yields arrays of text cells; blank lines are skipped.
'use strict';
const { parse } = require('csv-parse');
const { UnreadableFile } = require('./errors.js');

async function* csvRows(file, limits) {
  const input = file.stream();
  const parser = parse({ bom: true, relax_column_count: true, skip_empty_lines: true, max_record_size: limits.maxRowBytes });
  input.on('error', (e) => parser.destroy(e));
  input.pipe(parser);
  try {
    for await (const row of parser) if (row.some((c) => c.trim() !== '')) yield row;
  } catch (e) {
    if (String(e.code || '').startsWith('CSV_')) throw new UnreadableFile(`The CSV file cannot be read (near line ${e.lines || '?'}). Check for a missing quote.`);
    throw e;
  } finally { input.destroy(); parser.destroy(); }
}

module.exports = { csvRows };
