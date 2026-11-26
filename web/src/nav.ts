/** Remembers the page shown before the current one (hash routes), so detail pages can go back where the user came from. */
let previous: string | undefined;

window.addEventListener('hashchange', (e) => {
  const hash = new URL(e.oldURL).hash.replace(/^#/, '');
  previous = hash || undefined;
});

const LABELS: [RegExp, string][] = [
  [/^\/flows\/./, 'Back to the flow'],
  [/^\/flows/, 'Back to flows'],
  [/^\/e2e\/tests\/./, 'Back to the test'],
  [/^\/e2e\/runs\/./, 'Back to the run'],
  [/^\/e2e\/workitem\/./, 'Back to the work item tests'],
  [/^\/e2e/, 'Back to E2E tests'],
  [/^\/workitems/, 'Back to work items'],
  [/^\/monitoring/, 'Back to monitoring'],
  [/^\/deployments/, 'Back to deployments'],
  [/^\/automations/, 'Back to automations'],
  [/^\/dependabot/, 'Back to Dependabot'],
  [/^\/runs\/./, 'Back to the previous run'],
  [/^\/runs/, 'All runs'],
  [/^\/investigate/, 'Back to chat'],
];

/** Where Back goes: the previous page in the app, else `fallback` (opened from a link or after a reload). */
export function backTarget(fallback: { path: string; label: string }): { label: string; go: (navigate: (p: string) => void) => void } {
  if (!previous) {
    return { label: fallback.label, go: (navigate) => navigate(fallback.path) };
  }
  const label = LABELS.find(([re]) => re.test(previous!))?.[1] ?? 'Back';

  return { label, go: () => window.history.back() };
}
