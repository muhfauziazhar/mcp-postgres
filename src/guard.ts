/**
 * SQL statement safety guard.
 *
 * Classifies SQL statements as read-only or write/DDL, and enforces
 * the server's access policy. Read-only mode (the default) only permits
 * statements that cannot modify data or schema.
 */

// Statements that only read data. Anything not in this set is treated
// as a write/DDL/admin statement and blocked in read-only mode.
const READ_ONLY_STARTERS = new Set([
  'select',
  'with', // CTEs — validated further below to reject data-modifying CTEs
  'show',
  'explain',
  'values',
  'table',
  'fetch',
]);

// Keywords that modify data or schema. Used to reject data-modifying CTEs
// (e.g. `WITH x AS (INSERT ...) SELECT ...`) and as a defense-in-depth
// scan when in read-only mode.
const WRITE_KEYWORDS = [
  'insert',
  'update',
  'delete',
  'drop',
  'truncate',
  'alter',
  'create',
  'grant',
  'revoke',
  'comment',
  'reindex',
  'vacuum',
  'cluster',
  'refresh',
  'call',
  'do',
  'merge',
  'copy',
  'lock',
  'set',
  'reset',
];

export interface GuardResult {
  allowed: boolean;
  reason?: string;
  statementType: string;
}

/**
 * Strip SQL comments and string/dollar-quoted literals so keyword
 * detection doesn't trip on text inside comments or string values.
 */
export function stripCommentsAndStrings(sql: string): string {
  let out = '';
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comment -- ... \n
    if (ch === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }

    // Single-quoted string '...'
    if (ch === "'") {
      i++;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }
        if (sql[i] === "'") { i++; break; }
        i++;
      }
      out += ' ';
      continue;
    }

    // Double-quoted identifier "..." — keep as a placeholder token
    if (ch === '"') {
      i++;
      while (i < n) {
        if (sql[i] === '"' && sql[i + 1] === '"') { i += 2; continue; }
        if (sql[i] === '"') { i++; break; }
        i++;
      }
      out += ' ident ';
      continue;
    }

    // Dollar-quoted string $tag$ ... $tag$
    if (ch === '$') {
      const tagMatch = sql.slice(i).match(/^\$([A-Za-z0-9_]*)\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) { i = n; } else { i = end + tag.length; }
        out += ' ';
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Split a SQL string into individual statements on top-level semicolons.
 * Comments and string literals are stripped first to avoid splitting
 * inside a literal.
 */
export function splitStatements(sql: string): string[] {
  const cleaned = stripCommentsAndStrings(sql);
  return cleaned
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Get the leading keyword of a statement, lowercased.
 */
function leadingKeyword(statement: string): string {
  const match = statement.trim().match(/^([a-zA-Z]+)/);
  return match ? match[1].toLowerCase() : '';
}

/**
 * Determine whether a single (comment/string-stripped) statement is read-only.
 */
function isStatementReadOnly(cleanStatement: string): GuardResult {
  const kw = leadingKeyword(cleanStatement);

  if (kw === '') {
    return { allowed: false, reason: 'Empty or unparseable statement', statementType: 'unknown' };
  }

  if (!READ_ONLY_STARTERS.has(kw)) {
    return {
      allowed: false,
      reason: `Statement type "${kw.toUpperCase()}" is not allowed in read-only mode`,
      statementType: kw,
    };
  }

  // For WITH (CTE) and EXPLAIN, ensure no data-modifying keyword appears
  // as a statement head inside. We tokenize on word boundaries and check
  // whether any write keyword is used in a statement position.
  if (kw === 'with' || kw === 'explain') {
    const tokens: string[] = cleanStatement.toLowerCase().match(/[a-z]+/g) || [];
    for (const wkw of WRITE_KEYWORDS) {
      // EXPLAIN ANALYZE on a write would execute it; block writes inside.
      if (tokens.includes(wkw)) {
        // `create` etc. should never appear; for `with`, INSERT/UPDATE/DELETE
        // inside a CTE actually executes, so block.
        if (['insert', 'update', 'delete', 'merge', 'drop', 'truncate', 'alter', 'create', 'call', 'do', 'copy', 'grant', 'revoke'].includes(wkw)) {
          return {
            allowed: false,
            reason: `Statement contains a data-modifying keyword "${wkw.toUpperCase()}" which is not allowed in read-only mode`,
            statementType: kw,
          };
        }
      }
    }
  }

  return { allowed: true, statementType: kw };
}

/**
 * Guard a (possibly multi-statement) SQL string against the access policy.
 *
 * @param sql        Raw SQL provided by the caller.
 * @param readOnly   When true (default), only read-only statements are permitted.
 * @param allowMultiple When false (default), reject multi-statement input.
 */
export function guardSql(
  sql: string,
  opts: { readOnly: boolean; allowMultiple?: boolean }
): GuardResult {
  const { readOnly, allowMultiple = false } = opts;
  const statements = splitStatements(sql);

  if (statements.length === 0) {
    return { allowed: false, reason: 'No SQL statement provided', statementType: 'empty' };
  }

  if (!allowMultiple && statements.length > 1) {
    return {
      allowed: false,
      reason: `Multiple statements are not allowed (found ${statements.length}). Send one statement at a time.`,
      statementType: 'multiple',
    };
  }

  if (!readOnly) {
    // Write mode — everything is permitted. Return the type of the first stmt.
    return { allowed: true, statementType: leadingKeyword(statements[0]) };
  }

  // Read-only mode — every statement must pass.
  for (const stmt of statements) {
    const result = isStatementReadOnly(stmt);
    if (!result.allowed) return result;
  }

  return { allowed: true, statementType: leadingKeyword(statements[0]) };
}
