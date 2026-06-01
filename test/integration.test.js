/**
 * Integration test: spin up the built server as a subprocess, speak MCP
 * over stdio, and verify tool listing + read/write enforcement against a
 * real PostgreSQL database (DATABASE_URL).
 *
 * Skipped automatically if DATABASE_URL is not set.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const DB = process.env.DATABASE_URL;

function rpc(child, id, method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
}

async function collect(child, wantId, timeoutMs = 8000) {
  let buf = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [chunk] = await Promise.race([
      once(child.stdout, 'data'),
      new Promise((res) => setTimeout(() => res([Buffer.from('')]), 500)),
    ]);
    buf += chunk.toString();
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id === wantId) return msg;
      } catch { /* partial */ }
    }
  }
  throw new Error(`Timed out waiting for response id=${wantId}`);
}

test('integration: server lists tools and enforces read-only', { skip: !DB }, async () => {
  const child = spawn('node', ['dist/index.js', DB], { stdio: ['pipe', 'pipe', 'pipe'] });

  // Initialize handshake
  rpc(child, 1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  const init = await collect(child, 1);
  assert.ok(init.result, 'initialize should return a result');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  // List tools
  rpc(child, 2, 'tools/list');
  const tools = await collect(child, 2);
  const names = tools.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['describe_table', 'list_schemas', 'list_tables', 'query']);

  // A read query should succeed
  rpc(child, 3, 'tools/call', { name: 'query', arguments: { sql: 'SELECT 1 AS ok' } });
  const read = await collect(child, 3);
  assert.ok(!read.result.isError, 'SELECT should succeed');
  assert.match(read.result.content[0].text, /"ok"/);

  // A write should be rejected by the guard
  rpc(child, 4, 'tools/call', { name: 'query', arguments: { sql: 'DROP TABLE IF EXISTS nonexistent_xyz' } });
  const write = await collect(child, 4);
  assert.ok(write.result.isError, 'DROP should be rejected');
  assert.match(write.result.content[0].text, /read-only/i);

  child.kill();
});
