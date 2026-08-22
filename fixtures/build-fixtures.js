#!/usr/bin/env node
/**
 * Generates the sample workbooks.
 *
 * The .xlsx files are committed so the demo runs without a build step, but they are
 * generated from this script so a reviewer can see exactly what is in them without
 * opening a binary.
 *
 * Headers here are deliberately not the schema's field names: they are what a product
 * owner would actually type. That mismatch is the thing the column vocabulary exists
 * to absorb.
 */

import ExcelJS from 'exceljs';
import { fileURLToPath } from 'node:url';

const STANDARD = [
  'Product Code', 'Product Name', 'Min Age', 'Max Age', 'Policy Term (years)',
  'Min Sum Assured', 'Max Sum Assured', 'Premium Payment Term', 'Smoker Allowed',
  'Min Annual Income',
];

/* ------------------------------------------------------------------ *
 * 1. A routine quarterly update. All four outcomes the sync must tell
 *    apart: modified, unchanged, created, and a blank cell.
 * ------------------------------------------------------------------ */
const QUARTERLY = {
  file: 'product-updates-2026-Q3.xlsx',
  headers: STANDARD,
  rows: [
    // Modified: entry age 18 -> 21, policy term 35 added. Amounts in Indian shorthand.
    ['ICICI_TL_01', 'ICICI Term Life Plus', 21, 65, '10, 15, 20, 30, 35',
     '5L', '2Cr', 'Single / 10 / Regular', 'No', '3,00,000'],

    // Max Age left blank on an existing product. Must keep the stored 60 and say so.
    ['ICICI_TL_02', 'ICICI Saral Jeevan Bima', 18, null, '5,10,15,20',
     '5L', '25L', null, 'Yes', null],

    // New product.
    ['ICICI_TL_04', 'ICICI Smart Term Shield', 21, 60, '10,15,20,25',
     '10L', '1Cr', 'Regular', 'No', '5L'],

    // Identical to what is stored. Should report no change rather than churn.
    ['ICICI_ULIP_01', 'ICICI Signature ULIP', 21, 55, '10,15,20,25,30',
     '10L', '10Cr', '5 / 10 / Regular', 'Yes', '10L'],
  ],
};

/* ------------------------------------------------------------------ *
 * 2. Scale. Seven products across four families, the size of sheet a
 *    real quarterly review produces.
 * ------------------------------------------------------------------ */
const QUARTERLY_LARGE = {
  file: 'product-updates-2026-Q4.xlsx',
  headers: STANDARD,
  rows: [
    // Two edits to existing products.
    ['ICICI_TL_01', 'ICICI Term Life Plus', 21, 70, '10, 15, 20, 30, 35',
     '5L', '2Cr', 'Single / 10 / Regular', 'No', '3,00,000'],
    ['ICICI_TL_02', 'ICICI Saral Jeevan Bima', 18, 60, '5,10,15,20',
     '5L', '50L', null, 'Yes', null],

    // Untouched.
    ['ICICI_ULIP_01', 'ICICI Signature ULIP', 21, 55, '10,15,20,25,30',
     '10L', '10Cr', '5 / 10 / Regular', 'Yes', '10L'],

    // Four new products across different families.
    ['ICICI_TL_05', 'ICICI Term Protect Elite', 25, 65, '15,20,25,30,35,40',
     '50L', '5Cr', 'Regular', 'No', '12L'],
    ['ICICI_ULIP_02', 'ICICI Wealth Builder', 18, 60, '10,15,20',
     '2L', '2Cr', '5 / 10 / Regular', 'Yes', '5L'],
    ['ICICI_PEN_01', 'ICICI Guaranteed Pension', 30, 65, '10,15,20,25',
     '5L', '3Cr', 'Single / Regular', 'Yes', '6L'],
    ['ICICI_CHILD_01', 'ICICI Smart Kid Plan', 18, 50, '10,15,20,25',
     '3L', '1Cr', '10 / 15 / Regular', 'No', '4L'],
  ],
};

/* ------------------------------------------------------------------ *
 * 3. The same information, filled in the way a real sheet arrives:
 *    columns reordered and renamed, codes in lower case, stray
 *    whitespace, a blank spacer row, and a column nobody told us about.
 * ------------------------------------------------------------------ */
const MESSY = {
  file: 'product-updates-messy.xlsx',
  headers: [
    'Notes', 'Plan Code', 'Plan Name', 'Age From', 'Age To', 'Lifeterm',
    'SA Min', 'SA Max', 'Tobacco', 'PPT', 'Min Income',
  ],
  rows: [
    ['reviewed by underwriting', '  icici_tl_01  ', 'ICICI Term Life Plus', 21, 65,
     '10 / 15 / 20 / 30 / 35', '5 lakh', '2 crore', 'N', 'Single; 10; Regular', '3L'],
    [null, null, null, null, null, null, null, null, null, null, null],
    ['new for Q3', 'ICICI_TL_06', 'ICICI Term Secure', 21, 60,
     '10,15,20', '₹ 7,50,000', '₹1,50,00,000', 'no', 'regular', '4,00,000'],
  ],
};

