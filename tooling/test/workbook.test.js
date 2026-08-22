import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { parseWorkbook, toEligibility, COLUMN_VOCABULARY } from '../lib/workbook.js';

const GOOD = fileURLToPath(new URL('../../fixtures/product-updates-2026-Q3.xlsx', import.meta.url));
const BROKEN = fileURLToPath(new URL('../../fixtures/product-updates-broken.xlsx', import.meta.url));

const byCode = (rows) => Object.fromEntries(rows.map((r) => [r.code, r]));

/**
 * Write a one-off workbook so header handling can be tested without a fixture file.
 * @param {string[]} headers
 * @param {any[][]} rows one array per spreadsheet row
 */
async function withWorkbook(headers, rows, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'pcs-'));
  const path = join(dir, 'sheet.xlsx');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Eligibility');
  sheet.addRow(headers);
  for (const row of rows) sheet.addRow(row);
  await workbook.xlsx.writeFile(path);
  try {
    return await fn(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const BASIC_HEADERS = ['Product Code', 'Min Age', 'Max Age', 'Policy Term', 'Min SA', 'Max SA'];

test('the quarterly fixture parses with no errors', async () => {
  const { rows, unknownColumns } = await parseWorkbook(GOOD);
  assert.equal(rows.length, 4);
  assert.deepEqual(unknownColumns, []);
  assert.deepEqual(rows.flatMap((r) => r.errors), []);
});

test('Indian shorthand reaches the config as plain integers', async () => {
  const rows = byCode((await parseWorkbook(GOOD)).rows);
  const tl01 = toEligibility(rows.ICICI_TL_01.values);
  assert.equal(tl01.sumAssured.min, 500000);      // "5L"
  assert.equal(tl01.sumAssured.max, 20000000);    // "2Cr"
  assert.equal(tl01.annualIncome.min, 300000);    // "3,00,000"
  assert.equal(toEligibility(rows.ICICI_ULIP_01.values).sumAssured.max, 100000000); // "10Cr"
});

test('units the schema requires are supplied by the parser, not the sheet', async () => {
  const eligibility = toEligibility(byCode((await parseWorkbook(GOOD)).rows).ICICI_TL_01.values);
  assert.equal(eligibility.policyTerm.unit, 'years');
  assert.equal(eligibility.sumAssured.currency, 'INR');
});

test('a blank cell is reported with its address rather than silently dropped', async () => {
  const row = byCode((await parseWorkbook(GOOD)).rows).ICICI_TL_02;
  const blank = row.blanks.find((b) => b.field === 'entryAge.max');
  assert.ok(blank, `expected entryAge.max to be blank, got ${JSON.stringify(row.blanks)}`);
  assert.match(blank.cell, /^[A-Z]+\d+$/);
  assert.equal(row.values['entryAge.max'], undefined);
});

test('an unreadable cell fails at the cell, naming the cell', async () => {
  const row = byCode((await parseWorkbook(BROKEN)).rows).ICICI_TL_05;
  const amount = row.errors.find((e) => /amount/.test(e.message));
  assert.ok(amount, JSON.stringify(row.errors));
  assert.equal(amount.cell, 'G5');
  assert.match(amount.message, /about two crore/);
});

test('one bad cell does not discard the rest of the row', async () => {
  const row = byCode((await parseWorkbook(BROKEN)).rows).ICICI_TL_05;
  assert.equal(row.errors.length, 2);
  assert.equal(row.values['entryAge.min'], 25);
  assert.deepEqual(row.values['policyTerm.allowed'], [10, 15]);
});

test('columns are matched by name, in any order', async () => {
  await withWorkbook(
    ['Smoker', 'Plan Code', 'Age To', 'Lifeterm', 'Age From', 'SA Min', 'SA Max'],
    [['No', 'ICICI_TL_07', 60, '10,15', 21, '5L', '50L']],
    async (path) => {
      const { rows, unknownColumns } = await parseWorkbook(path);
      assert.deepEqual(unknownColumns, []);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].code, 'ICICI_TL_07');
      assert.equal(rows[0].values['entryAge.min'], 21);
      assert.equal(rows[0].values['entryAge.max'], 60);
      assert.deepEqual(rows[0].values['policyTerm.allowed'], [10, 15]);
      assert.equal(rows[0].values['smoker.allowed'], false);
      assert.equal(rows[0].values['sumAssured.max'], 5000000);
    },
  );
});

test('an unrecognised column is surfaced, not ignored', async () => {
  await withWorkbook(
    [...BASIC_HEADERS, 'Max Height (cm)'],
    [['ICICI_TL_08', 18, 60, '10,15', '5L', '50L', 200]],
    async (path) => {
      const { rows, unknownColumns } = await parseWorkbook(path);
      assert.equal(unknownColumns.length, 1);
      assert.equal(unknownColumns[0].header, 'Max Height (cm)');
      assert.equal(rows[0].code, 'ICICI_TL_08'); // the rest of the row still parses
    },
  );
});

test('a lowercase product code is normalised', async () => {
  await withWorkbook(BASIC_HEADERS, [['icici_tl_09', 18, 60, '10,15', '5L', '50L']], async (path) => {
    const { rows } = await parseWorkbook(path);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].code, 'ICICI_TL_09');
  });
});

test('a blank spacer row between products is skipped', async () => {
  await withWorkbook(
    BASIC_HEADERS,
    [
      ['ICICI_TL_10', 18, 60, '10,15', '5L', '50L'],
      [null, null, null, null, null, null],
      ['ICICI_TL_11', 21, 55, '10,20', '5L', '50L'],
    ],
    async (path) => {
      const { rows } = await parseWorkbook(path);
      assert.deepEqual(rows.map((r) => r.code), ['ICICI_TL_10', 'ICICI_TL_11']);
    },
  );
});

test('a row with values but no product code is an error, not a silent skip', async () => {
  await withWorkbook(BASIC_HEADERS, [[null, 18, 60, '10,15', '5L', '50L']], async (path) => {
    const { rows } = await parseWorkbook(path);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].errors.some((e) => /no product code/.test(e.message)));
  });
});

test('the vocabulary covers every eligibility parameter in the schema', () => {
  const fields = new Set(COLUMN_VOCABULARY.map((c) => c.field));
  for (const required of [
    'code', 'entryAge.min', 'entryAge.max', 'policyTerm.allowed',
    'sumAssured.min', 'sumAssured.max', 'premiumPaymentTerm.allowed',
    'smoker.allowed', 'annualIncome.min',
  ]) {
    assert.ok(fields.has(required), `no column vocabulary for ${required}`);
  }
});
