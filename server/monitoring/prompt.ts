import type { Finding } from './types.js';

export interface MonitoringPromptInput {
  from: Date;
  to: Date;
  timezone: string;
  services: string[];
  envs: string[];
  datadogServer: string;
  githubServer?: string;
  databases: { name: string; envTag: string; kind: string; title?: string }[];
  githubOrgs: string[];
  serviceRepos: Record<string, string>;
  checkDependabot: boolean;
  snykServer?: string;
  checkSnyk: boolean;
  snykTargets?: string[];
  snykReportUrl?: string;
}

const iso = (d: Date): string => d.toISOString().replace('.000Z', 'Z');

/** Placeholders the monitoring instructions can use, with what they contain. */
export const PROMPT_VARIABLES: Record<string, string> = {
  windowFrom: 'Start of the monitoring window (ISO UTC)',
  windowTo: 'End of the monitoring window (ISO UTC)',
  baselineFrom: 'Start of the baseline window, which ends at windowFrom',
  timezone: 'Local time zone',
  services: 'Datadog services, comma-separated',
  envs: 'Datadog environments, comma-separated',
  datadogServer: 'Datadog MCP server name',
  githubServer: 'GitHub MCP server name (empty when unavailable)',
  githubOrgs: 'GitHub organizations, comma-separated',
  databases: 'One "  - `server` (kind, env X)" line per database MCP server (empty when none)',
  snykServer: 'Snyk MCP server name (empty when unavailable)',
  snykTargets: 'Snyk project targets of the daily Snyk report, as a JSON array (empty when Snyk is read per repository)',
  snykReportUrl: 'Link to the Snyk report the team checks daily (empty when none)',
  serviceRepos: '"service = owner/repo" pairs separated by "; " (empty when none)',
  servicesWithoutRepo: 'Services without a configured repository, comma-separated',
  checkDependabot: 'Dependabot check enabled',
  checkSnyk: 'Snyk check enabled',
  checkSecurity: 'Dependabot or Snyk check enabled',
};

