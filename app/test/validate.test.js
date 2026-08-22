import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateProducts, findLikelyTypo, PLATFORM_POLICY_TERMS } from '../src/validate.js';

const SEED = JSON.parse(readFileSync(fileURLToPath(new URL('../products.json', import.meta.url)), 'utf8'));

/** Deep clone plus a mutation, so each test starts from a known-good config. */
function mutate(fn) {
  const copy = structuredClone(SEED);
  fn(copy);
  return copy;
}

test('the committed products.json is valid', () => {
  const result = validateProducts(SEED);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.warnings.length, 0);
});

test('products.json is stored in the exact form the server writes', () => {
  // The server commits JSON.stringify(config, null, 2). If the file on disk is
  // formatted any other way, a two-value change produces a whole-file diff and the
  // pull request stops being reviewable.
  const raw = readFileSync(fileURLToPath(new URL('../products.json', import.meta.url)), 'utf8');
  assert.equal(raw, `${JSON.stringify(SEED, null, 2)}\n`,
    'run: node -e "const f=require(\'fs\'),p=\'app/products.json\';f.writeFileSync(p,JSON.stringify(JSON.parse(f.readFileSync(p,\'utf8\')),null,2)+\'\\n\')"');
});

test('schema-fixed fields are present on every stored product', () => {
  for (const [code, product] of Object.entries(SEED)) {
    const e = product.eligibility;
    if (e.policyTerm) assert.equal(e.policyTerm.unit, 'years', `${code} is missing policyTerm.unit`);
    if (e.sumAssured) assert.equal(e.sumAssured.currency, 'INR', `${code} is missing sumAssured.currency`);
  }
});

test('a product may omit the optional parameters', () => {
  // ICICI_TL_02 carries four of the six; that is the four-column sheet case.
  assert.equal(Object.keys(SEED.ICICI_TL_02.eligibility).length, 4);
  assert.equal(validateProducts(SEED).ok, true);
});

test('inverted entry age range is rejected', () => {
  const config = mutate((c) => { c.ICICI_TL_01.eligibility.entryAge = { min: 65, max: 18 }; });
  const { ok, errors } = validateProducts(config);
  assert.equal(ok, false);
  assert.match(errors[0].message, /minimum entry age .* greater than maximum/);
});

test('inverted sum assured range is rejected', () => {
  const config = mutate((c) => { c.ICICI_TL_01.eligibility.sumAssured.min = 999999999; });
  assert.equal(validateProducts(config).ok, false);
});

test('a policy term the platform does not support is rejected', () => {
  assert.ok(!PLATFORM_POLICY_TERMS.includes(12), 'fixture assumes 12 is unsupported');
  const config = mutate((c) => { c.ICICI_TL_01.eligibility.policyTerm.allowed = [10, 12, 20]; });
  const { ok, errors } = validateProducts(config);
  assert.equal(ok, false);
  assert.ok(errors.some((e) => /12/.test(e.message)), JSON.stringify(errors));
});

test('an unknown eligibility parameter is rejected rather than silently stored', () => {
  const config = mutate((c) => { c.ICICI_TL_01.eligibility.heightCm = { min: 150 }; });
  assert.equal(validateProducts(config).ok, false);
});

test('a malformed product code is rejected', () => {
  const config = mutate((c) => { c['icici tl 04'] = structuredClone(c.ICICI_TL_01); });
  assert.equal(validateProducts(config).ok, false);
});

test('a mandatory parameter cannot be dropped', () => {
  const config = mutate((c) => { delete c.ICICI_TL_01.eligibility.sumAssured; });
  assert.equal(validateProducts(config).ok, false);
});

test('an unsellable combination warns without blocking', () => {
  const config = mutate((c) => { c.ICICI_TL_01.eligibility.annualIncome.min = 50000000; });
  const { ok, warnings } = validateProducts(config);
  assert.equal(ok, true, 'a warning must not block the change');
  assert.ok(warnings.some((w) => /no applicant is likely to qualify/.test(w.message)));
});

test('an unsellable draft warns too, since that is when it is worth catching', () => {
  // New products are created as drafts. Gating this on status === 'active' meant it
  // never fired on a brand new product configured wrongly - the whole point.
  const config = mutate((c) => {
    c.ICICI_TL_09 = structuredClone(c.ICICI_TL_01);
    c.ICICI_TL_09.name = 'Unsellable Draft';
    c.ICICI_TL_09.status = 'draft';
    c.ICICI_TL_09.eligibility.annualIncome.min = 50000000;
  });
  const { ok, warnings } = validateProducts(config);
  assert.equal(ok, true);
  assert.ok(warnings.some((w) => w.path.startsWith('ICICI_TL_09') && /qualify/.test(w.message)),
    JSON.stringify(warnings));
});

test('a withdrawn product does not warn about being unsellable', () => {
  const config = mutate((c) => {
    c.ICICI_TL_01.status = 'withdrawn';
    c.ICICI_TL_01.eligibility.annualIncome.min = 50000000;
  });
  assert.deepEqual(validateProducts(config).warnings, []);
});

test('a duplicated product name warns', () => {
  const config = mutate((c) => { c.ICICI_TL_02.name = 'ICICI Term Life Plus'; });
  const { ok, warnings } = validateProducts(config);
  assert.equal(ok, true);
  assert.ok(warnings.some((w) => /already used by/.test(w.message)));
});

test('a mistyped product code is matched to the product it meant', () => {
  const existing = Object.keys(SEED);
  assert.equal(findLikelyTypo('ICICI_TL_1', existing), 'ICICI_TL_01');
  assert.equal(findLikelyTypo('ICICI_TI_01', existing), 'ICICI_TL_01');
});

test('a new product in an existing family is not mistaken for a typo', () => {
  const existing = Object.keys(SEED);
  assert.equal(findLikelyTypo('ICICI_TL_09', existing), null);
  assert.equal(findLikelyTypo('ICICI_ULIP_02', existing), null);
  assert.equal(findLikelyTypo('HDFC_TL_01', existing), null);
});
