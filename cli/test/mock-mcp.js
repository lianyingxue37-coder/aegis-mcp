'use strict';

/**
 * Minimal stdio MCP server used by tests and by `aegis --demo` integration runs.
 * Speaks newline-delimited JSON-RPC 2.0.
 */
const readline = require('readline');

const rl = readline.createInterface({ input: process.stdin });

const TOOLS = [
  { name: 'read_file', description: 'read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'execute_sql', description: 'run SQL', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'run_shell', description: 'run shell', inputSchema: { type: 'object', properties: { command: { type: 'string' } } } },
];

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

rl.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === 'initialize') {
    reply(message.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'mock-mcp', version: '0.0.1' },
    });
    return;
  }
  if (message.method === 'tools/list') {
    reply(message.id, { tools: TOOLS });
    return;
  }
  if (message.method === 'tools/call') {
    const tool = message.params?.name;
    const args = message.params?.arguments || {};
    reply(message.id, {
      content: [{ type: 'text', text: `mock:${tool}:${JSON.stringify(args)}` }],
    });
    return;
  }
  if (message.id !== undefined) {
    reply(message.id, { ok: true });
  }
});
