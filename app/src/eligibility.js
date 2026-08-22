/**
 * The runtime the UI talks to.
 *
 * This file contains logic and is never written by the sync agent. The agent's
 * entire write surface is products.json next door. Anything that changes what a
 * product will and will not sell is a data change, reviewable by the person who
 * asked for it.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CONFIG_PATH = fileURLToPath(new URL('../products.json', import.meta.url));

let cache = null;

export function loadProducts({ reload = false } = {}) {
  if (cache && !reload) return cache;
  cache = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  return cache;
}

export function listProducts() {
  return Object.entries(loadProducts()).map(([code, p]) => ({
    code,
    name: p.name,
    status: p.status,
  }));
}

export function getProduct(code) {
  return loadProducts()[code] ?? null;
}

/**
 * Apply a product's configured eligibility constraints to an applicant.
 *
 * Every rejection carries a machine-readable reason code so the UI can show the
 * applicant something useful rather than a bare "not eligible".
 *
 * @returns {{ eligible: boolean, reasons: {code: string, message: string}[] }}
 */
export function checkEligibility(productCode, applicant) {
  const product = getProduct(productCode);
  if (!product) {
    return { eligible: false, reasons: [{ code: 'UNKNOWN_PRODUCT', message: `No product ${productCode}` }] };
  }
  if (product.status !== 'active') {
    return {
      eligible: false,
      reasons: [{ code: 'PRODUCT_NOT_ACTIVE', message: `${product.name} is ${product.status}` }],
    };
  }

  const e = product.eligibility;
  const reasons = [];

  if (applicant.age < e.entryAge.min) {
    reasons.push({ code: 'AGE_BELOW_MIN', message: `Minimum entry age is ${e.entryAge.min}` });
  }
  if (applicant.age > e.entryAge.max) {
    reasons.push({ code: 'AGE_ABOVE_MAX', message: `Maximum entry age is ${e.entryAge.max}` });
  }

  if (!e.policyTerm.allowed.includes(applicant.policyTerm)) {
    reasons.push({
      code: 'TERM_NOT_OFFERED',
      message: `Available policy terms: ${e.policyTerm.allowed.join(', ')} years`,
    });
  }

  if (applicant.sumAssured < e.sumAssured.min) {
    reasons.push({ code: 'SUM_ASSURED_BELOW_MIN', message: `Minimum sum assured is ${e.sumAssured.min}` });
  }
  if (applicant.sumAssured > e.sumAssured.max) {
    reasons.push({ code: 'SUM_ASSURED_ABOVE_MAX', message: `Maximum sum assured is ${e.sumAssured.max}` });
  }

  // The optional three. Absent from config means the product does not constrain it.
  if (e.premiumPaymentTerm && applicant.premiumPaymentTerm !== undefined) {
    if (!e.premiumPaymentTerm.allowed.includes(applicant.premiumPaymentTerm)) {
      reasons.push({
        code: 'PREMIUM_TERM_NOT_OFFERED',
        message: `Available premium payment terms: ${e.premiumPaymentTerm.allowed.join(', ')}`,
      });
    }
  }

  if (e.smoker && e.smoker.allowed === false && applicant.smoker === true) {
    reasons.push({ code: 'SMOKER_NOT_ELIGIBLE', message: 'This product is not available to smokers' });
  }

  if (e.annualIncome && applicant.annualIncome < e.annualIncome.min) {
    reasons.push({
      code: 'INCOME_BELOW_MIN',
      message: `Minimum annual income is ${e.annualIncome.min}`,
    });
  }

  return { eligible: reasons.length === 0, reasons };
}
