#!/usr/bin/env node
/** Entry point: the server over stdio. All the wiring lives in server.js. */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.js';

await createServer().connect(new StdioServerTransport());
