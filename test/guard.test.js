/**
 * Unit tests for the SQL safety guard.
 * Run with: node --test (after building, or via tsx/ts-node on src).
 *
 * These tests import from the built dist/ output.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardSql, splitStatements, stripCommentsAndStrings } from '../dist/guard.js';

// ─── Read-only mode: allowed statements ──────────────────────

test('allows simple SELECT', () => {
  assert.equal(guardSql('SELECT * FROM users', { readOnly: true }).allowed, true);
});

test('allows SELECT with WHERE and JOIN', () => {
  const sql = 'SELECT u.id, o.total FROM users u JOIN orders o ON o.user_id = u.id WHERE u.active';
  assert.equal(guardSql(sql, { readOnly: true }).allowed, true);
});

test('allows read-only CTE', () => {
  const sql = 'WITH recent AS (SELECT * FROM orders WHERE created_at > now() - interval \'7 days\') SELECT count(*) FROM recent';
  assert.equal(guardSql(sql, { readOnly: true }).allowed, true);
});

test('allows EXPLAIN', () => {
  assert.equal(guardSql('EXPLAIN SELECT * FROM users', { readOnly: true }).allowed, true);
});

test('allows SHOW', () => {
  assert.equal(guardSql('SHOW search_path', { readOnly: true }).allowed, true);
});

test('allows case-insensitive keywords', () => {
  assert.equal(guardSql('select 1', { readOnly: true }).allowed, true);
  assert.equal(guardSql('SeLeCt 1', { readOnly: true }).allowed, true);
});

// ─── Read-only mode: blocked statements ──────────────────────

test('blocks INSERT', () => {
  const r = guardSql('INSERT INTO users (name) VALUES (\'x\')', { readOnly: true });
  assert.equal(r.allowed, false);
});

test('blocks UPDATE', () => {
  assert.equal(guardSql('UPDATE users SET name = \'x\'', { readOnly: true }).allowed, false);
});

test('blocks DELETE', () => {
  assert.equal(guardSql('DELETE FROM users', { readOnly: true }).allowed, false);
});

test('blocks DROP', () => {
  assert.equal(guardSql('DROP TABLE users', { readOnly: true }).allowed, false);
});

test('blocks TRUNCATE', () => {
  assert.equal(guardSql('TRUNCATE users', { readOnly: true }).allowed, false);
});

test('blocks ALTER', () => {
  assert.equal(guardSql('ALTER TABLE users ADD COLUMN x int', { readOnly: true }).allowed, false);
});

test('blocks GRANT', () => {
  assert.equal(guardSql('GRANT ALL ON users TO public', { readOnly: true }).allowed, false);
});

// ─── Injection / evasion attempts ────────────────────────────

test('blocks data-modifying CTE (WITH ... INSERT)', () => {
  const sql = 'WITH x AS (INSERT INTO logs VALUES (1) RETURNING *) SELECT * FROM x';
  assert.equal(guardSql(sql, { readOnly: true }).allowed, false);
});

test('blocks DELETE hidden behind a comment', () => {
  const sql = 'SELECT 1; /* sneaky */ DELETE FROM users';
  // Multi-statement is blocked by default regardless.
  assert.equal(guardSql(sql, { readOnly: true }).allowed, false);
});

test('does not trip on write keyword inside a string literal', () => {
  const sql = "SELECT 'delete from users' AS note";
  assert.equal(guardSql(sql, { readOnly: true }).allowed, true);
});

test('does not trip on write keyword inside a column comment string', () => {
  const sql = "SELECT * FROM users WHERE bio = 'I want to drop everything'";
  assert.equal(guardSql(sql, { readOnly: true }).allowed, true);
});

test('blocks multiple statements by default', () => {
  const r = guardSql('SELECT 1; SELECT 2', { readOnly: true });
  assert.equal(r.allowed, false);
  assert.equal(r.statementType, 'multiple');
});

test('allows multiple statements when explicitly enabled', () => {
  const r = guardSql('SELECT 1; SELECT 2', { readOnly: true, allowMultiple: true });
  assert.equal(r.allowed, true);
});

test('blocks a write even when allowMultiple is set', () => {
  const r = guardSql('SELECT 1; DELETE FROM users', { readOnly: true, allowMultiple: true });
  assert.equal(r.allowed, false);
});

// ─── Write mode ──────────────────────────────────────────────

test('write mode allows INSERT', () => {
  assert.equal(guardSql('INSERT INTO users (name) VALUES (\'x\')', { readOnly: false }).allowed, true);
});

test('write mode allows DROP', () => {
  assert.equal(guardSql('DROP TABLE users', { readOnly: false }).allowed, true);
});

// ─── Helpers ─────────────────────────────────────────────────

test('stripCommentsAndStrings removes line comments', () => {
  const out = stripCommentsAndStrings('SELECT 1 -- comment\n, 2');
  assert.ok(!out.includes('comment'));
});

test('stripCommentsAndStrings removes block comments', () => {
  const out = stripCommentsAndStrings('SELECT /* x */ 1');
  assert.ok(!out.includes('x'));
});

test('splitStatements splits on top-level semicolons only', () => {
  const stmts = splitStatements("SELECT ';' AS a; SELECT 2");
  assert.equal(stmts.length, 2);
});

test('empty input is rejected', () => {
  assert.equal(guardSql('', { readOnly: true }).allowed, false);
  assert.equal(guardSql('   ', { readOnly: true }).allowed, false);
});
