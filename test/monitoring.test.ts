import { describe, expect, it } from 'vitest';
import { DEFAULT_MONITORING_INSTRUCTIONS, monitoringPrompt, renderTemplate, validateInstructions } from '../server/monitoring/prompt';
import { dependabotCsv, snykCsv, sortedPrs, toConfluenceStorage, toCsv, toHtml, toMarkdown, vulnTotals } from '../server/monitoring/render';
import { reportSchema } from '../server/monitoring/schema';
import { buildCatalog, enrichDependabot, missedSlot, parseTsv } from '../server/monitoring/service';
import { monitoringWindow, normalizeEnv } from '../server/monitoring/window';

const TZ = 'America/Toronto';

describe('monitoringWindow', () => {
  it('covers 6am yesterday to 6am today on a weekday', () => {
    // Wednesday 2026-11-18 08:30 Toronto (13:30 UTC)
    const w = monitoringWindow(new Date('2026-11-18T13:30:00Z'), 6, TZ);
    expect(w.from.toISOString()).toBe('2026-11-17T11:00:00.000Z');
    expect(w.to.toISOString()).toBe('2026-11-18T11:00:00.000Z');
  });

  it('covers Friday 6am to Monday 6am on a Monday', () => {
    // Monday 2026-11-16 06:30 Toronto
    const w = monitoringWindow(new Date('2026-11-16T11:30:00Z'), 6, TZ);
    expect(w.from.toISOString()).toBe('2026-11-13T11:00:00.000Z');
    expect(w.to.toISOString()).toBe('2026-11-16T11:00:00.000Z');
  });

  it('uses the previous boundary before 6am', () => {
    // Wednesday 05:00 Toronto -> window ends Tuesday 6am
    const w = monitoringWindow(new Date('2026-11-18T10:00:00Z'), 6, TZ);
    expect(w.to.toISOString()).toBe('2026-11-17T11:00:00.000Z');
    expect(w.from.toISOString()).toBe('2026-11-16T11:00:00.000Z');
  });

  it('handles daylight saving time', () => {
    // Tuesday 2026-07-14 07:00 Toronto (EDT, UTC-4)
    const w = monitoringWindow(new Date('2026-07-14T11:00:00Z'), 6, TZ);
    expect(w.to.toISOString()).toBe('2026-07-14T10:00:00.000Z');
  });
});

describe('missedSlot', () => {
  const expr = '0 7 * * 1,2,3,4,5';
  // Wednesday 2026-11-25 07:51 Toronto, after a nightly reboot and a late sign-in
  const now = new Date('2026-11-25T12:51:00Z');

  it.each([
    ['no report since the 7:00 slot', Date.parse('2026-11-24T12:46:00Z'), '2026-11-25T12:00:00.000Z'],
    ['no report at all', undefined, '2026-11-25T12:00:00.000Z'],
    ['a report started after the slot', Date.parse('2026-11-25T12:00:00Z'), undefined],
  ])('%s', (_, last, expected) => {
    expect(missedSlot(expr, TZ, now, last)?.toISOString()).toBe(expected);
  });

  it('ignores slots older than a day and non-scheduled days', () => {
    // Sunday 2026-11-29 09:00 Toronto: last slot was Friday
    expect(missedSlot(expr, TZ, new Date('2026-11-29T14:00:00Z'), undefined)).toBeUndefined();
  });
});

describe('Datadog catalog', () => {
  const tsv = '<METADATA></METADATA>\n<TSV_DATA>\nservice\tenv\tc\nbilling.api\tprd\t3.2e+06\nbilling.api\tdev\t100\nworker\t\t5\n\tprd\t9\n</TSV_DATA>';

  it('parses analyze_datadog_logs TSV output', () => {
    expect(parseTsv(tsv)).toHaveLength(4);
    expect(parseTsv(tsv)[0]).toEqual({ service: 'billing.api', env: 'prd', c: '3.2e+06' });
  });

  it('groups environments per service', () => {
    const c = buildCatalog(parseTsv(tsv));
    expect(c.services.map((s) => s.name)).toEqual(['billing.api', 'worker']);
    expect(c.services[0].envs).toEqual([
      { env: 'prd', count: 3200000 },
      { env: 'dev', count: 100 },
    ]);
    expect(c.envs.find((e) => e.env === 'prd')?.services).toBe(1);
  });

  it('normalizes env names', () => {
    expect(['prod', 'production', 'staging', 'stg', 'development', 'ppr'].map(normalizeEnv)).toEqual(['prd', 'prd', 'stg', 'stg', 'dev', 'ppr']);
  });
});

