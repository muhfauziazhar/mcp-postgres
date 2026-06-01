#!/usr/bin/env node
/**
 * @fauzitech/mcp-postgres
 *
 * A safe, read-only-by-default MCP server for PostgreSQL.
 *
 * Usage:
 *   mcp-postgres "postgresql://user:pass@host:5432/db"
 *   mcp-postgres --write "postgresql://..."     # enable writes (dangerous)
 *
 * Or via environment:
 *   DATABASE_URL=postgresql://... mcp-postgres
 *
 * Configuration flags:
 *   --write              Allow data-modifying statements (default: read-only)
 *   --allow-multiple     Allow multiple statements per query call
 *   --max-rows=N         Cap rows returned per query (default: 1000)
 *   --statement-timeout=MS  Per-statement timeout in ms (default: 15000)
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Database } from './db.js';
import { guardSql } from './guard.js';

// ─── Parse CLI args & env ────────────────────────────────────

interface Options {
  connectionString: string;
  write: boolean;
  allowMultiple: boolean;
  maxRows: number;
  statementTimeoutMs: number;
}

function parseArgs(argv: string[]): Options {
  let connectionString = process.env.DATABASE_URL || '';
  let write = false;
  let allowMultiple = false;
  let maxRows = 1000;
  let statementTimeoutMs = 15000;

  for (const arg of argv) {
    if (arg === '--write') write = true;
    else if (arg === '--allow-multiple') allowMultiple = true;
    else if (arg.startsWith('--max-rows=')) maxRows = parseInt(arg.split('=')[1], 10) || maxRows;
    else if (arg.startsWith('--statement-timeout=')) statementTimeoutMs = parseInt(arg.split('=')[1], 10) || statementTimeoutMs;
    else if (!arg.startsWith('--')) connectionString = arg;
  }

  return { connectionString, write, allowMultiple, maxRows, statementTimeoutMs };
}

const opts = parseArgs(process.argv.slice(2));

if (!opts.connectionString) {
  process.stderr.write(
    'Error: no connection string. Pass it as an argument or set DATABASE_URL.\n' +
    'Usage: mcp-postgres "postgresql://user:pass@host:5432/db"\n'
  );
  process.exit(1);
}

const db = new Database({
  connectionString: opts.connectionString,
  statementTimeoutMs: opts.statementTimeoutMs,
  maxRows: opts.maxRows,
});

// ─── Build the MCP server ────────────────────────────────────

const server = new McpServer({
  name: 'mcp-postgres',
  version: '0.1.0',
});

const modeLabel = opts.write ? 'WRITE ENABLED' : 'read-only';

// Tool: query
server.registerTool(
  'query',
  {
    title: 'Run SQL query',
    description:
      `Execute a SQL query against the PostgreSQL database (mode: ${modeLabel}). ` +
      (opts.write
        ? 'Write statements (INSERT/UPDATE/DELETE/DDL) are ALLOWED. Be careful.'
        : 'Only read-only statements (SELECT, WITH, EXPLAIN, SHOW, etc.) are permitted. ' +
          'Write and DDL statements are rejected both by a SQL guard and by a READ ONLY transaction.'),
    inputSchema: {
      sql: z.string().describe('The SQL statement to execute.'),
    },
    annotations: {
      readOnlyHint: !opts.write,
      destructiveHint: opts.write,
      idempotentHint: !opts.write,
      openWorldHint: false,
    },
  },
  async ({ sql }) => {
    const guard = guardSql(sql, { readOnly: !opts.write, allowMultiple: opts.allowMultiple });
    if (!guard.allowed) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Query rejected: ${guard.reason}` }],
      };
    }

    try {
      const result = opts.write ? await db.runWrite(sql) : await db.runReadOnly(sql);
      const payload = {
        rowCount: result.rowCount,
        columns: result.fields.map((f) => f.name),
        rows: result.rows,
        truncated: result.truncated,
        ...(result.truncated ? { note: `Result truncated to ${opts.maxRows} rows.` } : {}),
      };
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: 'text', text: `Database error: ${message}` }] };
    }
  }
);

// Tool: list_schemas
server.registerTool(
  'list_schemas',
  {
    title: 'List schemas',
    description: 'List all non-system schemas in the database.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => {
    try {
      const schemas = await db.listSchemas();
      return { content: [{ type: 'text', text: JSON.stringify({ schemas }, null, 2) }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: 'text', text: `Database error: ${message}` }] };
    }
  }
);

// Tool: list_tables
server.registerTool(
  'list_tables',
  {
    title: 'List tables',
    description: 'List all tables and views in a schema (default: public).',
    inputSchema: {
      schema: z.string().optional().describe('Schema name. Defaults to "public".'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ schema }) => {
    try {
      const tables = await db.listTables(schema || 'public');
      return { content: [{ type: 'text', text: JSON.stringify({ schema: schema || 'public', tables }, null, 2) }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: 'text', text: `Database error: ${message}` }] };
    }
  }
);

// Tool: describe_table
server.registerTool(
  'describe_table',
  {
    title: 'Describe table',
    description: 'Show columns, types, nullability, and defaults for a table.',
    inputSchema: {
      table: z.string().describe('Table name.'),
      schema: z.string().optional().describe('Schema name. Defaults to "public".'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ table, schema }) => {
    try {
      const result = await db.describeTable(table, schema || 'public');
      return {
        content: [{ type: 'text', text: JSON.stringify({ table, schema: schema || 'public', columns: result.rows }, null, 2) }],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: 'text', text: `Database error: ${message}` }] };
    }
  }
);

// ─── Connect & run ───────────────────────────────────────────

async function main() {
  // Fail fast if the DB is unreachable.
  try {
    await db.ping();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Failed to connect to PostgreSQL: ${message}\n`);
    process.exit(1);
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`mcp-postgres running (${modeLabel}) — tools: query, list_schemas, list_tables, describe_table\n`);
}

// Graceful shutdown
async function shutdown() {
  try { await db.close(); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
