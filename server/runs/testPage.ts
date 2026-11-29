import { escapeHtml } from '../util.js';

/** Work item comment with the Confluence page of a test, so it shows in the Discussion and not only in the Links tab. */
export function testPageComment(label: string, pageUrl: string, summary?: string): string {
  const url = escapeHtml(pageUrl);
  return [
    `<p><b>${escapeHtml(label)}</b>: <a href="${url}">${url}</a></p>`,
    summary ? `<p>${escapeHtml(summary.slice(0, 600))}</p>` : '',
    '<p>Added by Orrery.</p>',
  ].join('');
}