/** Built-in monitoring instructions. `{{name}}` inserts a variable; `{{#if name}}...{{else}}...{{/if}}` keeps a block when the variable is set or true. */
export const DEFAULT_MONITORING_INSTRUCTIONS = `You are running the daily production monitoring for the services below. The human is not watching: work autonomously, read-only, and finish with \`submit_report\`.

Monitoring window: {{windowFrom}} to {{windowTo}} (UTC; local time zone {{timezone}}).
Baseline window for comparisons: {{baselineFrom}} to {{windowFrom}} (same length, just before).
Services (Datadog service tag): {{services}}
Environments (Datadog env tag): {{envs}}
Check every service in every selected environment where it exists.

MCP servers to use:
- Datadog: \`{{datadogServer}}\` (load the relevant Datadog skills first, for example datadog/ddsql before analyze_datadog_logs).
{{#if githubServer}}
- GitHub code: \`{{githubServer}}\`{{#if githubOrgs}} (organizations: {{githubOrgs}}){{/if}}.
{{else}}
- No GitHub server is available: skip the code analysis and say so.
{{/if}}
{{#if databases}}
- Databases (read-only; pick the one matching the environment and the service domain):
{{databases}}
{{else}}
- No database servers for these environments: skip the data analysis and say so.
{{/if}}
{{#if snykServer}}
- Snyk vulnerability reports: \`{{snykServer}}\`.
{{/if}}

{{#if serviceRepos}}
Repositories (owner/repo) per service: {{serviceRepos}}.
{{/if}}
{{#if servicesWithoutRepo}}
Find the GitHub repository of {{servicesWithoutRepo}} (code search for the Datadog service name, DD_SERVICE, or the repository name).
{{/if}}

Steps (call \`report_progress\` of the \`orchestrator\` MCP server at the start of each step):
1. Errors: for each service/env count error logs (status:error) in the window and the baseline, group them into patterns (message, error.kind, logger), with first/last seen. Also check APM error spans by resource, Datadog incidents created or active in the window, and monitors in Alert or Warn for these services.
   For every finding, put up to 5 representative log lines in \`logs\` (timestamp in ISO UTC, service, env, status, message, traceId). Always fill correlationId: read it from the @CorrelationId or @correlation.id attribute (add them with extra_columns / extra_fields) or from "CorrelationId=..." in the message. Pick lines with different correlation ids when possible. Do not put Datadog URLs in logs: the app builds the links.
2. Performance: p95 and p99 latency, request rate and error rate per service (APM spans) versus the baseline; flag degradations above 20%. Identify the hosts or containers running each service and check CPU, memory and restarts for anomalies, plus slow database and external calls (span resources).
3. Data: for every significant error pattern, extract the identifiers it mentions (ids, order numbers, tenant/organization ids) and query the matching environment database to find anomalies: records stuck in a state, failed or retried items, missing references, duplicates, inconsistent or corrupted data. Use small, targeted SELECT queries with TOP/LIMIT. Never change data.
4. Code: for every significant error, find the code that produced it (stack traces, message text, service name to repository) with the GitHub server, read the relevant files and explain where and why it fails.
5. Fix: propose a concrete fix per finding. If data must be repaired, give an idempotent SQL script scoped by a WHERE clause on the affected rows, preceded by a SELECT that previews them, plus a rollback when possible; it is only a suggestion, never run it. If code must change, give the repository (owner/repo), the files and a precise description (a unified diff when you are confident). Use fixType none when no action is needed.
{{#if checkSecurity}}
6. Dependencies and security (current state, not limited to the window), for every service repository:
{{#if checkDependabot}}
{{#if githubServer}}
   - Dependabot: with \`{{githubServer}}\` search open pull requests authored by Dependabot in each repository (query \`is:pr is:open author:app/dependabot repo:OWNER/REPO\`). For each one read the PR (title gives package and versions), its check runs/status and mergeable state, and its reviews. updateType comes from the semver jump; security = the PR body references a GHSA/CVE advisory. ready = not draft, checks passing and no conflicts. Verify every PR (pull_request_read get_status and get): do not leave checks or mergeable as unknown unless the tool fails; fill package, fromVersion and toVersion (for grouped updates use the first package and mention the others in notes).
{{else}}
   - Dependabot: no GitHub server is available; skip and say so in securitySummary.
{{/if}}
{{/if}}
{{#if checkSnyk}}
{{#if snykServer}}
{{#if snykTargets}}
   - Snyk: with \`{{snykServer}}\` call \`report_issues\` once with targets {{snykTargets}} (min_severity "high"); it returns the open issues of the Snyk "Issues detail" report filtered by these project targets. Report one vulnerabilities entry per Snyk project with its target, counts, last test date, link and the critical/high issues (id, CVE, CWE, risk score, exploit maturity, product, package, version, fixedIn, introduced, link); set service and repository when the target matches a monitored service repository (a target is the repository name with dots replaced by underscores, plus "_Code" for Snyk Code: Acme_Billing_Api and Acme_Billing_Api_Code are acme/Acme.Billing.Api). List the targets it returns as missing in securitySummary. When an open Dependabot PR upgrades the vulnerable package to a fixing version, set dependabotPr on the issue.{{#if snykReportUrl}} End securitySummary with a link to the full Snyk report: {{snykReportUrl}}{{/if}} Snyk is optional: if its calls fail (token, permissions), do not retry more than once, skip it and say so in one sentence in securitySummary; never let Snyk stop the monitoring.
{{else}}
   - Snyk: with \`{{snykServer}}\` call \`repo_vulnerabilities\` per repository (min_severity "medium"); it finds the Snyk targets named after the repository (e.g. Acme_Billing_Api and Acme_Billing_Api_Code). Report one vulnerabilities entry per Snyk project with its counts, last test date, link and the critical/high issues (package, version, fixedIn, link). When an open Dependabot PR upgrades the vulnerable package to a fixing version, set dependabotPr on the issue.{{#if snykReportUrl}} End securitySummary with a link to the full Snyk report: {{snykReportUrl}}{{/if}} Snyk is optional: if its calls fail (token, permissions, no project found), do not retry more than once, skip it and say so in one sentence in securitySummary; never let Snyk stop the monitoring.
{{/if}}
{{else}}
   - Snyk: no "Snyk reports" server is available; skip it and say so in one sentence in securitySummary.
{{/if}}
{{/if}}
   Summarize what needs action (ready PRs to merge, failing Dependabot PRs, critical/high vulnerabilities without a fix PR) in securitySummary. Do not merge, approve, comment or re-run anything.
{{/if}}
{{#if checkSecurity}}7{{else}}6{{/if}}. Call \`submit_report\` of the \`orchestrator\` MCP server exactly once with the structured report: overallStatus, an executive summary in Markdown, one services entry per service/env checked (even when healthy), findings ordered by impact, performance degradations, incidents, recommendations, the repositories you used per service{{#if checkSecurity}}, dependabot, vulnerabilities and securitySummary{{/if}}.

Severity: critical = outage or data loss, customer impact now; high = failing business flow or growing error rate; medium = recurring errors with limited impact; low = noise worth cleaning; info = observations.
Be factual: every finding must cite its evidence (queries, counts, trace ids, links). Do not include secrets or personal data. Do not create, modify or delete anything (no notebooks, monitors, issues or data changes).
`;

