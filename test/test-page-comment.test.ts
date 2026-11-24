import { describe, expect, it } from 'vitest';
import { testPageComment } from '../server/runs/testPage';

describe('test page comment', () => {
  it('links the page and escapes the texts', () => {
    // Given a test page and a summary with HTML characters
    const html = testPageComment('Technical test page (passed)', 'https://acme.atlassian.net/wiki/spaces/SPI/pages/1/A+B', '10 of 10 <b>passed</b>');

    // Then the comment carries a clickable link and no raw HTML from the summary
    expect(html).toContain('<a href="https://acme.atlassian.net/wiki/spaces/SPI/pages/1/A+B">');
    expect(html).toContain('<b>Technical test page (passed)</b>');
    expect(html).toContain('10 of 10 &lt;b&gt;passed&lt;/b&gt;');
  });
});
