import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mergeProduct, diffProduct, applyRows, renderPullRequestBody, formatValue, duplicateCodes, removedFromList } from '../lib/merge.js';
import { validateProducts } from '../../app/src/validate.js';
import { productsDifferingBetween } from '../lib/github.js';

const SEED = JSON.parse(readFileSync(fileURLToPath(new URL('../../app/products.json', import.meta.url)), 'utf8'));

const row = (code, eligibility, extra = {}) => ({ code, name: extra.name, status: extra.status, eligibility, blanks: extra.blanks ?? [] });

test('a value in the sheet overrides the stored value', () => {
  const target = SEED.ICICI_TL_01.eligibility.entryAge.min + 1;
  const { product } = mergeProduct(SEED.ICICI_TL_01, { eligibility: { entryAge: { min: target } } });
  assert.equal(product.eligibility.entryAge.min, target);
});

test('a field the sheet does not mention is preserved', () => {
  const before = SEED.ICICI_TL_01.eligibility;
  const { product } = mergeProduct(SEED.ICICI_TL_01, { eligibility: { entryAge: { min: before.entryAge.min + 1 } } });
  assert.equal(product.eligibility.entryAge.max, before.entryAge.max, 'max age must survive a partial sheet');
  assert.deepEqual(product.eligibility.annualIncome, before.annualIncome);
  assert.deepEqual(product.eligibility.smoker, before.smoker);
});

test('a blank cell on an existing product keeps the stored value and says so', () => {
  const storedMax = SEED.ICICI_TL_01.eligibility.entryAge.max;
  const { product, notes } = mergeProduct(SEED.ICICI_TL_01, {
    eligibility: { entryAge: { min: SEED.ICICI_TL_01.eligibility.entryAge.min + 1 } },
    blanks: [{ field: 'entryAge.max', cell: 'D2' }],
  });
  assert.equal(product.eligibility.entryAge.max, storedMax);
  assert.equal(notes.length, 1);
  assert.match(notes[0].message, /left empty in D2/);
  assert.match(notes[0].message, new RegExp(`keeping the stored value of ${storedMax}`));
});

test('a blank cell on a new product leaves the parameter unset and says so', () => {
  const { product, notes } = mergeProduct(null, {
    name: 'New Plan',
    eligibility: { entryAge: { min: 21, max: 60 } },
    blanks: [{ field: 'annualIncome.min', cell: 'J7' }],
  });
  assert.equal(product.eligibility.annualIncome, undefined);
  assert.match(notes[0].message, /will not restrict it/);
});

test('a new product defaults to draft rather than going live unreviewed', () => {
  const { product } = mergeProduct(null, { name: 'New Plan', eligibility: {} });
  assert.equal(product.status, 'draft');
});

test('a policy term list replaces rather than accumulates', () => {
  const { product } = mergeProduct(SEED.ICICI_TL_01, { eligibility: { policyTerm: { allowed: [10, 15] } } });
  assert.deepEqual(product.eligibility.policyTerm.allowed, [10, 15]);
});

test('an identical sheet produces no changes', () => {
  const changes = diffProduct(SEED.ICICI_TL_01, structuredClone(SEED.ICICI_TL_01));
  assert.deepEqual(changes, []);
});

test('changes are ordered as the schema orders them, not alphabetically', () => {
  // Derived from the stored values, so the test survives the config changing -
  // which is the entire point of this system.
  const after = structuredClone(SEED.ICICI_TL_01);
  after.eligibility.annualIncome.min += 100000;
  after.eligibility.entryAge.min += 1;
  const paths = diffProduct(SEED.ICICI_TL_01, after).map((c) => c.path);
  assert.deepEqual(paths, ['eligibility.entryAge.min', 'eligibility.annualIncome.min']);
});

test('schema-fixed fields are not reported as changes', () => {
  const after = structuredClone(SEED.ICICI_TL_01);
  delete after.eligibility.policyTerm.unit;
  assert.deepEqual(diffProduct(SEED.ICICI_TL_01, after), []);
});

