import { describe, expect, it } from 'vitest';
import { match, registeredRoutes, route } from '../web/src/demo/router';

describe('demo router', () => {
  it('prefers static segments over parameters whatever the registration order', () => {
    route('GET', '/test-demo/:id', () => 'param');
    route('GET', '/test-demo/tree', () => 'static');
    expect(match('GET', '/test-demo/tree')?.route.pattern).toBe('/test-demo/tree');
    expect(match('GET', '/test-demo/abc')?.params).toEqual({ id: 'abc' });
  });

  it('serves every endpoint from exactly one fixture', async () => {
    await import('../web/src/demo/index');
    const seen = registeredRoutes().map((r) => `${r.method} ${r.pattern}`);
    const duplicates = seen.filter((r, i) => seen.indexOf(r) !== i);
    expect(duplicates).toEqual([]);
  });
});
