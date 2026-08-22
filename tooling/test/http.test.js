/**
 * The hosted transport, driven by a real MCP client over HTTP on an ephemeral port.
 * Read-only tools only: propose_config_change talks to GitHub.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadLocalConfig } from '../mcp-server/server.js';

let listener;
let baseUrl;

before(async () => {
  // Read the checkout rather than GitHub, so the suite needs no token and no network.
  // Must be set before the module is imported: it is read at module scope.
  process.env.MCP_CONFIG_SOURCE = 'local';
  const { app } = await import('../mcp-server/http.js');
  listener = app.listen(0);
  await new Promise((resolve) => listener.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${listener.address().port}/mcp`;
});

after(async () => {
  await new Promise((resolve) => listener.close(resolve));
});

async function withClient(fn) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(baseUrl)));
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

const parse = (result) => JSON.parse(result.content.map((c) => c.text).join('\n'));

test('the health endpoint answers', async () => {
  const response = await fetch(new URL('/healthz', baseUrl));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, path: '/mcp' });
});

test('a real client can complete an MCP handshake over HTTP', async () => {
  const tools = await withClient((client) => client.listTools());
  assert.ok(tools.tools.length >= 6);
});

test('the HTTP transport exposes the same tools as stdio', async () => {
  const { TOOL_NAMES } = await import('../mcp-server/server.js');
  const { tools } = await withClient((client) => client.listTools());
  assert.deepEqual(tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());
});

test('normalize_rows converts transcribed values without the file', async () => {
  const data = await withClient((client) => client.callTool({
    name: 'normalize_rows',
    arguments: {
      records: [{
        'Product Code': 'ICICI_TL_01',
        'Min Age': '21',
        'Policy Term (years)': '10, 15, 20, 30, 35',
        'Min Sum Assured': '5L',
        'Max Sum Assured': '2Cr',
        'Smoker Allowed': 'No',
      }],
    },
  }).then(parse));

  const row = data.rows[0];
  assert.equal(row.code, 'ICICI_TL_01');
  assert.equal(row.eligibility.sumAssured.min, 500000);
  assert.equal(row.eligibility.sumAssured.max, 20000000);
  assert.deepEqual(row.eligibility.policyTerm.allowed, [10, 15, 20, 30, 35]);
  assert.equal(row.eligibility.smoker.allowed, false);
  assert.deepEqual(row.errors, []);
});

test('normalize_rows matches read_spreadsheet on the same data', async () => {
  const [viaFile, viaRecords] = await withClient(async (client) => [
    parse(await client.callTool({
      name: 'read_spreadsheet',
      arguments: { path: new URL('../../fixtures/product-updates-2026-Q3.xlsx', import.meta.url).pathname },
    })),
    parse(await client.callTool({
      name: 'normalize_rows',
      arguments: {
        records: [{
          'Product Code': 'ICICI_TL_01', 'Product Name': 'ICICI Term Life Plus',
          'Min Age': 21, 'Max Age': 65, 'Policy Term (years)': '10, 15, 20, 30, 35',
          'Min Sum Assured': '5L', 'Max Sum Assured': '2Cr',
          'Premium Payment Term': 'Single / 10 / Regular', 'Smoker Allowed': 'No',
          'Min Annual Income': '3,00,000',
        }],
      },
    })),
  ]);

  const fromFile = viaFile.rows.find((r) => r.code === 'ICICI_TL_01');
  assert.deepEqual(viaRecords.rows[0].eligibility, fromFile.eligibility,
    'the two front doors must produce identical config');
});

test('normalize_rows reports blanks and unreadable values, same as the file path', async () => {
  const data = await withClient((client) => client.callTool({
    name: 'normalize_rows',
    arguments: {
      records: [{
        'Product Code': 'ICICI_TL_02', 'Min Age': '18', 'Max Age': '',
        'Policy Term': '5,10,15,20', 'Min SA': '5L', 'Max SA': 'about two crore',
        'Max Height (cm)': '200',
      }],
    },
  }).then(parse));

  assert.ok(data.rows[0].blanks.some((b) => b.field === 'entryAge.max'));
  assert.ok(data.rows[0].errors.some((e) => /about two crore/.test(e.message)));
  assert.equal(data.unknownColumns[0].header, 'Max Height (cm)');
});

test('preview_config_change works over HTTP against the live config', async () => {
  const storedMin = loadLocalConfig().ICICI_TL_01.eligibility.entryAge.min;
  const data = await withClient((client) => client.callTool({
    name: 'preview_config_change',
    arguments: {
      changes: [{ code: 'ICICI_TL_01', eligibility: { entryAge: { min: storedMin + 1 } } }],
      sourceFile: 'phone-upload.xlsx',
    },
  }).then(parse));
  assert.equal(data.valid, true);
  assert.equal(data.summary[0].status, 'updated');
});

test('the local config is what the read tools see in this test setup', () => {
  const config = loadLocalConfig();
  assert.ok(Object.keys(config).length > 0);
  assert.ok('ICICI_TL_01' in config);
});
