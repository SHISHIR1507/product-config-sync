#!/usr/bin/env node
/**
 * The same server over HTTP, so it can be reached from claude.ai and the mobile apps
 * rather than only from a process on one laptop.
 *
 * This is the version a product owner actually uses. Nothing about the architecture
 * changes: same five-plus-one tools, same validation, same pull request. What changes
 * is the transport, and how the spreadsheet arrives - a hosted server cannot open a
 * file on someone's phone, so the model transcribes the rows and `normalize_rows`
 * does the conversion in code, exactly as `read_spreadsheet` does locally.
 *
 * Stateless: every request gets its own server and transport. There is no session to
 * lose, which is the right trade for a tool surface that holds no conversation state.
 */

import express from 'express';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer, loadRemoteConfig, loadLocalConfig } from './server.js';

const PORT = Number(process.env.PORT ?? 3000);

/**
 * Two optional guards, because claude.ai custom connectors cannot always send a
 * custom header:
 *   MCP_AUTH_TOKEN  - require `Authorization: Bearer <token>` (works for any client
 *                     that lets you set headers)
 *   MCP_PATH_SECRET - serve at /mcp/<secret> instead of /mcp, so the URL itself is
 *                     the credential
 * Neither is real authentication. See the README: OAuth is the production answer, and
 * the GitHub token must be a fine-grained one scoped to this repository alone, so the
 * worst case is unwanted pull requests on a demo repo rather than anything else.
 */
/**
 * Hosted, the config is read from GitHub: a copy baked into the deploy goes stale the
 * moment a pull request merges. MCP_CONFIG_SOURCE=local reads the checkout instead,
 * for developing and testing the hosted transport without a token or a network.
 */
const readConfig = process.env.MCP_CONFIG_SOURCE === 'local' ? loadLocalConfig : loadRemoteConfig;

const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN ?? null;
const PATH_SECRET = process.env.MCP_PATH_SECRET ?? null;
const MCP_PATH = PATH_SECRET ? `/mcp/${PATH_SECRET}` : '/mcp';

const app = express();
app.use(express.json({ limit: '4mb' }));

app.get('/healthz', (_req, res) => res.json({ ok: true, path: PATH_SECRET ? '/mcp/<secret>' : '/mcp' }));

function authorised(req) {
  if (!AUTH_TOKEN) return true;
  const header = req.get('authorization') ?? '';
  return header.startsWith('Bearer ') && header.slice(7) === AUTH_TOKEN;
}

app.post(MCP_PATH, async (req, res) => {
  if (!authorised(req)) {
    return res.status(401).json({
      jsonrpc: '2.0', id: null,
      error: { code: -32001, message: 'Unauthorized' },
    });
  }

  // A fresh server per request: no shared state, so one caller cannot observe another.
  const server = createServer({ readConfig });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0', id: null,
        error: { code: -32603, message: `Internal error: ${error.message}` },
      });
    }
  }
});

// Stateless mode has no stream to resume and no session to end.
const notAllowed = (_req, res) =>
  res.status(405).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed' } });
app.get(MCP_PATH, notAllowed);
app.delete(MCP_PATH, notAllowed);

export function start(port = PORT) {
  return new Promise((resolve) => {
    const listener = app.listen(port, () => {
      const actual = listener.address().port;
      if (!AUTH_TOKEN && !PATH_SECRET) {
        console.error(
          'WARNING: neither MCP_AUTH_TOKEN nor MCP_PATH_SECRET is set. This endpoint is open '
          + 'to anyone who knows the URL and can open pull requests on the configured repository.',
        );
      }
      // Never log MCP_PATH_SECRET: hosting-platform logs are widely readable, and the
      // secret is the only thing standing in front of this endpoint.
      const shown = PATH_SECRET ? '/mcp/<secret>' : MCP_PATH;
      console.error(`product-config-sync listening on :${actual}${shown}`);
      resolve(listener);
    });
  });
}

export { app, MCP_PATH };

// Only listen when run directly, so tests can import and drive it on their own port.
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  await start();
}
