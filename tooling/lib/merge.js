/**
 * Merging a parsed spreadsheet row into the stored product config, and describing
 * the result in language a product owner can check.
 *
 * The merge policy lives here rather than in the Skill because it must hold every
 * time. A prompt is advice; this is enforcement.
 *
 *   Existing product + value in the sheet  -> the sheet wins
 *   Existing product + blank cell          -> keep the stored value, and say so
 *   New product      + blank cell          -> leave unset; the schema decides if
 *                                             that is allowed
 */

import { applyEligibilityDefaults } from '../../app/src/validate.js';

const CURRENCY_FIELDS = new Set([
  'eligibility.sumAssured.min',
  'eligibility.sumAssured.max',
  'eligibility.annualIncome.min',
]);

/** Human labels, so the pull request reads like a sentence rather than a JSON path. */
const FIELD_LABELS = {
  'name': 'Product name',
  'status': 'Status',
  'eligibility.entryAge.min': 'Minimum entry age',
  'eligibility.entryAge.max': 'Maximum entry age',
  'eligibility.policyTerm.allowed': 'Policy terms',
  'eligibility.sumAssured.min': 'Minimum sum assured',
  'eligibility.sumAssured.max': 'Maximum sum assured',
  'eligibility.premiumPaymentTerm.allowed': 'Premium payment terms',
  'eligibility.smoker.allowed': 'Smokers allowed',
  'eligibility.annualIncome.min': 'Minimum annual income',
};

const inr = new Intl.NumberFormat('en-IN');

export function labelFor(path) {
  return FIELD_LABELS[path] ?? path;
}

