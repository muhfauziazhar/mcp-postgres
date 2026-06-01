/**
 * PostgreSQL connection layer.
 *
 * Wraps a pg Pool with sensible defaults for an MCP server context:
 * a hard statement timeout, a read-only transaction wrapper for queries,
 * and helpers for schema introspection.
 */

import pg from 'pg';

const { Pool } = pg;

export interface DbConfig {
  connectionString: string;
  /** Hard per-statement timeout in milliseconds. Default 15000. */
  statementTimeoutMs?: number;
  /** Max rows returned by a single query. Default 1000. */
  maxRows?: number;
  /** Max pool connections. Default 5. */
  maxConnections?: number;
}

export interface QueryResult {
  rows: Record<string, unknown>[];
  rowCount: number;
  fields: { name: string; dataTypeID: number }[];
  truncated: boolean;
}

export class Database {
  private pool: pg.Pool;
  private statementTimeoutMs: number;
  private maxRows: number;

  constructor(config: DbConfig) {
    this.statementTimeoutMs = config.statementTimeoutMs ?? 15000;
    this.maxRows = config.maxRows ?? 1000;
    this.pool = new Pool({
      connectionString: config.connectionString,
      max: config.maxConnections ?? 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      // Belt-and-suspenders: also set at the pool level.
      statement_timeout: this.statementTimeoutMs,
    });
  }

  /**
   * Run a query inside a READ ONLY transaction. This is a hard database-level
   * guarantee: even if the SQL guard is bypassed, Postgres itself rejects
   * any write inside a read-only transaction.
   */
  async runReadOnly(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN TRANSACTION READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${this.statementTimeoutMs}`);
      const result = await client.query({ text: sql, values: params, rowMode: 'array' });
      await client.query('COMMIT');
      return this.shape(result);
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Run a query with write access permitted. Used only when the server is
   * explicitly started in write mode.
   */
  async runWrite(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const client = await this.pool.connect();
    try {
      await client.query(`SET statement_timeout = ${this.statementTimeoutMs}`);
      const result = await client.query({ text: sql, values: params, rowMode: 'array' });
      return this.shape(result);
    } finally {
      client.release();
    }
  }

  /** Shape a pg result into our QueryResult, applying the row cap. */
  private shape(result: pg.QueryArrayResult): QueryResult {
    const fields = (result.fields ?? []).map((f) => ({ name: f.name, dataTypeID: f.dataTypeID }));
    const allRows = (result.rows ?? []) as unknown[][];
    const truncated = allRows.length > this.maxRows;
    const limited = truncated ? allRows.slice(0, this.maxRows) : allRows;

    // Convert array-mode rows to objects keyed by column name.
    const rows = limited.map((row) => {
      const obj: Record<string, unknown> = {};
      fields.forEach((f, idx) => {
        // Handle duplicate column names by suffixing.
        const key = obj[f.name] === undefined ? f.name : `${f.name}_${idx}`;
        obj[key] = row[idx];
      });
      return obj;
    });

    return {
      rows,
      rowCount: result.rowCount ?? rows.length,
      fields,
      truncated,
    };
  }

  async listSchemas(): Promise<string[]> {
    const result = await this.runReadOnly(
      `SELECT schema_name FROM information_schema.schemata
       WHERE schema_name NOT IN ('pg_catalog', 'information_schema')
         AND schema_name NOT LIKE 'pg_%'
       ORDER BY schema_name`
    );
    return result.rows.map((r) => r.schema_name as string);
  }

  async listTables(schema = 'public'): Promise<{ table: string; type: string }[]> {
    const result = await this.runReadOnly(
      `SELECT table_name, table_type FROM information_schema.tables
       WHERE table_schema = $1
       ORDER BY table_name`,
      [schema]
    );
    return result.rows.map((r) => ({ table: r.table_name as string, type: r.table_type as string }));
  }

  async describeTable(table: string, schema = 'public'): Promise<QueryResult> {
    return this.runReadOnly(
      `SELECT
         c.column_name,
         c.data_type,
         c.is_nullable,
         c.column_default,
         c.character_maximum_length
       FROM information_schema.columns c
       WHERE c.table_schema = $1 AND c.table_name = $2
       ORDER BY c.ordinal_position`,
      [schema, table]
    );
  }

  async ping(): Promise<boolean> {
    const result = await this.runReadOnly('SELECT 1 AS ok');
    return result.rows.length === 1;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
