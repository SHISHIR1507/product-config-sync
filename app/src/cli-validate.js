#!/usr/bin/env node
/** CI entry point: node app/src/cli-validate.js -> exit 1 if products.json is invalid. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateProducts } from './validate.js';

const path = process.argv[2] ?? fileURLToPath(new URL('../products.json', import.meta.url));
const { ok, errors, warnings } = validateProducts(JSON.parse(readFileSync(path, 'utf8')));

for (const w of warnings) console.warn(`warning  ${w.path}: ${w.message}`);
for (const e of errors) console.error(`error    ${e.path}: ${e.message}`);

console.log(ok ? `\n${path} is valid (${warnings.length} warning(s))` : `\n${path} is INVALID (${errors.length} error(s))`);
process.exit(ok ? 0 : 1);
