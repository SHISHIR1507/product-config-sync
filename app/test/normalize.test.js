import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAmount, parseBoolean, parseInteger, parseIntegerList, parseTokenList, normaliseHeader,
} from '../src/normalize.js';

test('parseAmount reads Indian shorthand and grouping', () => {
  const cases = [
    ['5L', 500000], ['25L', 2500000], ['5 lakh', 500000], ['5 Lakhs', 500000],
    ['2Cr', 20000000], ['2 Crore', 20000000], ['1.5Cr', 15000000],
    ['5,00,000', 500000], ['₹ 25,00,000', 2500000], ['500000', 500000], [500000, 500000],
  ];
  for (const [input, expected] of cases) {
    const r = parseAmount(input);
    assert.equal(r.ok, true, `${input} should parse`);
    assert.equal(r.value, expected, `${input} -> ${expected}`);
  }
});

test('parseAmount refuses what it cannot read rather than guessing', () => {
  for (const input of ['garbage', '', null, undefined, 'approx 5L-ish']) {
    assert.equal(parseAmount(input).ok, false, `${input} should not parse`);
  }
});

test('parseBoolean accepts the spellings product owners actually type', () => {
  for (const t of ['Y', 'y', 'Yes', 'YES', 'true', 'TRUE', '1', 'Allowed']) {
    assert.deepEqual(parseBoolean(t), { ok: true, value: true }, t);
  }
  for (const f of ['N', 'No', 'FALSE', '0', 'Not allowed', 'N/A', '-']) {
    assert.deepEqual(parseBoolean(f), { ok: true, value: false }, f);
  }
  assert.equal(parseBoolean('maybe').ok, false);
});

test('parseInteger tolerates separators but not decimals', () => {
  assert.equal(parseInteger(' 18 ').value, 18);
  assert.equal(parseInteger('1,00,000').value, 100000);
  assert.equal(parseInteger('18.5').ok, false);
});

test('parseIntegerList handles the separators seen in real sheets', () => {
  for (const input of ['10,15,20,30', '10 / 15 / 20 / 30', '10; 15; 20; 30', '10,15,20,30 years']) {
    assert.deepEqual(parseIntegerList(input).value, [10, 15, 20, 30], input);
  }
});

test('parseIntegerList de-duplicates but preserves order, so diffs stay stable', () => {
  assert.deepEqual(parseIntegerList('10,15,10,20').value, [10, 15, 20]);
});

test('parseIntegerList reports which element failed', () => {
  const r = parseIntegerList('10, fifteen, 20');
  assert.equal(r.ok, false);
  assert.match(r.reason, /fifteen/);
});

test('parseTokenList lowercases and strips noise words', () => {
  assert.deepEqual(parseTokenList('Single / 10 years / Regular').value, ['single', '10', 'regular']);
});

test('normaliseHeader matches headers by meaning, not by column position', () => {
  const variants = ['Min Age', 'min age', 'Min. Age', 'MIN_AGE', ' Min   Age '];
  const normalised = new Set(variants.map(normaliseHeader));
  assert.equal(normalised.size, 1, [...normalised].join(' | '));
});
