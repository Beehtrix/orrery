import { bestOf, metricRows } from './MetricsTable';
import { AWARD_LABELS, type Award, DIMENSIONS, type Scoreboard, type Weights } from './score';
import { type CandidateRecord, type ComparisonRecord, costText, duration } from './shared';

const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** The comparison as a Markdown document: task, ranking, every metric, and what the judge and you said. */
export function reportMarkdown(
  comparison: ComparisonRecord,
  candidates: CandidateRecord[],
  board: Scoreboard,
  weights: Weights,
  criteria: { id: string; label: string }[],
): string {
  const lines: string[] = [];
  const t = comparison.task;
  lines.push(`# Model comparison: ${comparison.title}`, '');
  lines.push(`- Task: ${t.kind}${t.repo ? ` in ${t.repo}` : ''}${t.workItem ? ` (work item ${t.workItem.id})` : ''}`);
  lines.push(`- Run: ${new Date(comparison.createdAt).toLocaleString()}, ${comparison.concurrency} at a time (${comparison.strategy})`);
  if (t.verifyCommand) {
    lines.push(`- Check command: \`${t.verifyCommand}\``);
  }
  if (comparison.confidence) {
    lines.push('', `**Confidence: ${comparison.confidence.level}**`, ...comparison.confidence.reasons.map((r) => `- ${r}`));
  }
  lines.push('', '## Task', '', t.prompt.slice(0, 4000), '');

  const ranked = [...board.rows].sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99));
  lines.push('## Ranking', '', `Weights: ${DIMENSIONS.map((d) => `${d.label} ${weights[d.id]}`).join(', ')}`, '');
  lines.push('| # | Candidate | Score | Awards | Cost | Time |', '|---|---|---|---|---|---|');
  for (const r of ranked) {
    const awards = (Object.entries(board.awards) as [Award, string][])
      .filter(([, id]) => id === r.candidate.id)
      .map(([a]) => AWARD_LABELS[a])
      .join(', ');
    lines.push(
      `| ${r.rank ?? '-'} | ${cell(r.candidate.label)} | ${r.overall?.toFixed(0) ?? '-'} | ${awards || ''} | ${costText(r.candidate.metrics.cost)} | ${duration(r.candidate.metrics.durationMs)} |`,
    );
  }
  const winner = candidates.find((c) => c.id === comparison.winnerId);
  if (winner) {
    lines.push('', `**Your pick: ${winner.label}**`);
  }

  lines.push('', '## Metrics', '', `| Metric | ${candidates.map((c) => cell(c.label)).join(' | ')} |`, `|---|${candidates.map(() => '---').join('|')}|`);
  for (const row of metricRows(criteria).filter((r) => (!r.kinds || r.kinds.includes(t.kind)) && candidates.some((c) => r.value(c) !== undefined))) {
    const best = bestOf(row, candidates);
    lines.push(
      `| ${cell(row.label.trim())} | ${candidates
        .map((c) => {
          const v = row.value(c);
          const text = v === undefined ? '-' : row.format(v, c);
          return best.has(c.id) ? `**${cell(text)}**` : cell(text);
        })
        .join(' | ')} |`,
    );
  }

  lines.push('', '## Results');
  for (const c of candidates) {
    lines.push('', `### ${c.label}`, '', `Status: ${c.status}${c.error ? ` (${c.error})` : ''}`);
    if (c.summary) {
      lines.push('', c.summary);
    }
    if (c.judgement) {
      lines.push('', `Judge ${c.judgement.overall.toFixed(1)}/10: ${c.judgement.summary}`);
      c.judgement.strengths.forEach((s) => lines.push(`- + ${s}`));
      c.judgement.weaknesses.forEach((s) => lines.push(`- - ${s}`));
    }
    if (c.rating) {
      lines.push('', `Your rating: ${'★'.repeat(c.rating.stars)}${c.rating.note ? ` - ${c.rating.note}` : ''}`);
    }
  }
  lines.push('', '---', 'Cost is as reported by each engine where it reports one; estimates are marked. Complexity is a heuristic over the added code.');
  return lines.join('\n');
}

/** Saves text as a file in the browser. */
export function downloadText(name: string, text: string, type = 'text/markdown'): void {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
