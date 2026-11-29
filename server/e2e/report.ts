import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { refOf } from '../trackers/common.js';
import { runDir } from './store.js';
import type { Artifact, E2eRun, StepResult } from './types.js';
import { zip } from './zip.js';

const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const json = (v: unknown): string => (typeof v === 'string' ? v : (JSON.stringify(v, null, 2) ?? ''));

export function duration(ms?: number): string {
  if (ms === undefined) {
    return '';
  }
  if (ms < 1000) {
    return `${ms} ms`;
  }
  const s = ms / 1000;

  return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

const STEP_LABEL: Record<StepResult['type'], string> = {
  http: 'HTTP request',
  browser: 'Browser',
  mcp: 'MCP tool',
  'rabbit-publish': 'Publish message',
  'rabbit-expect': 'Expect message',
  command: 'Command',
  wait: 'Wait',
  set: 'Set variables',
  manual: 'Manual check',
};

export const stepLabel = (t: StepResult['type']): string => STEP_LABEL[t];

export function runCounts(run: E2eRun): { passed: number; failed: number; skipped: number; total: number } {
  return {
    passed: run.steps.filter((s) => s.status === 'passed').length,
    failed: run.steps.filter((s) => s.status === 'failed').length,
    skipped: run.steps.filter((s) => s.status === 'skipped').length,
    total: run.steps.length,
  };
}

const runDuration = (run: E2eRun): number | undefined => (run.endedAt ? run.endedAt - run.startedAt : undefined);

function artifactFile(runId: string, a: Artifact): string | undefined {
  const file = path.join(runDir(runId), a.file);

  return existsSync(file) ? file : undefined;
}

function dataUri(runId: string, a: Artifact): string | undefined {
  const file = artifactFile(runId, a);

  return file ? `data:${a.mimeType};base64,${readFileSync(file).toString('base64')}` : undefined;
}

const COLORS: Record<string, string> = {
  passed: '#059669',
  failed: '#dc2626',
  error: '#dc2626',
  skipped: '#6b7280',
  cancelled: '#6b7280',
  running: '#0284c7',
  waiting: '#d97706',
  pending: '#6b7280',
};

const pill = (status: string): string => `<span class="pill" style="background:${COLORS[status] ?? '#6b7280'}">${esc(status.toUpperCase())}</span>`;

/** Self-contained HTML report: screenshots are embedded unless `imageSrc` points elsewhere (zip bundle). */
export function toHtml(run: E2eRun, imageSrc: (a: Artifact) => string | undefined = (a) => dataUri(run.id, a)): string {
  const c = runCounts(run);
  const wi = run.workItem
    ? `<a href="${esc(run.workItem.url ?? '#')}">${refOf(run.workItem)}</a>${run.workItem.title ? ` ${esc(run.workItem.title)}` : ''}`
    : '<span class="muted">none</span>';
  const vars = [
    ...run.env.vars.map(
      (v) => `<tr><td><code>${esc(v.key)}</code></td><td>${v.secret ? '<span class="muted">(secret)</span>' : esc(v.value)}</td><td>environment</td></tr>`,
    ),
    ...run.test.vars.map(
      (v) =>
        `<tr><td><code>${esc(v.key)}</code></td><td>${esc(run.inputs[v.key] ?? v.value)}</td><td>${v.key in run.inputs ? 'run input' : 'test default'}</td></tr>`,
    ),
  ].join('');
  const overview = run.steps
    .map(
      (s, i) =>
        `<tr><td>${i + 1}</td><td><a href="#step-${i + 1}">${esc(s.title)}</a></td><td>${esc(stepLabel(s.type))}</td><td>${pill(s.status)}</td><td>${esc(duration(s.durationMs))}</td><td>${s.assertions.length ? `${s.assertions.filter((a) => a.passed).length}/${s.assertions.length}` : '-'}</td></tr>`,
    )
    .join('');
  const steps = run.steps
    .map((s, i) => {
      const def = run.test.steps.find((d) => d.id === s.stepId);
      const assertions = s.assertions.length
        ? `<h4>Assertions</h4><table><tr><th></th><th>Check</th><th>Actual</th></tr>${s.assertions
            .map(
              (a) =>
                `<tr><td>${a.passed ? '<span class="ok">&#10004;</span>' : '<span class="ko">&#10008;</span>'}</td><td>${esc(a.label)}${a.message ? `<div class="ko small">${esc(a.message)}</div>` : ''}</td><td><code>${esc(JSON.stringify(a.actual) ?? 'undefined').slice(0, 500)}</code></td></tr>`,
            )
            .join('')}</table>`
        : '';
      const extracted = Object.keys(s.extracted).length
        ? `<h4>Extracted variables</h4><table>${Object.entries(s.extracted)
            .map(([k, v]) => `<tr><td><code>${esc(k)}</code></td><td><code>${esc(json(v)).slice(0, 2000)}</code></td></tr>`)
            .join('')}</table>`
        : '';
      const manual = s.manual
        ? `<h4>Manual check</h4><p class="pre">${esc(s.manual.instructions)}</p>${s.manual.passed !== undefined ? `<p>Decision: <b>${s.manual.passed ? 'passed' : 'failed'}</b>${s.manual.note ? ` &mdash; ${esc(s.manual.note)}` : ''}</p>` : ''}`
        : '';
      const images = s.artifacts
        .filter((a) => a.kind === 'screenshot')
        .map((a) => {
          const src = imageSrc(a);

          return src
            ? `<figure><img src="${esc(src)}" alt="${esc(a.caption ?? a.file)}"><figcaption>${esc(a.caption ?? a.file)} &middot; ${esc(new Date(a.at).toLocaleString())}</figcaption></figure>`
            : '';
        })
        .join('');

      return `<section class="step ${esc(s.status)}" id="step-${i + 1}">
<h3><span class="num">${i + 1}</span> ${esc(s.title)} ${pill(s.status)}</h3>
<div class="meta">${esc(stepLabel(s.type))}${s.durationMs !== undefined ? ` &middot; ${esc(duration(s.durationMs))}` : ''}${s.attempts > 1 ? ` &middot; ${s.attempts} attempts` : ''}${s.startedAt ? ` &middot; started ${esc(new Date(s.startedAt).toLocaleTimeString())}` : ''}</div>
${def?.notes ? `<p class="pre muted">${esc(def.notes)}</p>` : ''}
${s.error ? `<div class="error">${esc(s.error)}</div>` : ''}
${manual}${assertions}${extracted}
${s.input !== undefined ? `<details open><summary>Input</summary><pre>${esc(json(s.input))}</pre></details>` : ''}
${s.output !== undefined ? `<details open><summary>Output</summary><pre>${esc(json(s.output))}</pre></details>` : ''}
${s.logs.length ? `<details><summary>Logs (${s.logs.length})</summary><pre>${esc(s.logs.join('\n'))}</pre></details>` : ''}
${images ? `<div class="shots">${images}</div>` : ''}
</section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(run.testName)} - ${esc(run.status)} - ${esc(run.env.name)}</title>
<style>
body{font-family:Segoe UI,system-ui,-apple-system,sans-serif;color:#111827;max-width:1100px;margin:0 auto;padding:32px 24px;line-height:1.45;font-size:14px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:32px 0 12px;border-bottom:1px solid #e5e7eb;padding-bottom:6px}h3{font-size:16px;margin:0 0 4px;display:flex;align-items:center;gap:8px}h4{margin:14px 0 6px;font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:#4b5563}
.pill{display:inline-block;color:#fff;border-radius:999px;padding:1px 10px;font-size:11px;font-weight:600;letter-spacing:.04em}
.muted{color:#6b7280}.small{font-size:12px}.ok{color:#059669;font-weight:700}.ko{color:#dc2626}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:16px 0}
.card{border:1px solid #e5e7eb;border-radius:10px;padding:10px 12px}.card b{display:block;font-size:20px}
table{border-collapse:collapse;width:100%;margin:4px 0}th,td{text-align:left;border-bottom:1px solid #f0f0f0;padding:5px 8px;vertical-align:top}th{font-size:12px;color:#6b7280;font-weight:600}
code,pre{font-family:Cascadia Code,Consolas,monospace;font-size:12px}pre{background:#f8fafc;border:1px solid #e5e7eb;border-radius:8px;padding:10px;overflow:auto;max-height:420px;white-space:pre-wrap;word-break:break-word}
.pre{white-space:pre-wrap}
.step{border:1px solid #e5e7eb;border-left:4px solid #6b7280;border-radius:10px;padding:14px 16px;margin:14px 0;break-inside:avoid-page}
.step.passed{border-left-color:#059669}.step.failed{border-left-color:#dc2626}.step.waiting{border-left-color:#d97706}
.num{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:999px;background:#eef2ff;color:#4338ca;font-size:12px}
.meta{color:#6b7280;font-size:12px;margin-bottom:6px}
.error{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:8px;padding:8px 10px;margin:8px 0;white-space:pre-wrap}
summary{cursor:pointer;font-weight:600;margin:8px 0 4px;color:#374151}
.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:12px;margin-top:10px}
figure{margin:0;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden}figure img{display:block;width:100%}figcaption{font-size:12px;color:#6b7280;padding:6px 8px}
footer{margin-top:40px;color:#9ca3af;font-size:12px}
@media print{body{padding:0}details{display:block}details>summary{list-style:none}pre{max-height:none}a{color:inherit}}
</style></head><body>
<div class="muted small">End-to-end test report</div>
<h1>${esc(run.testName)} ${pill(run.status)}</h1>
${run.test.description ? `<p class="pre">${esc(run.test.description)}</p>` : ''}
<div class="grid">
<div class="card"><span class="muted small">Environment</span><b>${esc(run.env.name)}</b></div>
<div class="card"><span class="muted small">Steps passed</span><b>${c.passed} / ${c.total}</b></div>
<div class="card"><span class="muted small">Failed</span><b style="color:${c.failed ? '#dc2626' : 'inherit'}">${c.failed}</b></div>
<div class="card"><span class="muted small">Duration</span><b>${esc(duration(runDuration(run)) || 'running')}</b></div>
</div>
<table>
<tr><th>Started</th><td>${esc(new Date(run.startedAt).toLocaleString())}</td></tr>
${run.endedAt ? `<tr><th>Finished</th><td>${esc(new Date(run.endedAt).toLocaleString())}</td></tr>` : ''}
<tr><th>Work item</th><td>${wi}</td></tr>
<tr><th>Scope</th><td>${run.trigger === 'partial' ? 'Part of the test (selected steps)' : 'Full test'}</td></tr>
${run.test.tags.length ? `<tr><th>Tags</th><td>${run.test.tags.map(esc).join(', ')}</td></tr>` : ''}
<tr><th>Run id</th><td><code>${esc(run.id)}</code></td></tr>
</table>
${run.error ? `<div class="error">${esc(run.error)}</div>` : ''}
<h2>Overview</h2>
<table><tr><th>#</th><th>Step</th><th>Type</th><th>Status</th><th>Duration</th><th>Assertions</th></tr>${overview}</table>
${vars ? `<h2>Variables</h2><table><tr><th>Name</th><th>Value</th><th>Source</th></tr>${vars}</table>` : ''}
<h2>Steps</h2>
${steps}
<footer>Generated by Orrery ${esc(config.version)} on ${esc(new Date().toLocaleString())}. Secret values are masked.</footer>
</body></html>`;
}

export function toMarkdown(run: E2eRun, imagePath: (a: Artifact) => string | undefined = () => undefined): string {
  const c = runCounts(run);
  const icon = (s: string): string => ({ passed: '✅', failed: '❌', skipped: '⏭️', waiting: '⏸️', running: '▶️' })[s] ?? '•';
  const lines = [
    `# ${run.testName} — ${run.status.toUpperCase()}`,
    '',
    run.test.description,
    '',
    `| | |`,
    `|---|---|`,
    `| Environment | ${run.env.name} |`,
    `| Result | ${c.passed}/${c.total} steps passed, ${c.failed} failed, ${c.skipped} skipped |`,
    `| Started | ${new Date(run.startedAt).toISOString()} |`,
    `| Duration | ${duration(runDuration(run))} |`,
    run.workItem ? `| Work item | [${refOf(run.workItem)}](${run.workItem.url ?? ''}) ${run.workItem.title ?? ''} |` : '',
    `| Run id | \`${run.id}\` |`,
    '',
    run.error ? `> **Error:** ${run.error}\n` : '',
    '## Steps',
    '',
    '| # | Step | Type | Status | Duration |',
    '|---|---|---|---|---|',
    ...run.steps.map(
      (s, i) => `| ${i + 1} | ${s.title.replace(/\|/g, '\\|')} | ${stepLabel(s.type)} | ${icon(s.status)} ${s.status} | ${duration(s.durationMs)} |`,
    ),
    '',
  ];
  run.steps.forEach((s, i) => {
    lines.push(`### ${i + 1}. ${s.title} ${icon(s.status)}`, '');
    if (s.error) {
      lines.push(`> ${s.error.replace(/\n/g, '\n> ')}`, '');
    }
    if (s.manual) {
      lines.push(
        `**Manual check:** ${s.manual.instructions}`,
        s.manual.passed !== undefined ? `\n**Decision:** ${s.manual.passed ? 'passed' : 'failed'} ${s.manual.note ?? ''}` : '',
        '',
      );
    }
    if (s.assertions.length) {
      lines.push(
        '| | Check | Actual |',
        '|---|---|---|',
        ...s.assertions.map(
          (a) =>
            `| ${a.passed ? '✔' : '✘'} | ${a.label.replace(/\|/g, '\\|')} | \`${(JSON.stringify(a.actual) ?? 'undefined').slice(0, 200).replace(/\|/g, '\\|')}\` |`,
        ),
        '',
      );
    }
    if (s.input !== undefined) {
      lines.push('<details><summary>Input</summary>', '', '```json', json(s.input), '```', '</details>', '');
    }
    if (s.output !== undefined) {
      lines.push('<details><summary>Output</summary>', '', '```json', json(s.output).slice(0, 20_000), '```', '</details>', '');
    }
    for (const a of s.artifacts.filter((x) => x.kind === 'screenshot')) {
      const p = imagePath(a);
      if (p) {
        lines.push(`![${a.caption ?? a.file}](${p})`, '');
      }
    }
  });
  lines.push(`_Generated by Orrery ${config.version} on ${new Date().toISOString()}. Secret values are masked._`);

  return lines.filter((l, i, arr) => !(l === '' && arr[i - 1] === '')).join('\n');
}

const xml = (s: unknown): string =>
  String(s ?? '').replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[ch]!);

/** JUnit XML, so a CI pipeline or a test management tool can import the result. */
export function toJunit(run: E2eRun): string {
  const c = runCounts(run);
  const cases = run.steps
    .map((s, i) => {
      const name = `${String(i + 1).padStart(2, '0')} ${s.title}`;
      const time = ((s.durationMs ?? 0) / 1000).toFixed(3);
      const body =
        s.status === 'failed'
          ? `<failure message="${xml(s.error ?? 'failed')}">${xml(
              s.assertions
                .filter((a) => !a.passed)
                .map((a) => a.message ?? a.label)
                .join('\n') || s.error,
            )}</failure>`
          : s.status === 'skipped'
            ? `<skipped message="${xml(s.logs.at(-1) ?? 'skipped')}"/>`
            : '';
      const out = s.logs.length ? `<system-out>${xml(s.logs.join('\n'))}</system-out>` : '';

      return `    <testcase classname="${xml(run.testName)}" name="${xml(name)}" time="${time}">${body}${out}</testcase>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="Orrery E2E" tests="${c.total}" failures="${c.failed}" skipped="${c.skipped}" time="${((runDuration(run) ?? 0) / 1000).toFixed(3)}">
  <testsuite name="${xml(run.testName)} (${xml(run.env.name)})" tests="${c.total}" failures="${c.failed}" skipped="${c.skipped}" timestamp="${new Date(run.startedAt).toISOString()}" time="${((runDuration(run) ?? 0) / 1000).toFixed(3)}">
    <properties><property name="environment" value="${xml(run.env.name)}"/><property name="runId" value="${xml(run.id)}"/>${run.workItem ? `<property name="workItem" value="${run.workItem.id}"/>` : ''}</properties>
${cases}
  </testsuite>
</testsuites>
`;
}

/** Everything in one archive: HTML and Markdown reports, JSON evidence, JUnit and the screenshots. */
export function toZip(run: E2eRun): Buffer {
  const shots = run.steps.flatMap((s) => s.artifacts).filter((a) => artifactFile(run.id, a));
  const rel = (a: Artifact): string => `screenshots/${a.file}`;

  return zip([
    { name: 'report.html', data: Buffer.from(toHtml(run, rel)) },
    { name: 'report.md', data: Buffer.from(toMarkdown(run, rel)) },
    { name: 'results.json', data: Buffer.from(JSON.stringify(run, null, 2)) },
    { name: 'junit.xml', data: Buffer.from(toJunit(run)) },
    ...shots.map((a) => ({ name: rel(a), data: readFileSync(artifactFile(run.id, a)!) })),
  ]);
}

/** Short HTML summary for an Azure DevOps comment. */
export function toWorkItemComment(run: E2eRun, link: string): string {
  const c = runCounts(run);
  const color = run.status === 'passed' ? '#107c10' : run.status === 'failed' || run.status === 'error' ? '#d13438' : '#605e5c';
  const rows = run.steps
    .map(
      (s, i) =>
        `<tr><td>${i + 1}</td><td>${esc(s.title)}</td><td style="color:${COLORS[s.status] ?? '#605e5c'}"><b>${esc(s.status)}</b></td><td>${esc(duration(s.durationMs))}</td><td>${esc((s.error ?? '').slice(0, 300))}</td></tr>`,
    )
    .join('');

  return `<div><b>End-to-end test <i>${esc(run.testName)}</i> on ${esc(run.env.name)}: <span style="color:${color}">${esc(run.status.toUpperCase())}</span></b> (${c.passed}/${c.total} steps passed, ${esc(duration(runDuration(run)))})</div>
<table><tr><th>#</th><th>Step</th><th>Status</th><th>Duration</th><th>Details</th></tr>${rows}</table>
<div>Evidence (screenshots, inputs and outputs): <a href="${esc(link)}">${esc(link)}</a></div>
<div><i>Posted by Orrery</i></div>`;
}
