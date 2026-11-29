import path from 'node:path';
import { paths } from '../../config.js';
import { codingAgent, defaultEngineId } from '../../engine/registry.js';
import type { ReviewResult } from '../../engine/types.js';
import { ensureBranchCheckout, toHostPath, vscodeUrlFor } from '../../git.js';
import { fixCoderPrompt, fixPublisherPrompt, fixReviewerPrompt } from '../../monitoring/prompt.js';
import type { Finding } from '../../monitoring/types.js';
import { type RepoConfig, settings } from '../../settings.js';
import { newId } from '../../util.js';
import { automationInstructions } from '../prompts.js';
import { ACTIVE, Run } from '../run.js';
import { RunManager } from "../manager.js";
import { AutomationSpec, fillTemplate } from "../manager.js";

// ---------- Automations ----------
export function startAutomation(self: RunManager, spec: AutomationSpec, lastRunAt?: number, onEnd?: (run: Run) => Promise<void>): Run {
    const engine = defaultEngineId();
    const servers = spec.servers.length ? spec.servers : self.defaultServers();
    const run = self.create('automation', `${spec.name} - ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`, {
      engine,
      servers,
      aliases: self.aliases(),
      agent: spec.agent || undefined,
      automationId: spec.id,
      writePolicy: spec.writePolicy,
    });
    const timer = setTimeout(
      () => {
        if (ACTIVE.includes(run.status)) {
          run.push('system', `Timed out after ${spec.timeoutMinutes} minutes.`);
          void run.stop();
        }
      },
      Math.max(1, spec.timeoutMinutes) * 60_000,
    );
    void self.execute(
      run,
      async () => {
        run.setStatus('running');
        const instructions = automationInstructions(spec.name, spec.writePolicy);
        const session = await self.openSession(run, { agent: spec.agent || undefined, instructions });
        await run.turn(session, self.withPreamble(run, instructions, fillTemplate(spec.prompt, lastRunAt)));
      },
      async () => {
        clearTimeout(timer);
        await onEnd?.(run);
      },
    );
    return run;
  }

// ---------- Monitoring ----------
export function startMonitoring(self: RunManager, input: { reportId: string; title: string; prompt: string; servers: string[]; timeoutMinutes: number }, onEnd: (run: Run) => Promise<void>): Run {
    const run = self.create('monitoring', input.title, {
      engine: codingAgent(),
      servers: input.servers,
      aliases: self.aliases(),
      writePolicy: 'deny',
      monitoringReportId: input.reportId,
    });
    const timer = setTimeout(
      () => {
        if (ACTIVE.includes(run.status)) {
          run.push('system', `Timed out after ${input.timeoutMinutes} minutes.`);
          void run.stop();
        }
      },
      input.timeoutMinutes * 60_000,
    );
    void self.execute(
      run,
      async () => {
        run.setStatus('running');
        const session = await self.openSession(run, { readOnly: true });
        await run.turn(session, input.prompt);
        if (!run.report && !run.stopped) {
          // One reminder: agents sometimes answer in text instead of calling the tool.
          await run.turn(session, 'You have not called `submit_report` yet. Call it now with the structured report of everything you found.');
        }
      },
      async () => {
        clearTimeout(timer);
        await onEnd(run);
      },
    );
    return run;
  }

/** Delegates a monitoring finding to Copilot: worktree, fix with tests, review, pull request. */
export async function startFix(self: RunManager, input: { reportId: string; finding: Finding; repo: RepoConfig }, onEnd: (run: Run) => Promise<void>): Promise<Run> {
    const { finding, repo } = input;
    const existing = [...self.runs.values()].find((r) => r.kind === 'fix' && r.meta.monitoringReportId === input.reportId && r.meta.findingId === finding.id && ACTIVE.includes(r.status));
    if (existing) {
      return existing;
    }
    const branch = `${settings.get<string>('git.branchPrefix', '')}monitoring-fix/${finding.service.replace(/[^\w.-]+/g, '-').slice(0, 40)}-${newId().slice(-6)}`;
    const run = self.create('fix', `Fix: ${finding.title}`, {
      engine: codingAgent(),
      servers: self.defaultServers(),
      aliases: self.aliases(),
      repo: repo.name,
      branch,
      monitoringReportId: input.reportId,
      findingId: finding.id,
      cwd: path.join(paths.workspace, 'pending'),
    });
    void self.execute(
      run,
      async () => {
        run.setStatus('coding');
        run.push('system', `Preparing ${repo.name} and worktree for branch ${branch}...`);
        const checkout = await ensureBranchCheckout(repo, branch);
        const base = checkout.base;
        run.meta.baseBranch = base;
        run.meta.cwd = checkout.dir;
        run.meta.hostPath = toHostPath(checkout.dir);
        run.meta.vscodeUrl = vscodeUrlFor(checkout.dir);
        const coder = await self.openSession(run);
        await run.turn(coder, fixCoderPrompt(finding, branch, base));
        for (let cycle = 1; cycle <= settings.get<number>('agents.maxReviewCycles', 1); cycle++) {
          run.setStatus('reviewing');
          run.review = undefined;
          const reviewer = await self.openSession(run, { agent: 'code-reviewer', readOnly: true });
          try {
            await run.turn(reviewer, fixReviewerPrompt(finding, branch, base));
          } finally {
            reviewer.dispose();
            run.sessions.delete(reviewer);
          }
          const review = run.review as ReviewResult | undefined;
          if (!review || (review.verdict === 'approve' && !review.findings.some((f) => f.severity === 'blocker' || f.severity === 'major'))) {
            break;
          }
          run.push('system', `Review ${review.verdict}: ${review.summary}`);
          run.setStatus('fixing');
          await run.turn(
            coder,
            ['A reviewer requested changes. Fix every blocker and major finding, update the tests, run them and commit locally. Do not push yet.', `Review summary: ${review.summary}`, JSON.stringify(review.findings, null, 2)].join('\n'),
          );
        }
        run.setStatus('publishing');
        await run.turn(coder, fixPublisherPrompt(finding, branch, base));
      },
      () => onEnd(run),
    );
    return run;
  }

/** Auto-pilot: brings a pull request branch up to date with its base, fixes conflicts, failing checks and review comments, pushes, and replies to each comment. */
export async function startAutopilot(self: RunManager, input: { workItemId?: number; areaName?: string; repo: RepoConfig; branch: string; prUrl: string; prompt: string; model?: string }, onEnd: (run: Run) => Promise<void>): Promise<Run> {
    const { repo, branch } = input;
    const run = self.create('autopilot', `Auto-pilot: ${input.prUrl.replace('https://github.com/', '')}`, {
      engine: codingAgent(),
      model: input.model,
      servers: self.defaultServers(),
      aliases: self.aliases(),
      workItemId: input.workItemId,
      areaName: input.areaName,
      repo: repo.name,
      branch,
      prUrl: input.prUrl,
      cwd: path.join(paths.workspace, 'pending'),
    });
    void self.execute(
      run,
      async () => {
        run.setStatus('fixing');
        run.push('system', `Preparing ${repo.name} on the pull request branch ${branch}...`);
        const checkout = await ensureBranchCheckout(repo, branch);
        run.meta.baseBranch = checkout.base;
        run.meta.cwd = checkout.dir;
        run.meta.hostPath = toHostPath(checkout.dir);
        run.meta.vscodeUrl = vscodeUrlFor(checkout.dir);
        const coder = await self.openSession(run);
        await run.turn(coder, input.prompt);
      },
      () => onEnd(run),
    );
    return run;
  }