/* ------------------------------------------------------------------ *
 * 4. Valid, but not obviously intended. Everything here should reach a
 *    pull request carrying warnings, not be refused.
 * ------------------------------------------------------------------ */
const AMBIGUOUS = {
  file: 'product-updates-ambiguous.xlsx',
  headers: STANDARD,
  rows: [
    // Both age bounds blank on an existing product: nothing changes, but the
    // report has to say the stored values were kept.
    ['ICICI_TL_01', 'ICICI Term Life Plus', null, null, '10, 15, 20, 30',
     '5L', '2Cr', 'Single / 10 / Regular', 'No', '3,00,000'],

    // A new product nobody could qualify for: minimum income above the maximum
    // sum assured. Valid against the schema; warns.
    ['ICICI_TL_07', 'ICICI Premier Shield', 30, 60, '10,20',
     '10L', '1Cr', 'Regular', 'No', '5Cr'],

    // Above the usual ceiling. Also a warning rather than an error - large cases
    // do exist, but somebody should confirm this one.
    ['ICICI_ULIP_03', 'ICICI Private Wealth', 25, 60, '10,15,20',
     '1Cr', '60Cr', 'Single / Regular', 'Yes', '2Cr'],
  ],
};

/* ------------------------------------------------------------------ *
 * 5. The small failure set, kept because the tests pin exact cells in it.
 * ------------------------------------------------------------------ */
const BROKEN = {
  file: 'product-updates-broken.xlsx',
  headers: STANDARD,
  rows: [
    ['ICICI_TL_1', 'ICICI Term Life Plus', 18, 65, '10,15,20,30',
     '5L', '2Cr', 'Single / 10 / Regular', 'No', '3L'],
    ['ICICI_TL_02', 'ICICI Saral Jeevan Bima', 65, 18, '5,10,15,20',
     '5L', '25L', null, 'Yes', null],
    ['ICICI_ULIP_01', 'ICICI Signature ULIP', 21, 55, '10,12,20',
     '10L', '10Cr', '5 / 10 / Regular', 'Yes', '10L'],
    ['ICICI_TL_05', 'ICICI Experimental Plan', 25, 60, '10,15',
     '5L', 'about two crore', 'Regular', 'Maybe', '5L'],
  ],
};

/* ------------------------------------------------------------------ *
 * 6. Six distinct failures in one sheet. None of these should produce a
 *    pull request.
 * ------------------------------------------------------------------ */
const CONFLICTS = {
  file: 'product-updates-conflicts.xlsx',
  headers: STANDARD,
  rows: [
    // Mistyped code: means ICICI_TL_01, would otherwise create a duplicate product.
    ['ICICI_TL_1', 'ICICI Term Life Plus', 18, 65, '10,15,20,30',
     '5L', '2Cr', 'Single / 10 / Regular', 'No', '3L'],

    // Inverted entry age range.
    ['ICICI_TL_02', 'ICICI Saral Jeevan Bima', 65, 18, '5,10,15,20',
     '5L', '25L', null, 'Yes', null],

    // Policy term 12 is not supported by the platform.
    ['ICICI_ULIP_01', 'ICICI Signature ULIP', 21, 55, '10,12,20',
     '10L', '10Cr', '5 / 10 / Regular', 'Yes', '10L'],

    // Unreadable amount and an unreadable yes/no.
    ['ICICI_TL_08', 'ICICI Experimental Plan', 25, 60, '10,15',
     '5L', 'about two crore', 'Regular', 'Maybe', '5L'],

    // The same product again, contradicting row 3 rather than adding to it.
    ['ICICI_TL_02', 'ICICI Saral Jeevan Bima', 25, 55, '10,15',
     '10L', '50L', 'Regular', 'No', '6L'],

    // Values but no product code.
    [null, 'Nameless Plan', 20, 60, '10,15', '5L', '50L', 'Regular', 'No', '5L'],
  ],
};

async function build({ file, headers, rows }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Product team';
  const sheet = workbook.addWorksheet('Eligibility');

  sheet.addRow(headers);
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEEEEE' } };
  for (const row of rows) sheet.addRow(row);
  sheet.columns.forEach((column, i) => { column.width = Math.max(headers[i].length + 2, 14); });

  await workbook.xlsx.writeFile(fileURLToPath(new URL(file, import.meta.url)));
  console.log(`wrote ${file.padEnd(36)} ${rows.length} rows, ${headers.length} columns`);
}

for (const sheet of [QUARTERLY, QUARTERLY_LARGE, MESSY, AMBIGUOUS, BROKEN, CONFLICTS]) {
  await build(sheet);
}
