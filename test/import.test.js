// import.js has no coverage today despite being the entire job-sheet import path (README's
// "Importing a job from a job costing sheet" section). These are pure functions - no DB, no
// server - so they're cheap to test directly against the real sample sheet already in the repo.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseJobSheet } = require('../import');

test('parseJobSheet reads all fields from the standard job costing sheet template', () => {
  const buffer = fs.readFileSync(
    path.join(__dirname, '..', 'J56056 Beehive Carlisle - Clean Kitchen.xlsx')
  );
  const parsed = parseJobSheet(buffer);
  assert.deepEqual(parsed, {
    jobReference: 'J5606',
    client: 'Greene King',
    location: 'Beehive Carlisle',
    dateWon: '2025-12-11',
    value: 2991.6,
    employeeName: 'Declan',
    description: 'Clean Kitchen',
  });
});

test('parseJobSheet does not throw on an empty workbook, and returns blank/empty fields', () => {
  const XLSX = require('xlsx');
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([[]]);
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  const parsed = parseJobSheet(buffer);
  assert.equal(parsed.jobReference, '');
  assert.equal(parsed.client, '');
  assert.equal(parsed.location, '');
  assert.equal(parsed.dateWon, '');
  assert.equal(parsed.value, '');
  assert.equal(parsed.employeeName, '');
  assert.equal(parsed.description, '');
});