type Vars = Record<string, string | boolean>;

// Innermost block first: its body contains no other {{#if.
const BLOCK = /\{\{#if (\w+)\}\}((?:(?!\{\{#if )[\s\S])*?)(?:\{\{else\}\}((?:(?!\{\{#if )[\s\S])*?))?\{\{\/if\}\}/;

/** Renders a template: a line holding only a block tag disappears, unknown names and unbalanced blocks throw. */
export function renderTemplate(template: string, vars: Vars): string {
  let out = template.replace(/\r\n/g, '\n').replace(/^[ \t]*(\{\{(?:#if \w+|else|\/if)\}\})[ \t]*\n/gm, '$1');
  for (let m = BLOCK.exec(out); m; m = BLOCK.exec(out)) {
    if (!(m[1] in vars)) {
      throw new Error(`Unknown variable "${m[1]}" in {{#if}}`);
    }
    out = out.slice(0, m.index) + (vars[m[1]] ? m[2] : (m[3] ?? '')) + out.slice(m.index + m[0].length);
  }
  const stray = /\{\{\s*(#if\b[^}]*|else|\/if)\s*\}\}/.exec(out);
  if (stray) {
    throw new Error(`Unbalanced block tag {{${stray[1]}}}`);
  }
  out = out.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name: string) => {
    if (!(name in vars)) {
      throw new Error(`Unknown variable "{{${name}}}"`);
    }
    const v = vars[name];

    return typeof v === 'string' ? v : String(v);
  });

  return `${out.replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

export function promptVariables(i: MonitoringPromptInput): Vars {
  const baselineFrom = new Date(i.from.getTime() - (i.to.getTime() - i.from.getTime()));
  const known = i.services.filter((s) => i.serviceRepos[s]);

  return {
    windowFrom: iso(i.from),
    windowTo: iso(i.to),
    baselineFrom: iso(baselineFrom),
    timezone: i.timezone,
    services: i.services.join(', '),
    envs: i.envs.join(', '),
    datadogServer: i.datadogServer,
    githubServer: i.githubServer ?? '',
    githubOrgs: i.githubOrgs.join(', '),
    databases: i.databases.map((d) => `  - \`${d.name}\` (${d.kind}, env ${d.envTag}${d.title ? `, ${d.title}` : ''})`).join('\n'),
    snykServer: i.snykServer ?? '',
    serviceRepos: known.map((s) => `${s} = ${i.serviceRepos[s]}`).join('; '),
    servicesWithoutRepo: i.services.filter((s) => !i.serviceRepos[s]).join(', '),
    checkDependabot: i.checkDependabot,
    checkSnyk: i.checkSnyk,
    snykTargets: i.snykTargets?.length ? JSON.stringify(i.snykTargets) : '',
    snykReportUrl: i.snykReportUrl ?? '',
    checkSecurity: i.checkDependabot || i.checkSnyk,
  };
}

/** Rejects instructions that would not render or would never submit a report. */
export function validateInstructions(template: string): void {
  if (!template.includes('submit_report')) {
    throw new Error('The instructions must tell the agent to call `submit_report`, otherwise the run never produces a report.');
  }
  const sample = (on: boolean): MonitoringPromptInput => ({
    from: new Date(0),
    to: new Date(86_400_000),
    timezone: 'UTC',
    services: ['a', 'b'],
    envs: ['prd'],
    datadogServer: 'datadog',
    githubServer: on ? 'github' : undefined,
    databases: on ? [{ name: 'db', envTag: 'prd', kind: 'PostgreSQL' }] : [],
    githubOrgs: on ? ['org'] : [],
    serviceRepos: on ? { a: 'org/a' } : {},
    checkDependabot: on,
    snykServer: on ? 'snyk' : undefined,
    checkSnyk: on,
    snykTargets: on ? ['Target', 'Target_Code'] : [],
    snykReportUrl: on ? 'https://app.snyk.io/org/x/analytics' : '',
  });
  renderTemplate(template, promptVariables(sample(true)));
  renderTemplate(template, promptVariables(sample(false)));
}

export function monitoringPrompt(i: MonitoringPromptInput, instructions = DEFAULT_MONITORING_INSTRUCTIONS): string {
  return renderTemplate(instructions, promptVariables(i));
}

export function fixCoderPrompt(f: Finding, branch: string, baseBranch: string): string {
  return [
    'You are fixing a production issue found by the daily monitoring. Use the `implement-feature` skill conventions.',
    `You are in a dedicated git worktree on branch \`${branch}\` (base \`${baseBranch}\`). Do not switch branches.`,
    'Reproduce the reasoning first: read the code involved, confirm the root cause, then implement the smallest safe fix with tests. Run the tests. Commit locally; do NOT push yet.',
    'If the analysis below is wrong or the fix needs a product decision, call `ask_human` of the `orchestrator` MCP server and end your turn.',
    '',
    'Finding (JSON):',
    JSON.stringify(f, null, 2),
  ].join('\n');
}

export function fixReviewerPrompt(f: Finding, branch: string, baseBranch: string): string {
  return [
    'You are the code reviewer. Follow the `code-review` skill. You are read-only: never modify files.',
    `Review the diff of branch \`${branch}\` against \`${baseBranch}\`: it must fix the production issue "${f.title}" (${f.service}, ${f.env}) without unrelated changes, with tests.`,
    'When finished, call `submit_review` of the `orchestrator` MCP server exactly once.',
  ].join('\n');
}

export function fixPublisherPrompt(f: Finding, branch: string, baseBranch: string): string {
  return [
    `1. Push branch \`${branch}\` to origin (no force).`,
    `2. Open a pull request into \`${baseBranch}\`: on GitHub use the GitHub MCP server (or \`gh pr create\`); on Azure DevOps use the \`ado\` MCP server. Title: "fix: ${f.title.replace(/"/g, "'")}". In the description include the monitoring finding (service, env, occurrences, evidence, root cause) and how the fix was tested.`,
    '3. Call `report_status` of the `orchestrator` MCP server with the pull request URL.',
  ].join('\n');
}
