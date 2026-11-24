import type { TestFinding } from '../engine/types.js';

export interface FindingDecision {
  id: string;
  action: 'fix' | 'accept';
  reason?: string;
}

const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const link = (url: string | undefined, text: string): string => (url && /^https:\/\//i.test(url) ? `<a href="${esc(url)}">${esc(text)}</a>` : esc(text));

function item(f: TestFinding, extra = ''): string {
  const parts = [
    `<b>${esc(f.id)}</b> [${esc(f.severity)}] ${esc(f.title)}`,
    f.expected ? `Expected: ${esc(f.expected)}` : '',
    f.actual ? `Actual: ${esc(f.actual)}` : '',
    f.evidence ? `Evidence: ${link(f.evidence, f.evidence)}` : '',
    extra,
  ].filter(Boolean);

  return `<li>${parts.join('<br/>')}</li>`;
}

/** Description of the fix task created for a fix cycle. */
export function fixTaskHtml(findings: TestFinding[], pageUrl: string | undefined, cycle: number): string {
  return [
    `<p>Fix cycle ${cycle}: the technical test on DEV found these issues${pageUrl ? ` (${link(pageUrl, 'test page')})` : ''}. Fix them in code with tests; the flow re-tests the cases on DEV after the merge.</p>`,
    `<ul>${findings.map((f) => item(f)).join('')}</ul>`,
  ].join('');
}

/** Story comment that records the findings accepted without a fix. */
export function acceptedHtml(accepted: (TestFinding & { reason: string })[], pageUrl: string | undefined): string {
  return [
    `<p>Technical test findings accepted without a fix${pageUrl ? ` (${link(pageUrl, 'test page')})` : ''}:</p>`,
    `<ul>${accepted.map((f) => item(f, `Accepted because: ${esc(f.reason)}`)).join('')}</ul>`,
    '<p>Recorded by Orrery.</p>',
  ].join('');
}

/** Checks a decision for every finding and splits them; throws a message for the user when one is missing or unexplained. */
export function splitDecisions(findings: TestFinding[], decisions: FindingDecision[]): { fix: TestFinding[]; accept: (TestFinding & { reason: string })[] } {
  const byId = new Map(decisions.map((d) => [d.id, d]));
  const missing = findings.filter((f) => !byId.has(f.id));
  if (missing.length) {
    throw new Error(`Choose Fix or Accept for ${missing.map((m) => m.id).join(', ')}.`);
  }
  const accept = findings.filter((f) => byId.get(f.id)!.action === 'accept').map((f) => ({ ...f, reason: byId.get(f.id)!.reason?.trim() ?? '' }));
  if (accept.some((a) => !a.reason)) {
    throw new Error('Give a reason for every accepted finding.');
  }

  return { fix: findings.filter((f) => byId.get(f.id)!.action === 'fix'), accept };
}