/** Render a stored value the way the product owner wrote it, not the way JSON stores it. */
export function formatValue(path, value) {
  if (value === undefined) return '(not set)';
  if (CURRENCY_FIELDS.has(path)) return `₹${inr.format(value)}`;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.join(', ');
  return String(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Recursive merge where arrays replace rather than concatenate: a sheet listing
 * "10, 15, 20" means those are the terms, not three more terms.
 */
function deepMerge(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = isPlainObject(value) && isPlainObject(base?.[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

/** Flatten to dotted leaf paths so two configs can be compared field by field. */
function flatten(value, prefix = '', out = {}) {
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, prefix ? `${prefix}.${key}` : key, out);
    }
  } else {
    out[prefix] = value;
  }
  return out;
}

const sameValue = (a, b) =>
  Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((v, i) => v === b[i])
    : a === b;

/** Fields that carry no meaning for a reviewer; the schema fixes them anyway. */
const NOISE = new Set(['eligibility.policyTerm.unit', 'eligibility.sumAssured.currency']);

/**
 * @returns {{path: string, kind: 'added'|'changed'|'removed', from: any, to: any}[]}
 */
export function diffProduct(before, after) {
  const a = flatten(before ?? {});
  const b = flatten(after ?? {});
  const changes = [];

  for (const path of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (NOISE.has(path)) continue;
    if (sameValue(a[path], b[path])) continue;
    const kind = a[path] === undefined ? 'added' : b[path] === undefined ? 'removed' : 'changed';
    changes.push({ path, kind, from: a[path], to: b[path] });
  }

  // Ordered as the schema and the spreadsheet order them, not alphabetically:
  // a reviewer reads "minimum entry age" before "minimum annual income".
  const order = Object.keys(FIELD_LABELS);
  const rank = (path) => {
    const i = order.indexOf(path);
    return i === -1 ? order.length : i;
  };
  return changes.sort((x, y) => rank(x.path) - rank(y.path) || x.path.localeCompare(y.path));
}

/**
 * Apply one parsed row to the stored config.
 *
 * @param {object|null} existing stored product, or null for a new one
 * @param {{name?: string, status?: string, eligibility: object, blanks?: object[]}} incoming
 */
export function mergeProduct(existing, incoming) {
  const notes = [];
  const eligibility = applyEligibilityDefaults(incoming.eligibility ?? {});
  const merged = existing
    ? deepMerge(existing, {
        name: incoming.name ?? existing.name,
        status: incoming.status ?? existing.status,
        eligibility,
      })
    : {
        name: incoming.name,
        status: incoming.status ?? 'draft',
        eligibility,
      };

  for (const blank of incoming.blanks ?? []) {
    const path = `eligibility.${blank.field}`;
    const kept = flatten(merged)[path];
    notes.push(
      existing && kept !== undefined
        ? { path, cell: blank.cell,
            message: `${labelFor(path)} was left empty in ${blank.cell}; keeping the stored value of ${formatValue(path, kept)}.` }
        : { path, cell: blank.cell,
            message: `${labelFor(path)} was left empty in ${blank.cell}; this product will not restrict it.` },
    );
  }

  return { product: merged, notes };
}

/**
 * Product codes appearing on more than one row.
 *
 * Two rows for the same product is not a merge - it is a contradiction, and taking the
 * last one silently discards whatever the first said. Duplicating a row while editing a
 * sheet is an easy thing to do and an impossible thing to notice afterwards.
 *
 * @returns {{code: string, rowNumbers: (number|undefined)[]}[]}
 */
export function duplicateCodes(rows) {
  const seen = new Map();

  for (const row of rows) {
    if (!row.code) continue;
    if (!seen.has(row.code)) seen.set(row.code, []);
    seen.get(row.code).push({
      // "row 2" is ambiguous the moment two sheets are supplied together, so the
      // source travels with it.
      where: row.source ? `${row.source} row ${row.rowNumber ?? '?'}` : `row ${row.rowNumber ?? '?'}`,
      payload: JSON.stringify({ name: row.name, status: row.status, eligibility: row.eligibility ?? {} }),
    });
  }

  return [...seen.entries()]
    .filter(([, entries]) => {
      // Only a disagreement is a problem. A product listed identically in two sheets -
      // a corrections sheet repeating a row it did not change - is not a contradiction,
      // and refusing it would be pedantry the product owner cannot act on.
      if (entries.length < 2) return false;
      return new Set(entries.map((e) => e.payload)).size > 1;
    })
    .map(([code, entries]) => ({ code, locations: entries.map((e) => e.where) }));
}

/**
 * Apply every parsed row to a whole config.
 *
 * @param {object} products current products.json
 * @param {object[]} rows output of parseWorkbook, one entry per product
 * @returns {{next: object, results: object[]}}
 */
export function applyRows(products, rows) {
  const next = structuredClone(products);
  const results = [];

  for (const row of rows) {
    const existing = next[row.code] ?? null;
    const { product, notes } = mergeProduct(existing, {
      name: row.name,
      status: row.status,
      eligibility: row.eligibility,
      blanks: row.blanks,
    });

    const changes = diffProduct(existing, product);
    next[row.code] = product;

    results.push({
      code: row.code,
      name: product.name,
      status: existing ? (changes.length ? 'updated' : 'unchanged') : 'created',
      // Which spreadsheet this product came from. Only meaningful when several were
      // supplied at once, but recording it is what makes the pull request auditable:
      // "where did this number come from" has to have an answer.
      source: row.source ?? null,
      changes,
      notes,
    });
  }

  return { next, results };
}

/**
 * Values a list change drops.
 *
 * Lists replace rather than accumulate, which is the right policy - a sheet listing
 * "10, 15, 20" means those are the terms. The cost is that a sheet written before an
 * option was added removes it silently, and in a diff that looks like any other edit.
 */
export function removedFromList({ from, to }) {
  if (!Array.isArray(from) || !Array.isArray(to)) return [];
  return from.filter((value) => !to.includes(value)).map(String);
}

const STATUS_ICON = { created: '🆕', updated: '✏️', unchanged: '✅' };

/** The pull request body. This is what the product owner reads to confirm the change. */
export function renderPullRequestBody({ results, sourceFile, warnings = [], unknownColumns = [] }) {
  const sources = Array.isArray(sourceFile) ? sourceFile : [sourceFile];
  const lines = [
    sources.length === 1
      ? `Applied from \`${sources[0]}\`.`
      : `Applied from ${sources.length} spreadsheets: ${sources.map((f) => `\`${f}\``).join(', ')}.`,
    '',
  ];

  // Attribute per product only when more than one sheet was involved; on a single
  // sheet it would be noise on every heading.
  const attribute = (result) => (sources.length > 1 && result.source ? ` — from \`${result.source}\`` : '');

  // A product can be unchanged and still worth reporting: a blank cell that kept a
  // stored value is exactly the ambiguity the reviewer needs to see.
  const notable = results.filter((r) => r.status !== 'unchanged' || r.notes.length > 0);
  const quiet = results.filter((r) => r.status === 'unchanged' && r.notes.length === 0);

  if (results.every((r) => r.status === 'unchanged')) {
    lines.push('**No changes.** Every product in the sheet already matches the stored config.', '');
  }

  for (const result of notable) {
    const heading = result.status === 'unchanged' ? 'unchanged, but see below' : result.status;
    lines.push(`### ${STATUS_ICON[result.status]} ${result.name} (\`${result.code}\`) — ${heading}${attribute(result)}`, '');
    for (const change of result.changes) {
      if (change.kind === 'added') {
        lines.push(`- **${labelFor(change.path)}**: set to ${formatValue(change.path, change.to)}`);
      } else if (change.kind === 'removed') {
        lines.push(`- **${labelFor(change.path)}**: removed (was ${formatValue(change.path, change.from)})`);
      } else {
        lines.push(`- **${labelFor(change.path)}**: ${formatValue(change.path, change.from)} → **${formatValue(change.path, change.to)}**`);
        // A shrinking list withdraws something that was on sale. An out-of-date sheet
        // does this without anybody meaning to, and it reads as an ordinary edit in a
        // diff, so it is called out separately.
        for (const removal of removedFromList(change)) {
          lines.push(`  - ⚠️ **${removal}** is no longer offered. Confirm this is intended — a sheet written before it was added would remove it without meaning to.`);
        }
      }
    }
    for (const note of result.notes) lines.push(`- ⚠️ ${note.message}`);
    lines.push('');
  }

  if (quiet.length > 0) {
    lines.push(`Unchanged: ${quiet.map((r) => `\`${r.code}\``).join(', ')}`, '');
  }

  if (unknownColumns.length > 0) {
    lines.push('### ⚠️ Columns that were not recognised', '');
    for (const column of unknownColumns) {
      lines.push(`- \`${column.header}\` (${column.cell}) — ignored, because it is not part of the eligibility schema.`);
    }
    lines.push('');
  }

  if (warnings.length > 0) {
    lines.push('### ⚠️ Validation warnings', '');
    for (const w of warnings) lines.push(`- \`${w.path}\`: ${w.message}`);
    lines.push('');
  }

  lines.push('---', '', 'Generated by the product-config-sync Skill. Review the diff before merging.');
  return lines.join('\n');
}
