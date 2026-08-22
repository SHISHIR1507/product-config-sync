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

const HEADERS = [
  'Product Code', 'Product Name', 'Min Age', 'Max Age', 'Policy Term (years)',
  'Min Sum Assured', 'Max Sum Assured', 'Premium Payment Term', 'Smoker Allowed',
  'Min Annual Income',
];

/**
 * A realistic quarterly update. Covers all four outcomes the sync has to distinguish:
 * modified, unchanged, created, and a blank cell on an existing product.
 */
const GOOD_ROWS = [
  // Modified: entry age 18 -> 21, policy term 35 added. Amounts in Indian shorthand.
  ['ICICI_TL_01', 'ICICI Term Life Plus', 21, 65, '10, 15, 20, 30, 35',
   '5L', '2Cr', 'Single / 10 / Regular', 'No', '3,00,000'],

  // Max Age left blank on an existing product. Must keep the stored 60 and say so.
  // Premium term and income blank too: this product genuinely does not set them.
  ['ICICI_TL_02', 'ICICI Saral Jeevan Bima', 18, null, '5,10,15,20',
   '5L', '25L', null, 'Yes', null],

  // New product.
  ['ICICI_TL_04', 'ICICI Smart Term Shield', 21, 60, '10,15,20,25',
   '10L', '1Cr', 'Regular', 'No', '5L'],

  // Identical to what is already stored. Should report no change rather than churn.
  ['ICICI_ULIP_01', 'ICICI Signature ULIP', 21, 55, '10,15,20,25,30',
   '10L', '10Cr', '5 / 10 / Regular', 'Yes', '10L'],
];

/** Four distinct failure classes, one per row. */
const BROKEN_ROWS = [
  // Mistyped code: means ICICI_TL_01, would otherwise create a duplicate product.
  ['ICICI_TL_1', 'ICICI Term Life Plus', 18, 65, '10,15,20,30',
   '5L', '2Cr', 'Single / 10 / Regular', 'No', '3L'],

  // Inverted entry age range.
  ['ICICI_TL_02', 'ICICI Saral Jeevan Bima', 65, 18, '5,10,15,20',
   '5L', '25L', null, 'Yes', null],

  // Policy term 12 is not supported by the platform.
  ['ICICI_ULIP_01', 'ICICI Signature ULIP', 21, 55, '10,12,20',
   '10L', '10Cr', '5 / 10 / Regular', 'Yes', '10L'],

  // Unreadable amount: must fail at the cell, naming the cell.
  ['ICICI_TL_05', 'ICICI Experimental Plan', 25, 60, '10,15',
   '5L', 'about two crore', 'Regular', 'Maybe', '5L'],
];

async function build(fileName, rows) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Product team';
  const sheet = workbook.addWorksheet('Eligibility');

  sheet.addRow(HEADERS);
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEEEEE' } };
  for (const row of rows) sheet.addRow(row);
  sheet.columns.forEach((column, i) => { column.width = Math.max(HEADERS[i].length + 2, 14); });

  const path = fileURLToPath(new URL(fileName, import.meta.url));
  await workbook.xlsx.writeFile(path);
  console.log(`wrote ${fileName} (${rows.length} products)`);
}

await build('product-updates-2026-Q3.xlsx', GOOD_ROWS);
await build('product-updates-broken.xlsx', BROKEN_ROWS);