test('applyRows classifies created, updated and unchanged', () => {
  const stored = SEED.ICICI_TL_01.eligibility.entryAge;
  const { results } = applyRows(SEED, [
    row('ICICI_TL_01', { entryAge: { min: stored.min + 1, max: stored.max } }),
    row('ICICI_ULIP_01', structuredClone(SEED.ICICI_ULIP_01.eligibility)),
    row('ICICI_TL_09', { entryAge: { min: 18, max: 60 }, policyTerm: { allowed: [10] },
                         sumAssured: { min: 500000, max: 1000000 } }, { name: 'Brand New' }),
  ]);
  assert.deepEqual(results.map((r) => [r.code, r.status]), [
    ['ICICI_TL_01', 'updated'],
    ['ICICI_ULIP_01', 'unchanged'],
    ['ICICI_TL_09', 'created'],
  ]);
});

test('applyRows does not mutate the config it was given', () => {
  const before = structuredClone(SEED);
  applyRows(SEED, [row('ICICI_TL_01', { entryAge: { min: 30 } })]);
  assert.deepEqual(SEED, before);
});

test('a product not in the sheet is left completely alone', () => {
  const { next } = applyRows(SEED, [row('ICICI_TL_01', { entryAge: { min: SEED.ICICI_TL_01.eligibility.entryAge.min + 1 } })]);
  assert.deepEqual(next.ICICI_ULIP_01, SEED.ICICI_ULIP_01);
  assert.deepEqual(next.ICICI_TL_02, SEED.ICICI_TL_02);
});

test('the merged result still satisfies the schema', () => {
  const { next } = applyRows(SEED, [row('ICICI_TL_01', {
    entryAge: { min: SEED.ICICI_TL_01.eligibility.entryAge.min + 1 },
    policyTerm: { allowed: [10, 15, 20, 30, 35] },
  })]);
  const { ok, errors } = validateProducts(next);
  assert.equal(ok, true, JSON.stringify(errors));
});

test('amounts are rendered the way the product owner wrote them', () => {
  assert.equal(formatValue('eligibility.sumAssured.max', 20000000), '₹2,00,00,000');
  assert.equal(formatValue('eligibility.sumAssured.min', 500000), '₹5,00,000');
  assert.equal(formatValue('eligibility.smoker.allowed', false), 'No');
  assert.equal(formatValue('eligibility.policyTerm.allowed', [10, 15]), '10, 15');
});

test('an unchanged product with an unresolved blank cell is still reported', () => {
  const { results } = applyRows(SEED, [
    row('ICICI_TL_02', structuredClone(SEED.ICICI_TL_02.eligibility), {
      name: SEED.ICICI_TL_02.name,
      status: SEED.ICICI_TL_02.status,
      blanks: [{ field: 'entryAge.max', cell: 'D3' }],
    }),
  ]);
  assert.equal(results[0].status, 'unchanged');
  const body = renderPullRequestBody({ results, sourceFile: 'x.xlsx' });
  assert.match(body, /ICICI_TL_02/);
  assert.match(body, /left empty in D3/);
});

test('the pull request body names unrecognised columns', () => {
  const { results } = applyRows(SEED, [row('ICICI_TL_01', { entryAge: { min: SEED.ICICI_TL_01.eligibility.entryAge.min + 1 } })]);
  const body = renderPullRequestBody({
    results, sourceFile: 'x.xlsx',
    unknownColumns: [{ cell: 'K1', header: 'Max Height (cm)' }],
  });
  assert.match(body, /Max Height \(cm\)/);
  assert.match(body, /K1/);
});

test('a no-op sheet says so plainly instead of opening an empty change', () => {
  const { results } = applyRows(SEED, [
    row('ICICI_ULIP_01', structuredClone(SEED.ICICI_ULIP_01.eligibility), {
      name: SEED.ICICI_ULIP_01.name, status: SEED.ICICI_ULIP_01.status,
    }),
  ]);
  assert.match(renderPullRequestBody({ results, sourceFile: 'x.xlsx' }), /No changes/);
});

