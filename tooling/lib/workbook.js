/**
 * Deterministic reading of a product eligibility spreadsheet.
 *
 * This is a tool, not a prompt, on purpose. Converting "5L" to 500000 or
 * "10, 15, 20" to [10, 15, 20] is arithmetic with one right answer; asking a model
 * to do it introduces variance for no benefit. The model's job starts after this
 * module has produced clean, typed values: deciding create-versus-update, applying
 * the merge policy, and explaining the change to a human.
 *
 * Columns are matched by header name, never by position, because product owners
 * reorder and rename them.
 */

import ExcelJS from 'exceljs';
import {
  parseAmount, parseBoolean, parseInteger, parseIntegerList, parseTokenList, normaliseHeader,
} from '../../app/src/normalize.js';

const identity = (raw) => ({ ok: true, value: String(raw).trim() });

/**
 * The accepted spelling of every column. SKILL.md documents this table for Claude;
 * this array is what actually does the matching, so the two cannot disagree about
 * more than wording.
 */
export const COLUMN_VOCABULARY = [
  { field: 'code', parse: identity, required: true,
    headers: ['product code', 'code', 'product id', 'plan code'] },
  { field: 'name', parse: identity,
    headers: ['product name', 'name', 'product', 'plan name'] },
  { field: 'status', parse: identity,
    headers: ['status', 'product status'] },
  { field: 'entryAge.min', parse: parseInteger,
    headers: ['min age', 'minimum age', 'min entry age', 'entry age min', 'age from'] },
  { field: 'entryAge.max', parse: parseInteger,
    headers: ['max age', 'maximum age', 'max entry age', 'entry age max', 'age to'] },
  { field: 'policyTerm.allowed', parse: parseIntegerList,
    headers: ['policy term', 'policy terms', 'policy term years', 'term', 'terms',
              'lifeterm', 'life term', 'term years', 'policy term brackets'] },
  { field: 'sumAssured.min', parse: parseAmount,
    headers: ['min sum assured', 'minimum sum assured', 'sum assured min', 'min sa', 'sa min'] },
  { field: 'sumAssured.max', parse: parseAmount,
    headers: ['max sum assured', 'maximum sum assured', 'sum assured max', 'max sa', 'sa max'] },
  { field: 'premiumPaymentTerm.allowed', parse: parseTokenList,
    headers: ['premium payment term', 'premium payment terms', 'premium term', 'ppt'] },
  { field: 'smoker.allowed', parse: parseBoolean,
    headers: ['smoker allowed', 'smoker', 'smoker eligible', 'tobacco', 'tobacco allowed'] },
  { field: 'annualIncome.min', parse: parseAmount,
    headers: ['min annual income', 'minimum annual income', 'annual income',
              'min income', 'income min'] },
];

const FIELD_BY_HEADER = new Map();
for (const column of COLUMN_VOCABULARY) {
  for (const header of column.headers) FIELD_BY_HEADER.set(normaliseHeader(header), column);
}

/** exceljs hands back numbers, strings, rich-text objects or formula results. Flatten them. */
function cellText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) return value.richText.map((r) => r.text).join('');
    if ('result' in value) return cellText(value.result);
    if ('text' in value) return cellText(value.text);
    return '';
  }
  return value;
}

function isBlank(value) {
  return value === null || value === undefined || String(value).trim() === '';
}

/**
 * @param {string} filePath
 * @returns {Promise<{sheetName: string, rows: object[], unknownColumns: object[]}>}
 */
export async function parseWorkbook(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);

  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error(`${filePath} contains no worksheets`);

  const headerRow = sheet.getRow(1);
  const columnsByIndex = new Map();
  const unknownColumns = [];

  headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const raw = String(cellText(cell.value)).trim();
    if (!raw) return;
    const column = FIELD_BY_HEADER.get(normaliseHeader(raw));
    if (column) {
      columnsByIndex.set(colNumber, column);
    } else {
      // Surfaced rather than ignored: silently dropping a column the product owner
      // filled in is the failure they would never notice.
      unknownColumns.push({ cell: cell.address, header: raw });
    }
  });

  const rows = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;

    const cells = [...columnsByIndex].map(([colNumber, column]) => {
      const cell = row.getCell(colNumber);
      return { column, raw: cellText(cell.value), ref: cell.address };
    });

    const entry = buildEntry(cells, rowNumber);
    if (entry) rows.push(entry);
  });

  return { sheetName: sheet.name, rows, unknownColumns };
}

/**
 * Turn recognised cells into one product entry.
 *
 * Shared by both front doors: the local transport reads cells out of an .xlsx, the
 * remote one receives values transcribed from an attachment. Either way the coercion
 * runs here, in code, so "5L" becomes 500000 the same way every time.
 *
 * @param {{column: object, raw: any, ref: string}[]} cells
 * @returns {object|null} null for a row with no content at all
 */
function buildEntry(cells, rowNumber) {
  const entry = { rowNumber, code: null, name: null, status: null, values: {}, blanks: [], errors: [] };
  let anyContent = false;

  for (const { column, raw, ref } of cells) {
    if (isBlank(raw)) {
      // A recognised column left empty is a decision the caller has to make,
      // so it is reported explicitly rather than merely omitted.
      entry.blanks.push({ field: column.field, cell: ref, header: column.headers[0] });
      continue;
    }

    anyContent = true;
    const parsed = column.parse(raw);
    if (!parsed.ok) {
      entry.errors.push({ cell: ref, header: column.headers[0], message: parsed.reason });
      continue;
    }

    if (column.field === 'code') entry.code = parsed.value.toUpperCase();
    else if (column.field === 'name') entry.name = parsed.value;
    else if (column.field === 'status') entry.status = parsed.value.toLowerCase();
    else entry.values[column.field] = parsed.value;
  }

  if (!anyContent) return null; // blank spacer row
  if (!entry.code) {
    entry.errors.push({ cell: `row ${rowNumber}`, header: 'Product Code', message: 'no product code' });
  }
  return entry;
}

/**
 * Coerce rows transcribed from a spreadsheet, rather than read from one.
 *
 * A remotely hosted server cannot open a file on the user's device, so the model
 * transcribes each row as raw header/value pairs - copying strings, which it is
 * reliable at - and the conversion still happens here rather than in the model.
 *
 * @param {Record<string, any>[]} records one object per product, keyed by column header
 */
export function normaliseRecords(records) {
  const rows = [];
  const unknownColumns = [];

  records.forEach((record, index) => {
    const rowNumber = index + 2; // as if the sheet had a header row
    const cells = [];

    for (const [header, raw] of Object.entries(record)) {
      const column = FIELD_BY_HEADER.get(normaliseHeader(header));
      if (column) {
        cells.push({ column, raw, ref: `${header} (row ${rowNumber})` });
      } else if (!unknownColumns.some((u) => u.header === header)) {
        unknownColumns.push({ cell: `row ${rowNumber}`, header });
      }
    }

    const entry = buildEntry(cells, rowNumber);
    if (entry) rows.push(entry);
  });

  return { rows, unknownColumns };
}

/** Turn dotted field paths back into the nested shape products.json uses. */
export function toEligibility(values) {
  const eligibility = {};
  for (const [path, value] of Object.entries(values)) {
    const [group, leaf] = path.split('.');
    (eligibility[group] ??= {})[leaf] = value;
  }
  if (eligibility.policyTerm) eligibility.policyTerm.unit = 'years';
  if (eligibility.sumAssured) eligibility.sumAssured.currency = 'INR';
  return eligibility;
}
