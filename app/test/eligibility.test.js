import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkEligibility, listProducts, getProduct } from '../src/eligibility.js';

const QUALIFYING = { age: 30, policyTerm: 20, sumAssured: 1000000, premiumPaymentTerm: 'regular', smoker: false, annualIncome: 800000 };

/** @returns {string[]} reason codes for a qualifying applicant with one field changed. */
function reasonsWith(overrides, code = 'ICICI_TL_01') {
  return checkEligibility(code, { ...QUALIFYING, ...overrides }).reasons.map((r) => r.code);
}

test('every configured product is listed with a code, name and status', () => {
  // Not a count: products.json is live data and this system exists to add to it.
  // Asserting how many there are today means every successful run breaks the build.
  const products = listProducts();
  assert.ok(products.length > 0);
  for (const p of products) {
    assert.match(p.code, /^[A-Z][A-Z0-9_]+$/);
    assert.ok(p.name?.length > 2, `${p.code} has no name`);
    assert.ok(['active', 'draft', 'withdrawn'].includes(p.status), `${p.code} status ${p.status}`);
  }
  assert.ok(products.some((p) => p.code === 'ICICI_TL_01'), 'the reference product is missing');
});

test('a qualifying applicant is eligible', () => {
  assert.deepEqual(checkEligibility('ICICI_TL_01', QUALIFYING), { eligible: true, reasons: [] });
});

test('an unknown product code does not throw', () => {
  const { eligible, reasons } = checkEligibility('NOPE_00', QUALIFYING);
  assert.equal(eligible, false);
  assert.equal(reasons[0].code, 'UNKNOWN_PRODUCT');
});

test('each configured constraint produces its own reason code', () => {
  assert.deepEqual(reasonsWith({ age: 17 }), ['AGE_BELOW_MIN']);
  assert.deepEqual(reasonsWith({ age: 70 }), ['AGE_ABOVE_MAX']);
  assert.deepEqual(reasonsWith({ policyTerm: 25 }), ['TERM_NOT_OFFERED']);
  assert.deepEqual(reasonsWith({ sumAssured: 100000 }), ['SUM_ASSURED_BELOW_MIN']);
  assert.deepEqual(reasonsWith({ sumAssured: 50000000 }), ['SUM_ASSURED_ABOVE_MAX']);
  assert.deepEqual(reasonsWith({ premiumPaymentTerm: '15' }), ['PREMIUM_TERM_NOT_OFFERED']);
  assert.deepEqual(reasonsWith({ smoker: true }), ['SMOKER_NOT_ELIGIBLE']);
  assert.deepEqual(reasonsWith({ annualIncome: 100000 }), ['INCOME_BELOW_MIN']);
});

test('boundaries are inclusive at both ends', () => {
  const { entryAge, sumAssured } = getProduct('ICICI_TL_01').eligibility;
  assert.deepEqual(reasonsWith({ age: entryAge.min }), []);
  assert.deepEqual(reasonsWith({ age: entryAge.max }), []);
  assert.deepEqual(reasonsWith({ sumAssured: sumAssured.min }), []);
  assert.deepEqual(reasonsWith({ sumAssured: sumAssured.max }), []);
});

test('a parameter the product does not configure is not enforced', () => {
  // ICICI_TL_02 configures no income floor, so a low income cannot reject.
  assert.equal(getProduct('ICICI_TL_02').eligibility.annualIncome, undefined);
  const codes = reasonsWith({ age: 30, policyTerm: 15, sumAssured: 1000000, annualIncome: 1 }, 'ICICI_TL_02');
  assert.deepEqual(codes, []);
});

test('every failure is reported at once, not just the first', () => {
  const codes = reasonsWith({ age: 17, smoker: true, sumAssured: 100 });
  assert.ok(codes.length >= 3, codes.join(','));
});
