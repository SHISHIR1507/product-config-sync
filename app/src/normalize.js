/**
 * Coercion of spreadsheet cell values into the types products.schema.json expects.
 *
 * Every function returns { ok: true, value } or { ok: false, reason }, so the caller
 * can collect several failures and report them all against their originating cells
 * instead of throwing on the first one.
 *
 * These are deterministic. The Skill tells Claude that "5L" means five lakh; this
 * module is what actually converts it, so the conversion cannot drift between runs.
 */

const TRUE_TOKENS = new Set(['y', 'yes', 'true', '1', 'allowed', 'permitted']);
const FALSE_TOKENS = new Set(['n', 'no', 'false', '0', 'not allowed', 'na', 'n/a', '-']);

/** Indian shorthand: 5L / 5 lakh / 2Cr / 2 crore, plus ₹ and grouping separators. */
const AMOUNT_SUFFIXES = [
  { re: /\s*(?:cr|crores?)\.?$/i, multiplier: 10000000 },
  { re: /\s*(?:l|lacs?|lakhs?)\.?$/i, multiplier: 100000 },
  { re: /\s*(?:k|thousand)\.?$/i, multiplier: 1000 },
];

function blank(raw) {
  return raw === null || raw === undefined || String(raw).trim() === '';
}

export function parseAmount(raw) {
  if (blank(raw)) return { ok: false, reason: 'empty' };
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { ok: true, value: Math.round(raw) } : { ok: false, reason: 'not a finite number' };
  }

  let text = String(raw).trim().replace(/[₹$,\s]/g, ' ').replace(/\s+/g, ' ').trim();
  let multiplier = 1;

  for (const { re, multiplier: m } of AMOUNT_SUFFIXES) {
    if (re.test(text)) {
      multiplier = m;
      text = text.replace(re, '').trim();
      break;
    }
  }

  // Indian grouping ("5,00,000") is already stripped above; re-join any residual spaces.
  const digits = text.replace(/\s/g, '');
  if (!/^\d+(\.\d+)?$/.test(digits)) {
    return { ok: false, reason: `cannot read "${raw}" as an amount` };
  }

  const value = Math.round(Number(digits) * multiplier);
  if (!Number.isSafeInteger(value)) return { ok: false, reason: `"${raw}" is out of range` };
  return { ok: true, value };
}

export function parseBoolean(raw) {
  if (blank(raw)) return { ok: false, reason: 'empty' };
  if (typeof raw === 'boolean') return { ok: true, value: raw };

  const token = String(raw).trim().toLowerCase();
  if (TRUE_TOKENS.has(token)) return { ok: true, value: true };
  if (FALSE_TOKENS.has(token)) return { ok: true, value: false };
  return { ok: false, reason: `cannot read "${raw}" as yes/no` };
}

export function parseInteger(raw) {
  if (blank(raw)) return { ok: false, reason: 'empty' };
  if (typeof raw === 'number') {
    return Number.isInteger(raw) ? { ok: true, value: raw } : { ok: false, reason: `"${raw}" is not a whole number` };
  }

  const text = String(raw).trim().replace(/[,\s]/g, '');
  if (!/^-?\d+$/.test(text)) return { ok: false, reason: `cannot read "${raw}" as a whole number` };
  return { ok: true, value: Number(text) };
}

/**
 * "10,15,20" / "10 / 15 / 20" / "10; 15; 20" / "10 years, 15 years" -> [10, 15, 20]
 * Order is preserved after de-duplication so the diff against stored config is stable.
 */
export function parseIntegerList(raw) {
  if (blank(raw)) return { ok: false, reason: 'empty' };

  const parts = String(raw)
    .replace(/\b(?:years?|yrs?)\b/gi, '')
    .split(/[,;/|]| and /i)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0) return { ok: false, reason: `cannot read "${raw}" as a list` };

  const values = [];
  for (const part of parts) {
    const parsed = parseInteger(part);
    if (!parsed.ok) return { ok: false, reason: `"${part}" in "${raw}" is not a whole number` };
    if (!values.includes(parsed.value)) values.push(parsed.value);
  }
  return { ok: true, value: values };
}

/** Token list for premium payment term, which is an enum of strings rather than integers. */
export function parseTokenList(raw) {
  if (blank(raw)) return { ok: false, reason: 'empty' };

  const values = [];
  for (const part of String(raw).split(/[,;/|]| and /i).map((p) => p.trim()).filter(Boolean)) {
    const token = part.toLowerCase().replace(/\b(?:years?|yrs?|pay)\b/gi, '').trim();
    if (token && !values.includes(token)) values.push(token);
  }
  if (values.length === 0) return { ok: false, reason: `cannot read "${raw}" as a list` };
  return { ok: true, value: values };
}

/** Header matching is by name, never by column index — product owners reorder columns. */
export function normaliseHeader(header) {
  return String(header ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