describe('report rendering', () => {
  const report = reportSchema.parse({
    overallStatus: 'degraded',
    summary: 'Errors in billing.\n\nSecond paragraph.',
    services: [{ service: 'billing.api', env: 'prd', status: 'error', errorCount: 42, errorChange: '+300%' }],
    findings: [
      {
        id: 'F2',
        title: 'Low thing',
        service: 'billing.api',
        env: 'prd',
        severity: 'low',
        category: 'error',
        description: 'minor',
        fixType: 'none',
      },
      {
        id: 'F1',
        title: 'Invoice <sync> fails',
        service: 'billing.api',
        env: 'prd',
        severity: 'critical',
        category: 'data',
        description: 'NullReference when tenant is missing',
        fixType: 'data',
        dataFixScript: { database: 'billing', script: "UPDATE t SET a = 1 WHERE id = 'x' -- ]]> tricky" },
      },
    ],
  });
  const meta = {
    id: 'r1',
    createdAt: 0,
    windowFrom: '2026-11-17T11:00:00.000Z',
    windowTo: '2026-11-18T11:00:00.000Z',
    timezone: TZ,
    services: ['billing.api'],
    envs: ['prd'],
  };

  it('fills defaults for omitted lists', () => {
    expect(report.performance).toEqual([]);
    expect(report.findings[0].evidence).toEqual([]);
  });

  it('orders findings by severity in every format', () => {
    const md = toMarkdown(report, meta);
    expect(md.indexOf('[CRITICAL]')).toBeLessThan(md.indexOf('[LOW]'));
    expect(toCsv(report).split('\n')[1]).toMatch(/^"critical"/);
  });

  it('escapes HTML and keeps CDATA valid in the Confluence format', () => {
    const xml = toConfluenceStorage(report, meta);
    expect(xml).toContain('Invoice &lt;sync&gt; fails');
    expect(xml).toContain('<ac:parameter ac:name="language">sql</ac:parameter>');
    expect(xml).toContain(']]]]><![CDATA[>');
    const html = toHtml(report, meta);
    expect(html).toContain('<pre><code>');
    expect(html).toContain('-- ]]&gt; tricky');
    expect(html).not.toContain('ac:structured-macro');
  });
});

