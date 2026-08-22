/**
 * Integration test: launches the real server over stdio and drives it with a real
 * MCP client. Covers the read-only tools only — propose_config_change talks to
 * GitHub, so it is exercised by hand in the end-to-end runs rather than in CI.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER = fileURLToPath(new URL('../mcp-server/index.js', import.meta.url));
const FIXTURE = fileURLToPath(new URL('../../fixtures/product-updates-2026-Q3.xlsx', import.meta.url));
const BROKEN = fileURLToPath(new URL('../../fixtures/product-updates-broken.xlsx', import.meta.url));

let client;
let transport;

/** Tool results come back as text blocks; most of ours are JSON. */
async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const body = result.content.map((c) => c.text).join('\n');
  try {
    return { isError: result.isError ?? false, data: JSON.parse(body), body };
  } catch {
    return { isError: result.isError ?? false, data: null, body };
  }
}

before(async () => {
  transport = new StdioClientTransport({ command: process.execPath, args: [SERVER] });
  client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(transport);
});

after(async () => {
  await client?.close();
});

test('the server exposes exactly the intended tool surface', async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'get_product_config', 'list_products', 'normalize_rows',
    'preview_config_change', 'propose_config_change', 'read_spreadsheet',
  ]);
});

test('there is no tool that writes an arbitrary file', async () => {
  const { tools } = await client.listTools();
  for (const tool of tools) {
    assert.doesNotMatch(tool.name, /write|delete|exec|shell|commit|push/i, `unexpected tool: ${tool.name}`);
  }
  // The only mutating tool proposes; it does not apply.
  const mutating = tools.filter((t) => t.annotations?.readOnlyHint === false);
  assert.deepEqual(mutating.map((t) => t.name), ['propose_config_change']);
});

test('list_products returns the current catalogue', async () => {
  const { data } = await call('list_products');
  assert.ok(data.length > 0);
  assert.ok(data.every((p) => p.code && p.name && p.status));
  assert.ok(data.some((p) => p.code === 'ICICI_TL_01'));
});

test('get_product_config returns a stored product', async () => {
  const { data } = await call('get_product_config', { code: 'ICICI_TL_01' });
  assert.equal(data.exists, true);
  assert.equal(typeof data.config.eligibility.entryAge.min, 'number');
  assert.ok(data.config.eligibility.entryAge.min <= data.config.eligibility.entryAge.max);
});

test('get_product_config flags a mistyped code instead of returning nothing useful', async () => {
  const { data } = await call('get_product_config', { code: 'ICICI_TL_1' });
  assert.equal(data.exists, false);
  assert.equal(data.likelyTypoOf, 'ICICI_TL_01');
});

test('read_spreadsheet returns typed eligibility, not raw cells', async () => {
  const { data } = await call('read_spreadsheet', { path: FIXTURE });
  assert.equal(data.rows.length, 4);
  const tl01 = data.rows.find((r) => r.code === 'ICICI_TL_01');
  assert.equal(tl01.eligibility.sumAssured.max, 20000000); // "2Cr"
  assert.deepEqual(tl01.eligibility.policyTerm.allowed, [10, 15, 20, 30, 35]);
});

test('read_spreadsheet reports unreadable cells rather than failing the whole file', async () => {
  const { data } = await call('read_spreadsheet', { path: BROKEN });
  const bad = data.rows.find((r) => r.code === 'ICICI_TL_05');
  assert.ok(bad.errors.length >= 1);
  assert.equal(bad.errors[0].cell, 'G5');
});

test('read_spreadsheet fails cleanly on a missing file', async () => {
  const { isError, body } = await call('read_spreadsheet', { path: '/nope/missing.xlsx' });
  assert.equal(isError, true);
  assert.match(body, /Could not read/);
});

test('preview_config_change reports the change without creating anything', async () => {
  // Derive the new value from the stored one, so the test asserts "a change is
  // reported" rather than "today's config happens to say 18".
  const { data: current } = await call('get_product_config', { code: 'ICICI_TL_01' });
  const storedMin = current.config.eligibility.entryAge.min;
  const newMin = storedMin + 1;

  const { data } = await call('preview_config_change', {
    changes: [{ code: 'ICICI_TL_01', eligibility: { entryAge: { min: newMin } } }],
    sourceFile: 'test.xlsx',
  });
  assert.equal(data.valid, true);
  assert.equal(data.summary[0].status, 'updated');
  assert.match(data.pullRequestBody, new RegExp(`Minimum entry age.*${storedMin}.*${newMin}`, 's'));
});

test('preview_config_change surfaces an invalid result before anything is proposed', async () => {
  const { data } = await call('preview_config_change', {
    changes: [{ code: 'ICICI_ULIP_01', eligibility: { policyTerm: { allowed: [10, 12, 20] } } }],
    sourceFile: 'broken.xlsx',
  });
  assert.equal(data.valid, false);
  assert.ok(data.errors.some((e) => /12 is not supported/.test(e.message)), JSON.stringify(data.errors));
});

test('preview_config_change flags a suspected mistyped code', async () => {
  const { data } = await call('preview_config_change', {
    changes: [{ code: 'ICICI_TL_1', eligibility: { entryAge: { min: 18, max: 65 } } }],
    sourceFile: 'broken.xlsx',
  });
  assert.deepEqual(data.suspectedTypos, [{ code: 'ICICI_TL_1', meant: 'ICICI_TL_01' }]);
});

test('a blank cell survives the round trip through the tool boundary', async () => {
  const { data: current } = await call('get_product_config', { code: 'ICICI_TL_01' });
  const storedMax = current.config.eligibility.entryAge.max;

  const { data } = await call('preview_config_change', {
    changes: [{
      code: 'ICICI_TL_01',
      eligibility: { entryAge: { min: current.config.eligibility.entryAge.min } },
      blanks: [{ field: 'entryAge.max', cell: 'D2' }],
    }],
    sourceFile: 'test.xlsx',
  });
  assert.match(data.summary[0].notes.join(' '),
    new RegExp(`left empty in D2.*keeping the stored value of ${storedMax}`));
});
