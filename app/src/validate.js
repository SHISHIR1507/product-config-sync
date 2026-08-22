/**
 * Validation of a complete products.json.
 *
 * Three tiers, run in order and reported together:
 *   1. schema      - shape, types, required fields, platform enums   (ajv)
 *   2. semantic    - relationships a schema cannot express (min < max, ...)
 *   3. cross-product - duplicate names, near-duplicate codes (likely typos)
 *
 * The MCP server imports this module rather than reimplementing it, so the agent
 * and CI agree on exactly one definition of "valid". A config that fails here
 * never reaches a branch.
 */

import Ajv from 'ajv/dist/2020.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const schema = JSON.parse(
  readFileSync(fileURLToPath(new URL('../products.schema.json', import.meta.url)), 'utf8'),
);

const ajv = new Ajv({ allErrors: true, strict: false });
const validateSchema = ajv.compile(schema);

/** Terms the pricing engine and the UI dropdown actually support. Mirrors the schema enum. */
export const PLATFORM_POLICY_TERMS =
  schema.$defs.eligibility.properties.policyTerm.properties.allowed.items.enum;

export const PLATFORM_PREMIUM_TERMS =
  schema.$defs.eligibility.properties.premiumPaymentTerm.properties.allowed.items.enum;

/**
 * Fields the schema fixes and the sheet never carries: policyTerm.unit and
 * sumAssured.currency. Derived from the schema so there is one definition.
 */
export const ELIGIBILITY_DEFAULTS = Object.fromEntries(
  Object.entries(schema.$defs.eligibility.properties)
    .map(([group, groupSchema]) => [
      group,
      Object.fromEntries(
        Object.entries(groupSchema.properties ?? {})
          .filter(([, leaf]) => 'default' in leaf || 'const' in leaf)
          .map(([leaf, leafSchema]) => [leaf, leafSchema.default ?? leafSchema.const]),
      ),
    ])
    .filter(([, defaults]) => Object.keys(defaults).length > 0),
);

/**
 * Fill schema-fixed fields on a partial eligibility object.
 *
 * A change can reach the server without passing through the spreadsheet parser - a
 * caller can construct one directly - and would then be missing the unit and currency
 * the parser supplies. Filling them here means the stored config is uniform whatever
 * route the change took.
 */
export function applyEligibilityDefaults(eligibility) {
  const out = { ...eligibility };
  for (const [group, defaults] of Object.entries(ELIGIBILITY_DEFAULTS)) {
    if (!out[group]) continue;
    // Appended, never prepended: key order is part of the diff a human reads, and
    // reordering an existing product's fields would show it as changed when it is not.
    const filled = { ...out[group] };
    for (const [key, value] of Object.entries(defaults)) {
      if (!(key in filled)) filled[key] = value;
    }
    out[group] = filled;
  }
  return out;
}

/** Sanity envelope for amounts. Not a schema constraint because it is business policy, not shape. */
const SUM_ASSURED_CEILING = 500000000; // ₹50 Cr

function err(path, message) {
  return { severity: 'error', path, message };
}
function warn(path, message) {
  return { severity: 'warning', path, message };
}

function semanticChecks(products) {
  const findings = [];

  for (const [code, product] of Object.entries(products)) {
    const e = product?.eligibility;
    if (!e) continue;

    if (e.entryAge && e.entryAge.min > e.entryAge.max) {
      findings.push(
        err(
          `${code}.eligibility.entryAge`,
          `minimum entry age (${e.entryAge.min}) is greater than maximum entry age (${e.entryAge.max})`,
        ),
      );
    }

    if (e.sumAssured) {
      if (e.sumAssured.min > e.sumAssured.max) {
        findings.push(
          err(
            `${code}.eligibility.sumAssured`,
            `minimum sum assured (${e.sumAssured.min}) is greater than maximum sum assured (${e.sumAssured.max})`,
          ),
        );
      }
      if (e.sumAssured.max > SUM_ASSURED_CEILING) {
        findings.push(
          warn(
            `${code}.eligibility.sumAssured.max`,
            `${e.sumAssured.max} exceeds the usual ₹50 Cr ceiling - confirm this is intended`,
          ),
        );
      }
    }

    if (e.policyTerm?.allowed) {
      const unsupported = e.policyTerm.allowed.filter((t) => !PLATFORM_POLICY_TERMS.includes(t));
      if (unsupported.length > 0) {
        findings.push(
          err(
            `${code}.eligibility.policyTerm.allowed`,
            `policy term(s) ${unsupported.join(', ')} are not supported by the platform. Supported: ${PLATFORM_POLICY_TERMS.join(', ')}`,
          ),
        );
      }
    }

    // A product nobody can qualify for is almost always a data-entry mistake.
    // Not gated on status: new products are created as drafts, which is precisely
    // when this is worth catching - before anyone makes it active.
    if (product.status !== 'withdrawn' && e.annualIncome && e.sumAssured) {
      if (e.annualIncome.min > e.sumAssured.max) {
        findings.push(
          warn(
            `${code}.eligibility`,
            `minimum annual income (${e.annualIncome.min}) exceeds maximum sum assured (${e.sumAssured.max}) - no applicant is likely to qualify`,
          ),
        );
      }
    }
  }

  return findings;
}

