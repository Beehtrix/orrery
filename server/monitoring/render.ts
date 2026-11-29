import type { DependabotPr, Finding, MonitoringReport, ReportMeta } from './types.js';

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];

const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const cdata = (s: string): string => `<![CDATA[${s.replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
const md = (s: unknown): string =>
  String(s ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
const fmt = (iso: string, tz: string): string => `${new Date(iso).toLocaleString('en-CA', { timeZone: tz, hour12: false })}`;

export function sortedFindings(report: MonitoringReport): Finding[] {
  return [...report.findings].sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
}

const prState = (p: DependabotPr): string =>
  p.ready
    ? 'Ready'
    : p.checks === 'failing'
      ? 'Checks failing'
      : p.mergeable === 'conflicts'
        ? 'Conflicts'
        : p.checks === 'pending'
          ? 'Checks running'
          : 'Not ready';
const versions = (p: DependabotPr): string =>
  [p.package, p.fromVersion && p.toVersion ? `${p.fromVersion} -> ${p.toVersion}` : p.toVersion].filter(Boolean).join(' ');

/** Dependabot PRs ready first, then security updates, then oldest. */
export function sortedPrs(report: MonitoringReport): DependabotPr[] {
  return [...(report.dependabot ?? [])].sort(
    (a, b) => Number(b.ready) - Number(a.ready) || Number(b.security) - Number(a.security) || (b.ageDays ?? 0) - (a.ageDays ?? 0),
  );
}

export function vulnTotals(report: MonitoringReport): { critical: number; high: number; medium: number; low: number } {
  const sum = (k: 'critical' | 'high' | 'medium' | 'low'): number => (report.vulnerabilities ?? []).reduce((n, v) => n + v[k], 0);
  return { critical: sum('critical'), high: sum('high'), medium: sum('medium'), low: sum('low') };
}

function securityMarkdown(report: MonitoringReport): string[] {
  const prs = sortedPrs(report);
  const vulns = report.vulnerabilities ?? [];
  if (!prs.length && !vulns.length && !report.securitySummary) {
    return [];
  }
  const lines = ['## Dependencies and security', ''];
  if (report.securitySummary) {
    lines.push(report.securitySummary, '');
  }
  if (prs.length) {
    lines.push(
      `### Dependabot pull requests (${prs.filter((p) => p.ready).length} ready of ${prs.length})`,
      '',
      '| Repository | PR | Update | Type | Checks | Mergeable | Review | Age (days) | State |',
      '|---|---|---|---|---|---|---|---|---|',
    );
    lines.push(
      ...prs.map(
        (p) =>
          `| ${md(p.repository)} | [#${p.number}](${p.url}) ${md(p.title)} | ${md(versions(p))} | ${p.updateType}${p.security ? ' (security)' : ''} | ${p.checks} | ${p.mergeable} | ${p.review} | ${md(p.ageDays ?? '')} | ${prState(p)} |`,
      ),
      '',
    );
  }
  if (vulns.length) {
    const t = vulnTotals(report);
    lines.push(
      `### Snyk vulnerabilities (${t.critical} critical, ${t.high} high, ${t.medium} medium, ${t.low} low)`,
      '',
      '| Project | Critical | High | Medium | Low | Last tested |',
      '|---|---|---|---|---|---|',
    );
    lines.push(
      ...vulns.map(
        (v) =>
          `| ${v.projectUrl ? `[${md(v.project)}](${v.projectUrl})` : md(v.project)} | ${v.critical} | ${v.high} | ${v.medium} | ${v.low} | ${md(v.lastTested ?? '')} |`,
      ),
      '',
    );
    const top = vulns.flatMap((v) => v.issues.map((i) => ({ ...i, project: v.project }))).filter((i) => i.severity === 'critical' || i.severity === 'high');
    if (top.length) {
      lines.push('| Severity | Issue | CVE | Package | Fixed in | Dependabot PR | Project |', '|---|---|---|---|---|---|---|');
      lines.push(
        ...top.map(
          (i) =>
            `| ${i.severity} | ${i.url ? `[${md(i.title)}](${i.url})` : md(i.title)} | ${md(i.cve ?? '')} | ${md([i.package, i.version].filter(Boolean).join('@'))} | ${md(i.fixedIn ?? (i.fixable ? 'fix available' : 'no fix'))} | ${i.dependabotPr ? `#${i.dependabotPr}` : ''} | ${md(i.project)} |`,
        ),
        '',
      );
    }
  }
  return lines;
}