describe('dependencies and security', () => {
  const report = reportSchema.parse({
    overallStatus: 'healthy',
    summary: 'ok',
    dependabot: [
      {
        repository: 'org/billing',
        number: 7,
        title: 'Bump a',
        url: 'https://github.com/org/billing/pull/7',
        checks: 'failing',
        mergeable: 'clean',
        ready: false,
      },
      {
        repository: 'org/billing',
        number: 9,
        title: '=HYPERLINK("x")',
        url: 'https://github.com/org/billing/pull/9',
        package: 'Newtonsoft.Json',
        fromVersion: '12.0.1',
        toVersion: '13.0.3',
        updateType: 'major',
        security: true,
        checks: 'passing',
        mergeable: 'clean',
        ready: true,
      },
    ],
    vulnerabilities: [
      {
        project: 'org/billing(main):Billing.csproj',
        projectUrl: 'https://app.snyk.io/org/x/project/1',
        critical: 1,
        high: 2,
        issues: [
          {
            id: 'SNYK-DOTNET-1',
            title: 'Deserialization',
            severity: 'critical',
            package: 'Newtonsoft.Json',
            version: '12.0.1',
            fixedIn: '13.0.1',
            dependabotPr: 9,
          },
        ],
      },
    ],
  });
  const meta = {
    id: 'r1',
    createdAt: 0,
    windowFrom: '2026-11-17T11:00:00.000Z',
    windowTo: '2026-11-18T11:00:00.000Z',
    timezone: TZ,
    services: ['billing.api'],
    envs: ['prd'],
  };

  it('defaults the PR and issue fields', () => {
    expect(report.dependabot[0].updateType).toBe('unknown');
    expect(report.dependabot[0].security).toBe(false);
    expect(report.vulnerabilities[0].medium).toBe(0);
    expect(report.vulnerabilities[0].issues[0].fixable).toBe(false);
    expect(report.repositories).toEqual([]);
  });

  it('lists ready PRs first and totals vulnerabilities', () => {
    expect(sortedPrs(report).map((p) => p.number)).toEqual([9, 7]);
    expect(vulnTotals(report)).toEqual({ critical: 1, high: 2, medium: 0, low: 0 });
    const md = toMarkdown(report, meta);
    expect(md).toContain('### Dependabot pull requests (1 ready of 2)');
    expect(md).toContain('| critical | Deserialization |  | Newtonsoft.Json@12.0.1 | 13.0.1 | #9 |');
    expect(md.indexOf('#9')).toBeLessThan(md.indexOf('#7'));
  });

  it('renders lozenges in the Confluence format', () => {
    const xml = toConfluenceStorage(report, meta);
    expect(xml).toContain('<h2>Dependencies and security</h2>');
    expect(xml).toContain('Ready');
    expect(xml).toContain('1 critical');
  });

  it('fills package, versions and update type from Dependabot titles', () => {
    const pr = {
      repository: 'o/r',
      url: 'u',
      updateType: 'unknown',
      security: false,
      checks: 'unknown',
      mergeable: 'unknown',
      review: 'unknown',
      ready: false,
    } as const;
    const [a, b, c] = enrichDependabot([
      { ...pr, number: 1, title: 'build(deps): Bump Aspire.Hosting.Redis from 13.6.5 to 17.0.0' },
      { ...pr, number: 2, title: 'build(deps): Bump Microsoft.AspNetCore.DataProtection and 13 others' },
      { ...pr, number: 3, title: 'Bump x from 1.2.3 to 1.2.9', package: 'kept' },
    ]);
    expect([a.package, a.fromVersion, a.toVersion, a.updateType]).toEqual(['Aspire.Hosting.Redis', '13.6.5', '17.0.0', 'major']);
    expect([b.package, b.updateType]).toEqual(['Microsoft.AspNetCore.DataProtection +13', 'unknown']);
    expect([c.package, c.updateType]).toEqual(['kept', 'patch']);
  });

  it('neutralizes spreadsheet formulas in CSV exports', () => {
    const csv = dependabotCsv(report);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(snykCsv(report).split('\n')).toHaveLength(2);
  });

  it('asks the agent for Dependabot and Snyk only when enabled and available', () => {
    const base = {
      from: new Date('2026-11-17T11:00:00Z'),
      to: new Date('2026-11-18T11:00:00Z'),
      timezone: TZ,
      services: ['billing.api', 'worker'],
      envs: ['prd'],
      datadogServer: 'datadog',
      githubServer: 'github',
      databases: [],
      githubOrgs: ['org'],
      serviceRepos: { 'billing.api': 'org/billing' },
    };
    const on = monitoringPrompt({ ...base, checkDependabot: true, checkSnyk: true, snykServer: 'snyk' });
    expect(on).toContain('author:app/dependabot');
    expect(on).toContain('repo_vulnerabilities');
    expect(on).toContain('billing.api = org/billing');
    expect(on).toContain('Find the GitHub repository of worker');
    const off = monitoringPrompt({ ...base, checkDependabot: false, checkSnyk: false });
    expect(off).not.toContain('Dependabot');
    expect(off).toContain('6. Call `submit_report`');
    const report = monitoringPrompt({
      ...base,
      checkDependabot: false,
      checkSnyk: true,
      snykServer: 'snyk',
      snykTargets: ['Acme_Billing_Api', 'Acme_Billing_Api_Code'],
      snykReportUrl: 'https://app.snyk.io/org/acme/analytics/reports/issues-detail',
    });
    expect(report).toContain('call `report_issues` once with targets ["Acme_Billing_Api","Acme_Billing_Api_Code"]');
    expect(report).not.toContain('repo_vulnerabilities');
    expect(report).toContain('link to the full Snyk report: https://app.snyk.io/org/acme/analytics/reports/issues-detail');
  });

  it('renders edited instructions with variables and blocks', () => {
    const template =
      'Check {{services}}\n{{#if githubServer}}\nuse {{githubServer}}\n{{else}}\nno github\n{{/if}}\n{{#if checkSecurity}}7{{else}}6{{/if}}. submit_report';
    expect(renderTemplate(template, { services: 'a, b', githubServer: 'gh', checkSecurity: false })).toBe('Check a, b\nuse gh\n6. submit_report\n');
    expect(renderTemplate(template, { services: 'a', githubServer: '', checkSecurity: true })).toBe('Check a\nno github\n7. submit_report\n');
  });

  it.each([
    ['Hello {{nope}} submit_report', 'Unknown variable "{{nope}}"'],
    ['{{#if nope}}x{{/if}} submit_report', 'Unknown variable "nope"'],
    ['{{#if services}}x submit_report', 'Unbalanced block tag'],
    ['Check {{services}}', 'submit_report'],
  ])('rejects invalid instructions %s', (template, error) => {
    expect(() => validateInstructions(template)).toThrow(error);
  });

  it('accepts the built-in instructions', () => {
    expect(() => validateInstructions(DEFAULT_MONITORING_INSTRUCTIONS)).not.toThrow();
  });
});