function crossProductChecks(products) {
  const findings = [];
  const byName = new Map();

  for (const [code, product] of Object.entries(products)) {
    const key = product?.name?.trim().toLowerCase();
    if (!key) continue;
    if (byName.has(key)) {
      findings.push(
        warn(code, `product name "${product.name}" is already used by ${byName.get(key)}`),
      );
    } else {
      byName.set(key, code);
    }
  }

  return findings;
}

/**
 * @param {object} products parsed products.json
 * @returns {{ ok: boolean, errors: object[], warnings: object[] }}
 */
export function validateProducts(products) {
  const findings = [];

  if (!validateSchema(products)) {
    for (const e of validateSchema.errors ?? []) {
      // ajv reports a propertyNames failure twice: once as the inner pattern check
      // against the whole object, once as the readable outer error. Keep the readable one.
      if (e.schemaPath.includes('/propertyNames/')) continue;
      findings.push(err(formatPath(e.instancePath), describeSchemaError(e, products)));
    }
    // Semantic checks assume a well-formed shape, so stop here.
    return split(findings);
  }

  findings.push(...semanticChecks(products), ...crossProductChecks(products));
  return split(findings);
}

function formatPath(instancePath) {
  return instancePath.replace(/^\//, '').replace(/\//g, '.') || '(root)';
}

/** Walk an ajv instancePath ("/ICICI_TL_01/eligibility/policyTerm/allowed/1") into the data. */
function resolvePath(data, instancePath) {
  let node = data;
  for (const segment of instancePath.split('/').filter(Boolean)) {
    if (node === null || typeof node !== 'object') return undefined;
    node = node[segment];
  }
  return node;
}

/**
 * Ajv's default text ("must be equal to one of the allowed values") is useless to the
 * person who filled in the spreadsheet. Name the offending value and the legal set, so
 * the message can be pasted straight back to them.
 */
/** Never inline a whole config into an error message; a truncated hint is enough. */
function summarise(value, limit = 60) {
  if (value === undefined) return null;
  const text = JSON.stringify(value);
  return text.length <= limit ? text : `${text.slice(0, limit)}...`;
}

function describeSchemaError(e, data) {
  const found = resolvePath(data, e.instancePath);
  const shown = summarise(found);

  if (e.params?.allowedValues) {
    return `${shown ?? 'value'} is not supported (allowed: ${e.params.allowedValues.join(', ')})`;
  }
  if (e.keyword === 'required') {
    return `missing required field "${e.params.missingProperty}"`;
  }
  if (e.keyword === 'additionalProperties') {
    return `unknown field "${e.params.additionalProperty}" - it is not part of the eligibility schema`;
  }
  if (e.keyword === 'propertyNames') {
    return `"${e.params?.propertyName}" is not a valid product code (expected e.g. ICICI_TL_01)`;
  }
  return shown ? `${e.message} (found ${shown})` : e.message;
}

function split(findings) {
  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity === 'warning');
  return { ok: errors.length === 0, errors, warnings };
}

/**
 * Levenshtein distance, used to catch a mistyped product code before it silently
 * creates a duplicate product instead of updating the existing one.
 */
export function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);

  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = curr;
  }
  return prev[n];
}

/**
 * Split ICICI_TL_01 into { family: "ICICI_TL_", sequence: 1, sequenceText: "01" }.
 * Product codes in this catalogue are family + sequence number, and the two halves
 * need different treatment when guessing at typos.
 */
function splitCode(code) {
  const m = /^(.*?)(\d+)$/.exec(code);
  if (!m) return { family: code, sequence: null, sequenceText: '' };
  return { family: m[1], sequence: Number(m[2]), sequenceText: m[2] };
}

/**
 * Guess whether an unknown product code is a mistyped version of an existing one.
 *
 * The distinction that matters: ICICI_TL_1 and ICICI_TL_01 are the same product
 * typed two ways, whereas ICICI_TL_09 is a new product in the same family. Both are
 * one edit away from ICICI_TL_01, so plain edit distance cannot tell them apart.
 *
 * @returns {string|null} an existing code the given one is suspiciously close to.
 */
export function findLikelyTypo(code, existingCodes) {
  if (existingCodes.includes(code)) return null;

  const target = splitCode(code);

  // Same family, same sequence number, different spelling -> the same product, mistyped.
  for (const candidate of existingCodes) {
    const other = splitCode(candidate);
    if (
      other.family === target.family &&
      other.sequence !== null &&
      other.sequence === target.sequence &&
      other.sequenceText !== target.sequenceText
    ) {
      return candidate;
    }
  }

  // Same family, a different sequence number -> a legitimate new sibling product.
  if (target.sequence !== null && existingCodes.some((c) => splitCode(c).family === target.family)) {
    return null;
  }

  // Otherwise fall back to edit distance on the family part.
  let best = null;
  let bestDistance = Infinity;
  for (const candidate of existingCodes) {
    const d = editDistance(target.family, splitCode(candidate).family);
    if (d < bestDistance) {
      bestDistance = d;
      best = candidate;
    }
  }
  return bestDistance > 0 && bestDistance <= 2 ? best : null;
}
