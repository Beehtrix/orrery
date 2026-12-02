import { describe, expect, it } from 'vitest';
import { clip } from '../server/util';

describe('clip', () => {
  it('keeps text that already fits within max unchanged', () => {
    expect(clip('hello', 10)).toBe('hello');
    expect(clip('exactly-fifteen', 15)).toBe('exactly-fifteen');
    expect(clip('', 10)).toBe('');
  });

  it('truncates long text so the result is exactly max and ends with ...', () => {
    const clipped = clip('a'.repeat(200), 150);
    expect(clipped).toHaveLength(150);
    expect(clipped.endsWith('...')).toBe(true);
    expect(clipped).toBe(`${'a'.repeat(147)}...`);
  });

  it('does not throw or exceed max when max is below 3', () => {
    expect(clip('abcdef', 0)).toBe('');
    expect(clip('abcdef', 1)).toBe('.');
    expect(clip('abcdef', 2)).toBe('..');
    expect(clip('abcdef', 3)).toBe('...');
    expect(clip('abcdef', -1)).toBe('');
    expect(clip('abcdef', 0).length).toBeLessThanOrEqual(0);
    expect(clip('abcdef', 1)).toHaveLength(1);
    expect(clip('abcdef', 2)).toHaveLength(2);
    expect(clip('abcdef', 3)).toHaveLength(3);
  });
});