test('a hand-built change still gets the schema-fixed fields', () => {
  // A caller can construct eligibility directly instead of going through the
  // spreadsheet parser. The stored config must come out uniform either way.
  const { product } = mergeProduct(null, {
    name: 'Hand Built Plan',
    eligibility: {
      entryAge: { min: 21, max: 60 },
      policyTerm: { allowed: [10, 15] },
      sumAssured: { min: 1000000, max: 10000000 },
    },
  });
  assert.equal(product.eligibility.policyTerm.unit, 'years');
  assert.equal(product.eligibility.sumAssured.currency, 'INR');
});

test('filling defaults does not reorder an existing product\'s fields', () => {
  const { product } = mergeProduct(SEED.ICICI_TL_01, { eligibility: { entryAge: { min: 21 } } });
  assert.deepEqual(Object.keys(product.eligibility.policyTerm), Object.keys(SEED.ICICI_TL_01.eligibility.policyTerm));
  assert.deepEqual(Object.keys(product.eligibility.sumAssured), Object.keys(SEED.ICICI_TL_01.eligibility.sumAssured));
});

test('an open proposal is detected by what it changes, not by its branch name', () => {
  // Branch names truncate and collapse ("-and-3-more"), so overlap is decided by
  // comparing the proposal's config to the base, product by product.
  const base = SEED;
  const head = structuredClone(SEED);
  head.ICICI_TL_01.eligibility.entryAge.min += 1;
  head.ICICI_TL_09 = structuredClone(SEED.ICICI_TL_02);

  assert.deepEqual(productsDifferingBetween(base, head, ['ICICI_TL_01']), ['ICICI_TL_01']);
  assert.deepEqual(productsDifferingBetween(base, head, ['ICICI_TL_09']), ['ICICI_TL_09'],
    'a product the proposal creates counts as touched');
  assert.deepEqual(productsDifferingBetween(base, head, ['ICICI_TL_02', 'ICICI_ULIP_01']), [],
    'products the proposal leaves alone do not count');
});

test('reformatting alone is not treated as an overlapping change', () => {
  // The base and a proposal can be byte-different and semantically identical.
  // Overlap is decided on parsed values, so formatting never triggers a false refusal.
  const base = SEED;
  const head = JSON.parse(JSON.stringify(SEED, null, 4));
  assert.deepEqual(productsDifferingBetween(base, head, Object.keys(SEED)), []);
});

test('two rows for one product are detected rather than silently resolved', () => {
  const rows = [
    { code: 'ICICI_TL_01', rowNumber: 2, eligibility: { entryAge: { min: 25 } } },
    { code: 'ICICI_TL_02', rowNumber: 3, eligibility: { entryAge: { min: 18 } } },
    { code: 'ICICI_TL_01', rowNumber: 7, eligibility: { entryAge: { min: 40 } } },
  ];
  assert.deepEqual(duplicateCodes(rows), [{ code: 'ICICI_TL_01', locations: ['row 2', 'row 7'] }]);
});

test('two sheets contradicting each other name the sheet, not just the row', () => {
  // "rows 2 and 2" is useless. When several sheets arrive together the source has to
  // travel with the row number or the message cannot be acted on.
  const duplicates = duplicateCodes([
    { code: 'ICICI_TL_01', source: 'term-life.xlsx', rowNumber: 2, eligibility: { entryAge: { min: 21 } } },
    { code: 'ICICI_TL_01', source: 'corrections.xlsx', rowNumber: 2, eligibility: { entryAge: { min: 25 } } },
  ]);
  assert.deepEqual(duplicates, [{
    code: 'ICICI_TL_01',
    locations: ['term-life.xlsx row 2', 'corrections.xlsx row 2'],
  }]);
});

test('a sheet with one row per product reports no duplicates', () => {
  assert.deepEqual(duplicateCodes([
    { code: 'ICICI_TL_01', rowNumber: 2 },
    { code: 'ICICI_TL_02', rowNumber: 3 },
  ]), []);
});

test('rows without a code are not counted as duplicates of each other', () => {
  assert.deepEqual(duplicateCodes([{ rowNumber: 2 }, { rowNumber: 3 }]), []);
});

