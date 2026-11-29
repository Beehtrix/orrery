import { describe, expect, it } from 'vitest';
import { correlationIdIn, correlationIdsIn, correlationQuery, datadogAppUrl, enrichFindings, evidenceLogsUrl, logsUrl } from '../server/monitoring/datadog.js';
import type { Finding } from '../server/monitoring/types.js';

const finding = (over: Partial<Finding> = {}): Finding => ({
  id: 'F1',
  title: 'Snapshot fails',
  service: 'billing-api',
  env: 'stg',
  severity: 'high',
  category: 'error',
  description: '',
  evidence: [],
  logs: [],
  fixType: 'code',
  links: [],
  ...over,
});

describe('datadog links', () => {
  it.each([
    [undefined, 'https://app.datadoghq.com'],
    ['https://mcp.datadoghq.com/api/unstable/mcp-server/mcp', 'https://app.datadoghq.com'],
    ['https://mcp.us3.datadoghq.com/api/unstable/mcp-server/mcp', 'https://us3.datadoghq.com'],
    ['https://mcp.datadoghq.eu/api/unstable/mcp-server/mcp', 'https://app.datadoghq.eu'],
    ['https://evil.example.com/mcp', 'https://app.datadoghq.com'],
  ])('maps the MCP url %s to the Datadog app %s', (url, app) => {
    expect(datadogAppUrl(url)).toBe(app);
  });

  it('builds a Logs Explorer url filtered by correlation id', () => {
    const url = new URL(logsUrl('https://app.datadoghq.com', correlationQuery('ee86bb17-c174-4556-b993-52f61daf6b96'), 1000, 2000));
    expect(url.pathname).toBe('/logs');
    expect(url.searchParams.get('query')).toBe(
      '@CorrelationId:ee86bb17-c174-4556-b993-52f61daf6b96 OR @correlation.id:ee86bb17-c174-4556-b993-52f61daf6b96 OR "ee86bb17-c174-4556-b993-52f61daf6b96"',
    );
    expect(url.searchParams.get('from_ts')).toBe('1000');
    expect(url.searchParams.get('to_ts')).toBe('2000');
    expect(url.searchParams.get('live')).toBe('false');
  });

  it.each([
    ['Error building snapshot CorrelationId=ee86bb17-c174-4556-b993-52f61daf6b96 Acme.Handler', 'ee86bb17-c174-4556-b993-52f61daf6b96'],
    ['correlation_id: "abc-123-def"', 'abc-123-def'],
    ['no id here', undefined],
  ])('reads the correlation id from %s', (text, id) => {
    expect(correlationIdIn(text)).toBe(id);
  });

  it('takes every correlation id a line lists', () => {
    expect(correlationIdsIn('Logs: env:prd (CorrelationId 5f9a198d-7d5d-44c9-98f8-cfcb775a7d57 and 30682a5f-547a-487f-b434-719fa68141f4)')).toEqual([
      '5f9a198d-7d5d-44c9-98f8-cfcb775a7d57',
      '30682a5f-547a-487f-b434-719fa68141f4',
    ]);
    expect(correlationIdsIn('trace 5f9a198d-7d5d-44c9-98f8-cfcb775a7d57')).toEqual([]);
  });

  it('links every log, around its time, by correlation id or by service and message', () => {
    const [f] = enrichFindings(
      [
        finding({
          logs: [
            { timestamp: '2026-11-19T03:00:39Z', message: 'Error building Partner snapshot CorrelationId=ee86bb17-c174-4556-b993-52f61daf6b96' },
            { message: 'Unknown skuType: "x"\r\nstack', service: 'billing-api', env: 'stg' },
          ],
          evidence: ['Query service:billing-api', 'Sample CorrelationId=11111111-2222-3333-4444-555555555555 failed'],
        }),
      ],
      'https://app.datadoghq.com',
      '2026-11-18T11:00:00Z',
      '2026-11-19T11:00:00Z',
    );
    expect(f.logs).toHaveLength(3);
    const first = new URL(f.logs[0].correlationUrl!);
    expect(f.logs[0].correlationId).toBe('ee86bb17-c174-4556-b993-52f61daf6b96');
    expect(first.searchParams.get('query')).toContain('@CorrelationId:ee86bb17-c174-4556-b993-52f61daf6b96');
    expect(Number(first.searchParams.get('from_ts'))).toBe(Date.parse('2026-11-19T02:00:39Z'));
    expect(Number(first.searchParams.get('to_ts'))).toBe(Date.parse('2026-11-19T04:00:39Z'));
    expect(f.logs[1].correlationUrl).toBeUndefined();
    expect(new URL(f.logs[1].url!).searchParams.get('query')).toBe('service:billing-api env:stg "Unknown skuType x"');
    // No time: the report window, one hour wider on each side.
    expect(Number(new URL(f.logs[1].url!).searchParams.get('from_ts'))).toBe(Date.parse('2026-11-18T10:00:00Z'));
    expect(f.logs[2].correlationId).toBe('11111111-2222-3333-4444-555555555555');
  });

  it('does not put unsafe correlation ids in queries', () => {
    const [f] = enrichFindings(
      [finding({ logs: [{ message: 'x', correlationId: 'a b OR *' }] })],
      'https://app.datadoghq.com',
      '2026-11-18T11:00:00Z',
      '2026-11-19T11:00:00Z',
    );
    expect(f.logs[0].correlationUrl).toBeUndefined();
    expect(new URL(f.logs[0].url!).searchParams.get('query')).not.toContain('OR *');
  });
});

describe('evidenceLogsUrl', () => {
  const app = 'https://app.datadoghq.com';
  const at = '2026-11-19T20:00:00Z';

  it('links a test case by correlation id, service and env around the call', () => {
    // Given the id sent with a request and the time of the call
    // When the link is built
    const url = new URL(evidenceLogsUrl(app, { correlationId: '11111111-2222-3333-4444-555555555555', service: 'billing-api', env: 'dev', at, minutes: 10 }));

    // Then it searches that id for the service and env in a window of 10 minutes each side
    expect(url.origin + url.pathname).toBe(`${app}/logs`);
    expect(url.searchParams.get('query')).toBe(
      'service:billing-api env:dev (@CorrelationId:11111111-2222-3333-4444-555555555555 OR @correlation.id:11111111-2222-3333-4444-555555555555 OR "11111111-2222-3333-4444-555555555555")',
    );
    expect(Number(url.searchParams.get('from_ts'))).toBe(Date.parse(at) - 600_000);
    expect(Number(url.searchParams.get('to_ts'))).toBe(Date.parse(at) + 600_000);
  });

  it('refuses a link without anything to search, and ids that could change the query', () => {
    expect(() => evidenceLogsUrl(app, {})).toThrow('Give a correlationId');
    expect(() => evidenceLogsUrl(app, { correlationId: 'x" OR service:*' })).toThrow('correlationId');
    expect(() => evidenceLogsUrl(app, { service: 'a b' })).toThrow('service');
    expect(() => evidenceLogsUrl(app, { query: 'x', at: 'yesterday' })).toThrow('ISO');
  });
});