export function toMarkdown(report: MonitoringReport, meta: ReportMeta): string {
  const lines: string[] = [
    `# Daily monitoring report`,
    '',
    `- **Window:** ${fmt(meta.windowFrom, meta.timezone)} to ${fmt(meta.windowTo, meta.timezone)} (${meta.timezone})`,
    `- **Overall status:** ${report.overallStatus.toUpperCase()}`,
    `- **Services:** ${meta.services.join(', ')}`,
    `- **Environments:** ${meta.envs.join(', ')}`,
    '',
    '## Summary',
    '',
    report.summary,
    '',
    '## Service health',
    '',
    '| Service | Env | Status | Errors | Error change | p95 (ms) | Latency change | Notes |',
    '|---|---|---|---|---|---|---|---|',
    ...report.services.map(
      (s) =>
        `| ${md(s.service)} | ${md(s.env)} | ${md(s.status)} | ${md(s.errorCount ?? '')} | ${md(s.errorChange ?? '')} | ${md(s.p95LatencyMs ?? '')} | ${md(s.latencyChange ?? '')} | ${md(s.notes ?? '')} |`,
    ),
    '',
  ];
  if (report.incidents.length) {
    lines.push('## Incidents', '', '| Id | Title | Severity | Status |', '|---|---|---|---|');
    lines.push(
      ...report.incidents.map((i) => `| ${i.url ? `[${md(i.id)}](${i.url})` : md(i.id)} | ${md(i.title)} | ${md(i.severity ?? '')} | ${md(i.status ?? '')} |`),
      '',
    );
  }
  if (report.performance.length) {
    lines.push('## Performance', '', '| Service | Env | Metric | Current | Baseline | Change | Host | Notes |', '|---|---|---|---|---|---|---|---|');
    lines.push(
      ...report.performance.map(
        (p) =>
          `| ${md(p.service)} | ${md(p.env)} | ${md(p.metric)} | ${md(p.current)} | ${md(p.baseline)} | ${md(p.change)} | ${md(p.host ?? '')} | ${md(p.notes ?? '')} |`,
      ),
      '',
    );
  }
  lines.push('## Findings', '');
  if (report.findings.length === 0) {
    lines.push('No issues found.', '');
  }
  for (const f of sortedFindings(report)) {
    lines.push(`### [${f.severity.toUpperCase()}] ${f.title}`, '');
    lines.push(`- **Service:** ${f.service} (${f.env}) - ${f.category}`);
    if (f.occurrences !== undefined) {
      lines.push(`- **Occurrences:** ${f.occurrences}${f.firstSeen ? ` (first ${f.firstSeen}, last ${f.lastSeen ?? '?'})` : ''}`);
    }
    lines.push('', f.description, '');
    if (f.rootCause) {
      lines.push(`**Likely root cause:** ${f.rootCause}`, '');
    }
    if (f.dataAnalysis) {
      lines.push(`**Data analysis:** ${f.dataAnalysis}`, '');
    }
    if (f.proposedFix) {
      lines.push(`**Proposed fix (${f.fixType}):** ${f.proposedFix}`, '');
    }
    if (f.dataFixScript) {
      lines.push(
        `**Data fix script** (${[f.dataFixScript.server, f.dataFixScript.database].filter(Boolean).join(' / ')}) - review before running:`,
        '',
        '```sql',
        f.dataFixScript.script,
        '```',
        '',
      );
      if (f.dataFixScript.rollback) {
        lines.push('Rollback:', '', '```sql', f.dataFixScript.rollback, '```', '');
      }
    }
    if (f.codeFix) {
      lines.push(`**Code fix:** ${f.codeFix.repository} - ${f.codeFix.files.join(', ')}`, '', f.codeFix.description, '');
      if (f.codeFix.patch) {
        lines.push('```diff', f.codeFix.patch, '```', '');
      }
    }
    if (f.logs?.length) {
      lines.push(
        '**Logs:**',
        ...f.logs.map((l) => {
          const head = [l.timestamp, l.service && `${l.service}${l.env ? ` (${l.env})` : ''}`, l.status].filter(Boolean).join(' - ');
          const id = l.correlationId
            ? ` - CorrelationId: ${l.correlationUrl ? `[\`${l.correlationId}\`](${l.correlationUrl})` : `\`${l.correlationId}\``}`
            : '';
          return `- ${head ? `${head}: ` : ''}${l.message.replace(/\s+/g, ' ').slice(0, 300)}${id}${l.url ? ` - [Datadog](${l.url})` : ''}`;
        }),
        '',
      );
    }
    if (f.evidence.length) {
      lines.push('**Evidence:**', ...f.evidence.map((e) => `- ${e}`), '');
    }
    if (f.links.length) {
      lines.push('**Links:**', ...f.links.map((l) => `- ${l}`), '');
    }
  }
  if (report.recommendations.length) {
    lines.push('## Recommendations', '', ...report.recommendations.map((r) => `- ${r}`), '');
  }
  lines.push(...securityMarkdown(report));
  return lines.join('\n');
}

const STATUS_COLOR: Record<string, string> = {
  ok: 'Green',
  healthy: 'Green',
  warning: 'Yellow',
  degraded: 'Yellow',
  error: 'Red',
  incident: 'Red',
  unknown: 'Grey',
};
const SEVERITY_COLOR: Record<string, string> = { critical: 'Red', high: 'Red', medium: 'Yellow', low: 'Blue', info: 'Grey' };

function lozenge(text: string, color: string): string {
  return `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${color}</ac:parameter><ac:parameter ac:name="title">${esc(text)}</ac:parameter></ac:structured-macro>`;
}

function codeMacro(language: string, code: string): string {
  return `<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">${language}</ac:parameter><ac:plain-text-body>${cdata(code)}</ac:plain-text-body></ac:structured-macro>`;
}

function table(headers: string[], rows: string[][]): string {
  return `<table><tbody><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

/** Confluence storage format (XHTML with status lozenges and code macros), for the Confluence API or the source editor. */
export function toConfluenceStorage(report: MonitoringReport, meta: ReportMeta): string {
  const parts = [
    `<p><strong>Window:</strong> ${esc(fmt(meta.windowFrom, meta.timezone))} to ${esc(fmt(meta.windowTo, meta.timezone))} (${esc(meta.timezone)})<br/><strong>Overall status:</strong> ${lozenge(report.overallStatus, STATUS_COLOR[report.overallStatus] ?? 'Grey')}<br/><strong>Services:</strong> ${esc(meta.services.join(', '))}<br/><strong>Environments:</strong> ${esc(meta.envs.join(', '))}</p>`,
    '<h2>Summary</h2>',
    ...report.summary.split(/\n{2,}/).map((p) => `<p>${esc(p)}</p>`),
    '<h2>Service health</h2>',
    table(
      ['Service', 'Env', 'Status', 'Errors', 'Error change', 'p95 (ms)', 'Latency change', 'Notes'],
      report.services.map((s) => [
        esc(s.service),
        esc(s.env),
        lozenge(s.status, STATUS_COLOR[s.status] ?? 'Grey'),
        esc(s.errorCount ?? ''),
        esc(s.errorChange ?? ''),
        esc(s.p95LatencyMs ?? ''),
        esc(s.latencyChange ?? ''),
        esc(s.notes ?? ''),
      ]),
    ),
  ];
  if (report.incidents.length) {
    parts.push(
      '<h2>Incidents</h2>',
      table(
        ['Id', 'Title', 'Severity', 'Status'],
        report.incidents.map((i) => [i.url ? `<a href="${esc(i.url)}">${esc(i.id)}</a>` : esc(i.id), esc(i.title), esc(i.severity ?? ''), esc(i.status ?? '')]),
      ),
    );
  }
  if (report.performance.length) {
    parts.push(
      '<h2>Performance</h2>',
      table(
        ['Service', 'Env', 'Metric', 'Current', 'Baseline', 'Change', 'Host', 'Notes'],
        report.performance.map((p) => [p.service, p.env, p.metric, p.current, p.baseline, p.change, p.host ?? '', p.notes ?? ''].map(esc)),
      ),
    );
  }
  parts.push('<h2>Findings</h2>');
  if (report.findings.length === 0) {
    parts.push('<p>No issues found.</p>');
  }
  for (const f of sortedFindings(report)) {
    parts.push(`<h3>${lozenge(f.severity, SEVERITY_COLOR[f.severity] ?? 'Grey')} ${esc(f.title)}</h3>`);
    parts.push(
      `<p><strong>Service:</strong> ${esc(f.service)} (${esc(f.env)}) - ${esc(f.category)}${f.occurrences !== undefined ? `<br/><strong>Occurrences:</strong> ${esc(f.occurrences)}${f.firstSeen ? ` (first ${esc(f.firstSeen)}, last ${esc(f.lastSeen ?? '?')})` : ''}` : ''}</p>`,
      `<p>${esc(f.description)}</p>`,
    );
    if (f.rootCause) {
      parts.push(`<p><strong>Likely root cause:</strong> ${esc(f.rootCause)}</p>`);
    }
    if (f.dataAnalysis) {
      parts.push(`<p><strong>Data analysis:</strong> ${esc(f.dataAnalysis)}</p>`);
    }
    if (f.proposedFix) {
      parts.push(`<p><strong>Proposed fix (${esc(f.fixType)}):</strong> ${esc(f.proposedFix)}</p>`);
    }
    if (f.dataFixScript) {
      parts.push(
        `<p><strong>Data fix script</strong> (${esc([f.dataFixScript.server, f.dataFixScript.database].filter(Boolean).join(' / '))}), review before running:</p>`,
        codeMacro('sql', f.dataFixScript.script),
      );
      if (f.dataFixScript.rollback) {
        parts.push('<p>Rollback:</p>', codeMacro('sql', f.dataFixScript.rollback));
      }
    }
    if (f.codeFix) {
      parts.push(`<p><strong>Code fix:</strong> ${esc(f.codeFix.repository)} - ${esc(f.codeFix.files.join(', '))}</p><p>${esc(f.codeFix.description)}</p>`);
      if (f.codeFix.patch) {
        parts.push(codeMacro('diff', f.codeFix.patch));
      }
    }
    if (f.logs?.length) {
      parts.push(
        '<p><strong>Logs:</strong></p>',
        table(
          ['Time', 'Service', 'Message', 'CorrelationId', 'Datadog'],
          f.logs.map((l) => [
            esc(l.timestamp ?? ''),
            esc([l.service, l.env].filter(Boolean).join(' / ')),
            esc(l.message.replace(/\s+/g, ' ').slice(0, 300)),
            l.correlationId
              ? l.correlationUrl
                ? `<a href="${esc(l.correlationUrl)}"><code>${esc(l.correlationId)}</code></a>`
                : `<code>${esc(l.correlationId)}</code>`
              : '',
            l.url ? `<a href="${esc(l.url)}">Open logs</a>` : '',
          ]),
        ),
      );
    }
    if (f.evidence.length) {
      parts.push(`<p><strong>Evidence:</strong></p><ul>${f.evidence.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`);
    }
    if (f.links.length) {
      parts.push(`<ul>${f.links.map((l) => `<li><a href="${esc(l)}">${esc(l)}</a></li>`).join('')}</ul>`);
    }
  }
  if (report.recommendations.length) {
    parts.push('<h2>Recommendations</h2>', `<ul>${report.recommendations.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>`);
  }
  parts.push(...securityStorage(report));
  return parts.join('\n');
}

const SEV_COLOR: Record<string, string> = { critical: 'Red', high: 'Red', medium: 'Yellow', low: 'Blue' };
const link = (url: string | undefined, label: string): string => (url ? `<a href="${esc(url)}">${esc(label)}</a>` : esc(label));

function securityStorage(report: MonitoringReport): string[] {
  const prs = sortedPrs(report);
  const vulns = report.vulnerabilities ?? [];
  if (!prs.length && !vulns.length && !report.securitySummary) {
    return [];
  }
  const parts = ['<h2>Dependencies and security</h2>'];
  if (report.securitySummary) {
    parts.push(...report.securitySummary.split(/\n{2,}/).map((p) => `<p>${esc(p)}</p>`));
  }
  if (prs.length) {
    parts.push(
      `<h3>Dependabot pull requests (${prs.filter((p) => p.ready).length} ready of ${prs.length})</h3>`,
      table(
        ['Repository', 'Pull request', 'Update', 'Type', 'Checks', 'Mergeable', 'Review', 'Age (days)', 'State'],
        prs.map((p) => [
          esc(p.repository),
          link(p.url, `#${p.number} ${p.title}`),
          esc(versions(p)),
          `${esc(p.updateType)}${p.security ? ` ${lozenge('security', 'Red')}` : ''}`,
          lozenge(p.checks, p.checks === 'passing' ? 'Green' : p.checks === 'failing' ? 'Red' : 'Grey'),
          lozenge(p.mergeable, p.mergeable === 'clean' ? 'Green' : p.mergeable === 'conflicts' ? 'Red' : 'Grey'),
          esc(p.review),
          esc(p.ageDays ?? ''),
          lozenge(prState(p), p.ready ? 'Green' : p.checks === 'failing' || p.mergeable === 'conflicts' ? 'Red' : 'Yellow'),
        ]),
      ),
    );
  }
  if (vulns.length) {
    const t = vulnTotals(report);
    parts.push(
      `<h3>Snyk vulnerabilities</h3><p>${lozenge(`${t.critical} critical`, 'Red')} ${lozenge(`${t.high} high`, 'Red')} ${lozenge(`${t.medium} medium`, 'Yellow')} ${lozenge(`${t.low} low`, 'Blue')}</p>`,
      table(
        ['Project', 'Critical', 'High', 'Medium', 'Low', 'Last tested'],
        vulns.map((v) => [link(v.projectUrl, v.project), esc(v.critical), esc(v.high), esc(v.medium), esc(v.low), esc(v.lastTested ?? '')]),
      ),
    );
    const top = vulns.flatMap((v) => v.issues.map((i) => ({ ...i, project: v.project }))).filter((i) => i.severity === 'critical' || i.severity === 'high');
    if (top.length) {
      parts.push(
        table(
          ['Severity', 'Issue', 'CVE', 'Package', 'Fixed in', 'Dependabot PR', 'Project'],
          top.map((i) => [
            lozenge(i.severity, SEV_COLOR[i.severity] ?? 'Grey'),
            link(i.url, i.title),
            esc(i.cve ?? ''),
            esc([i.package, i.version].filter(Boolean).join('@')),
            esc(i.fixedIn ?? (i.fixable ? 'fix available' : 'no fix')),
            esc(i.dependabotPr ? `#${i.dependabotPr}` : ''),
            esc(i.project),
          ]),
        ),
      );
    }
  }
  return parts;
}

/** Standalone HTML; also what "Copy for Confluence" puts on the clipboard (the Confluence editor keeps tables and headings). */
export function toHtml(report: MonitoringReport, meta: ReportMeta): string {
  const body = toConfluenceStorage(report, meta)
    .replace(
      /<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">(\w+)<\/ac:parameter><ac:parameter ac:name="title">([^<]*)<\/ac:parameter><\/ac:structured-macro>/g,
      (_m, color: string, title: string) => `<span class="lozenge ${color.toLowerCase()}">${title.toUpperCase()}</span>`,
    )
    .replace(
      /<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">\w+<\/ac:parameter><ac:plain-text-body><!\[CDATA\[([\s\S]*?)\]\]><\/ac:plain-text-body><\/ac:structured-macro>/g,
      (_m, code: string) => `<pre><code>${esc(code.replace(/]]]]><!\[CDATA\[>/g, ']]>'))}</code></pre>`,
    );
  return `<!doctype html><html><head><meta charset="utf-8"><title>Monitoring report ${esc(meta.windowTo.slice(0, 10))}</title><style>
body{font-family:Segoe UI,Arial,sans-serif;max-width:1100px;margin:24px auto;color:#172b4d}table{border-collapse:collapse;margin:8px 0}th,td{border:1px solid #c1c7d0;padding:4px 8px;font-size:13px;text-align:left}th{background:#f4f5f7}
pre{background:#f4f5f7;padding:8px;overflow:auto}.lozenge{font-size:11px;font-weight:700;padding:1px 6px;border-radius:3px;background:#dfe1e6}.red{background:#ffebe6;color:#bf2600}.yellow{background:#fffae6;color:#974f0c}.green{background:#e3fcef;color:#006644}.blue{background:#deebff;color:#0747a6}
</style></head><body><h1>Daily monitoring report</h1>${body}</body></html>`;
}

// Prefix values that spreadsheets would evaluate as formulas (CSV injection).
const csvCell = (v: unknown): string =>
  `"${String(v ?? '')
    .replace(/^([=+\-@\t\r])/, "'$1")
    .replace(/"/g, '""')}"`;

export function dependabotCsv(report: MonitoringReport): string {
  const header = [
    'repository',
    'service',
    'number',
    'title',
    'url',
    'package',
    'from',
    'to',
    'update_type',
    'security',
    'checks',
    'mergeable',
    'review',
    'ready',
    'age_days',
  ];
  return [
    header.join(','),
    ...sortedPrs(report).map((p) =>
      [
        p.repository,
        p.service,
        p.number,
        p.title,
        p.url,
        p.package,
        p.fromVersion,
        p.toVersion,
        p.updateType,
        p.security,
        p.checks,
        p.mergeable,
        p.review,
        p.ready,
        p.ageDays,
      ]
        .map(csvCell)
        .join(','),
    ),
  ].join('\n');
}

export function snykCsv(report: MonitoringReport): string {
  const header = [
    'project',
    'target',
    'repository',
    'service',
    'severity',
    'score',
    'issue_id',
    'cve',
    'cwe',
    'title',
    'product',
    'exploit_maturity',
    'package',
    'version',
    'fixed_in',
    'fixable',
    'introduced',
    'dependabot_pr',
    'url',
    'project_url',
  ];
  return [
    header.join(','),
    ...(report.vulnerabilities ?? []).flatMap((v) =>
      v.issues.map((i) =>
        [
          v.project,
          v.target,
          v.repository,
          v.service,
          i.severity,
          i.score,
          i.id,
          i.cve,
          i.cwe,
          i.title,
          i.product,
          i.exploitMaturity,
          i.package,
          i.version,
          i.fixedIn,
          i.fixable,
          i.introduced,
          i.dependabotPr,
          i.url,
          v.projectUrl,
        ]
          .map(csvCell)
          .join(','),
      ),
    ),
  ].join('\n');
}

export function toCsv(report: MonitoringReport): string {
  const cell = csvCell;
  const header = [
    'severity',
    'service',
    'env',
    'category',
    'title',
    'occurrences',
    'first_seen',
    'last_seen',
    'root_cause',
    'fix_type',
    'proposed_fix',
    'repository',
    'files',
    'correlation_ids',
    'datadog_logs',
  ];
  return [
    header.join(','),
    ...sortedFindings(report).map((f) =>
      [
        f.severity,
        f.service,
        f.env,
        f.category,
        f.title,
        f.occurrences,
        f.firstSeen,
        f.lastSeen,
        f.rootCause,
        f.fixType,
        f.proposedFix,
        f.codeFix?.repository,
        f.codeFix?.files.join(' '),
        (f.logs ?? [])
          .map((l) => l.correlationId)
          .filter(Boolean)
          .join(' '),
        f.logs?.[0]?.url,
      ]
        .map(cell)
        .join(','),
    ),
  ].join('\n');
}
