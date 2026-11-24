import { describe, expect, it } from 'vitest';
import { checkCall, checkReadOnlySql, isWriteTool, toolVisible } from '../server/mcp/policy';

describe('checkReadOnlySql', () => {
  it.each([
    'SELECT * FROM orders WHERE id = 1',
    'with x as (select 1) select * from x',
    "SELECT 'delete from t' AS text",
    'select replace(name, \'a\', \'b\') from t;',
    'EXPLAIN SELECT 1',
  ])('allows %s', (sql) => {
    expect(checkReadOnlySql(sql)).toBeUndefined();
  });

  it.each([
    ['DELETE FROM orders', /Only SELECT/],
    ['SELECT 1; DROP TABLE x', /single statement/],
    ['WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', /delete/i],
    ['SELECT * INTO backup FROM t', /into/i],
    ['select pg_terminate_backend(123)', /pg_terminate_backend/],
    ['', /Empty/],
  ])('blocks %s', (sql, message) => {
    expect(checkReadOnlySql(sql)).toMatch(message);
  });
});

describe('tool policy', () => {
  const policy = { readOnly: true, toolAllow: ['create_snapshot'], toolDeny: ['drop_table'] };

  it('detects write tools from names and annotations', () => {
    expect(isWriteTool({ name: 'update_values' })).toBe(true);
    expect(isWriteTool({ name: 'wit_work_item_write' })).toBe(true);
    expect(isWriteTool({ name: 'query_data' })).toBe(false);
    expect(isWriteTool({ name: 'create_issue', annotations: { readOnlyHint: true } })).toBe(false);
    expect(isWriteTool({ name: 'list_things', annotations: { destructiveHint: true } })).toBe(true);
  });

  it('hides write tools on read-only servers unless allowed', () => {
    expect(toolVisible(policy, { name: 'update_values' })).toBe(false);
    expect(toolVisible(policy, { name: 'create_snapshot' })).toBe(true);
    expect(toolVisible(policy, { name: 'drop_table' })).toBe(false);
    expect(toolVisible({ ...policy, readOnly: false }, { name: 'update_values' })).toBe(true);
  });

  it('checks SQL arguments of read-only servers', () => {
    expect(checkCall(policy, { name: 'query' }, { sql: 'select 1' })).toBeUndefined();
    expect(checkCall(policy, { name: 'query' }, { sql: 'update t set a = 1' })).toMatch(/Only SELECT/);
    expect(checkCall({ ...policy, readOnly: false }, { name: 'query' }, { sql: 'update t set a = 1' })).toBeUndefined();
  });
});
