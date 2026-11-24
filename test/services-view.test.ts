import { describe, expect, it } from 'vitest';
import { datadogRows, scopeTags, sumSeries, toSeries, versionHistory } from '../server/monitoring/services.js';

const HOUR = 3600_000;
const start = '2026-11-20T00:00:00Z';
const t0 = Date.parse(start);

describe('services view parsing', () => {
  it('reads the JSON rows from the render envelope and from plain text', () => {
    const inner = '<METADATA>x</METADATA>\n<JSON_DATA>\n[{"groups":{"env":"prd"},"values":{"q":1}}]\n</JSON_DATA>\n';

    expect(datadogRows(JSON.stringify({ content_text: inner }))).toEqual([{ groups: { env: 'prd' }, values: { q: 1 } }]);
    expect(datadogRows(inner)).toHaveLength(1);
    expect(datadogRows('<JSON_DATA>\n\n</JSON_DATA>')).toEqual([]);
  });

  it('splits a scope into tags', () => {
    expect(scopeTags('env:stg,image_tag:v1.2.3')).toEqual({ env: 'stg', image_tag: 'v1.2.3' });
  });

  it('turns empty CSV cells into nulls', () => {
    expect(toSeries({ values: '1,,2.5e+00,', start_time: start, interval_ms: HOUR }).values).toEqual([1, null, 2.5, null]);
  });

  it('sums aligned series and keeps gaps', () => {
    const a = { start: t0, intervalMs: HOUR, values: [1, null, null] };
    const b = { start: t0, intervalMs: HOUR, values: [2, 3, null] };

    expect(sumSeries([a, b])?.values).toEqual([3, 3, null]);
    expect(sumSeries([])).toBeUndefined();
  });

  it('lists the image tags per environment, newest first', () => {
    const history = versionHistory([
      { scope: 'env:prd,image_tag:v1.1', values: '2,2,,', start_time: start, interval_ms: HOUR },
      { scope: 'env:prd,image_tag:v1.2', values: ',,2,2', start_time: start, interval_ms: HOUR },
      { scope: 'env:prd,image_tag:N/A', values: '1,1,1,1', start_time: start, interval_ms: HOUR },
    ]);

    expect(history.get('prd')).toEqual([
      { tag: 'v1.2', firstSeen: t0 + 2 * HOUR, lastSeen: t0 + 3 * HOUR },
      { tag: 'v1.1', firstSeen: t0, lastSeen: t0 + HOUR },
    ]);
  });
});