test('several sheets at once are each credited in the pull request', () => {
  const { results } = applyRows(SEED, [
    { code: 'ICICI_TL_01', source: 'a.xlsx', eligibility: { entryAge: { min: SEED.ICICI_TL_01.eligibility.entryAge.min + 1 } } },
    { code: 'ICICI_TL_20', source: 'b.xlsx', name: 'Second Sheet Plan',
      eligibility: { entryAge: { min: 30, max: 60 }, policyTerm: { allowed: [10] }, sumAssured: { min: 100000, max: 500000 } } },
  ]);
  const body = renderPullRequestBody({ results, sourceFile: ['a.xlsx', 'b.xlsx'] });
  assert.match(body, /Applied from 2 spreadsheets/);
  assert.match(body, /ICICI_TL_01.*from `a\.xlsx`/);
  assert.match(body, /ICICI_TL_20.*from `b\.xlsx`/);
});

test('a single sheet is not annotated with its own name on every heading', () => {
  const { results } = applyRows(SEED, [
    { code: 'ICICI_TL_01', source: 'only.xlsx', eligibility: { entryAge: { min: SEED.ICICI_TL_01.eligibility.entryAge.min + 1 } } },
  ]);
  const body = renderPullRequestBody({ results, sourceFile: 'only.xlsx' });
  assert.match(body, /Applied from `only\.xlsx`/);
  assert.doesNotMatch(body, /— from `only\.xlsx`/);
});

test('a product repeated identically across two sheets is not a contradiction', () => {
  // A corrections sheet often repeats rows it does not change. Refusing that would be
  // pedantry the product owner cannot act on.
  const identical = { name: 'ICICI Term Life Plus', eligibility: { entryAge: { min: 21, max: 65 } } };
  assert.deepEqual(duplicateCodes([
    { code: 'ICICI_TL_01', source: 'a.xlsx', rowNumber: 2, ...identical },
    { code: 'ICICI_TL_01', source: 'b.xlsx', rowNumber: 5, ...identical },
  ]), []);
});

test('a product repeated with different values across two sheets is refused', () => {
  assert.deepEqual(duplicateCodes([
    { code: 'ICICI_TL_01', source: 'a.xlsx', rowNumber: 2, eligibility: { entryAge: { min: 21, max: 65 } } },
    { code: 'ICICI_TL_01', source: 'b.xlsx', rowNumber: 5, eligibility: { entryAge: { min: 21, max: 70 } } },
  ]), [{ code: 'ICICI_TL_01', locations: ['a.xlsx row 2', 'b.xlsx row 5'] }]);
});

test('a policy term dropped by an out-of-date sheet is called out, not just diffed', () => {
  const stored = SEED.ICICI_TL_01.eligibility.policyTerm.allowed;
  const shortened = stored.slice(0, -1);
  const { results } = applyRows(SEED, [
    { code: 'ICICI_TL_01', rowNumber: 2, eligibility: { policyTerm: { allowed: shortened } } },
  ]);
  const body = renderPullRequestBody({ results, sourceFile: 'stale.xlsx' });
  assert.match(body, new RegExp(`\\*\\*${stored.at(-1)}\\*\\* is no longer offered`));
});

test('a list that only gains values raises no removal warning', () => {
  const stored = SEED.ICICI_TL_01.eligibility.policyTerm.allowed;
  const { results } = applyRows(SEED, [
    { code: 'ICICI_TL_01', rowNumber: 2, eligibility: { policyTerm: { allowed: [...stored, 40] } } },
  ]);
  assert.doesNotMatch(renderPullRequestBody({ results, sourceFile: 'x.xlsx' }), /no longer offered/);
});

test('removedFromList ignores values that are not lists', () => {
  assert.deepEqual(removedFromList({ from: 18, to: 21 }), []);
  assert.deepEqual(removedFromList({ from: [10, 15, 20], to: [10, 20] }), ['15']);
  assert.deepEqual(removedFromList({ from: ['single', 'regular'], to: ['regular'] }), ['single']);
});
