import path from 'node:path';
import { pickUpFields } from '../../trackers/assignment.js';
import { branchRef } from '../../trackers/common.js';
import type { WorkItem } from '../../trackers/types.js';
import { config, paths } from '../../config.js';
import { codingAgent } from '../../engine/registry.js';
import type { ReviewResult } from '../../engine/types.js';
import { ensureBranchCheckout, ensureHostCheckout, toHostPath, vscodeUrlFor } from '../../git.js';
import { type TrackerArea, type RepoConfig, settings } from '../../settings.js';
import { errorMessage } from '../../util.js';
import {
  coderPrompt,
  fixerPrompt,
  handoffPrompt,
  publisherPrompt,
  pushPrompt,
  storyPublisherPrompt,
  reviewerPrompt,
  writeHandoffPrompt,
} from '../prompts.js';
import { type ImplementMode, Run } from '../run.js';
import { workItemMeta } from '../tree.js';
import { RunManager } from "../manager.js";

/**
 * `shared`: the task is coded on the branch of that story (one pull request for the story later);
 * its commits are pushed without opening a pull request.
 */
export async function startImplement(self: RunManager, area: TrackerArea, workItemId: number, repo: RepoConfig, mode: ImplementMode = 'container', model?: string, shared?: { storyId: number }): Promise<Run> {
    const existing = self.activeFor(workItemId, 'implement');
    if (existing) {
      return existing;
    }
    if (mode !== 'container' && !config.hostWorkspace) {
      throw new Error('Local implement modes need your local folder mounted into the container (HOST_WORKSPACE_PATH, see the README).');
    }
    const wi = await self.tracker(area).item(workItemId);
    if (!wi) {
      throw new Error(`Work item ${workItemId} not found`);
    }
    const parent = wi.parentId ? await self.tracker(area).item(wi.parentId) : undefined;
    const branch = `${settings.get<string>('git.branchPrefix', '')}${branchRef(shared ? ((await self.workItem(area, shared.storyId)) ?? { id: shared.storyId }) : wi)}`;
    const run = self.create('implement', `${mode === 'vscode' ? 'VS Code hand-off: ' : ''}#${wi.id} ${wi.title}`, {
      engine: codingAgent(),
      model,
      servers: self.defaultServers(),
      aliases: self.aliases(),
      ...workItemMeta(wi, parent),
      areaName: area.name,
      repo: repo.name,
      branch,
      implementMode: mode,
      cwd: path.join(paths.workspace, 'pending'),
    });
    void self.execute(run, async () => {
      run.setStatus('coding');
      await self.pickUpWorkItem(run, area, wi);
      run.push('system', `Preparing ${repo.name} for branch ${branch}...`);
      const checkout = await (mode === 'container' ? ensureBranchCheckout : ensureHostCheckout)(repo, branch);
      const base = checkout.base;
      run.meta.cwd = checkout.dir;
      run.meta.hostPath = toHostPath(checkout.dir);
      run.meta.vscodeUrl = vscodeUrlFor(checkout.dir);
      run.push('system', `Checkout ready: ${run.meta.hostPath ?? checkout.dir} (base ${base}). ${checkout.note}`);
      run.meta.baseBranch = base;
      const ctx = { ...self.promptContext(area, wi, branch, base), parent, sharedBranch: !!shared };
      if (mode === 'vscode') {
        const name = `wi-${wi.id}`;
        writeHandoffPrompt(run.meta.cwd, name, handoffPrompt(ctx));
        run.meta.promptFile = `.github/prompts/${name}.prompt.md`;
        run.meta.summary = `Open the folder in VS Code, then in Copilot Chat (Agent mode) run /${name}.`;
        run.push(
          'system',
          [
            `Ready for VS Code: ${run.meta.hostPath}`,
            `1. Click "Open in VS Code" above.`,
            `2. In Copilot Chat, Agent mode, type /${name} (prompt file ${run.meta.promptFile}, ignored by git).`,
            '3. Review, test, then push and open the pull request yourself (or ask Copilot to).',
          ].join('\n'),
        );
        return;
      }
      const coder = await self.openSession(run);
      await run.turn(coder, coderPrompt(ctx));
      const cycles = settings.get<number>('agents.maxReviewCycles', 1);
      for (let cycle = 1; cycle <= cycles; cycle++) {
        run.setStatus('reviewing');
        run.review = undefined;
        const reviewer = await self.openSession(run, { agent: 'code-reviewer', readOnly: true });
        try {
          await run.turn(reviewer, reviewerPrompt(ctx, cycle));
        } finally {
          reviewer.dispose();
          run.sessions.delete(reviewer);
        }
        // Set by the reviewer through the bridge while the turn runs.
        const review = run.review as ReviewResult | undefined;
        if (!review) {
          run.push('system', 'The reviewer did not submit a structured review; continuing.');
          break;
        }
        run.push('system', `Review ${review.verdict}: ${review.summary} (${review.findings.length} finding(s))`);
        if (review.verdict === 'approve' && !review.findings.some((f) => f.severity === 'blocker' || f.severity === 'major')) {
          break;
        }
        run.setStatus('fixing');
        await run.turn(coder, fixerPrompt(ctx, review));
      }
      run.setStatus('publishing');
      await run.turn(coder, shared ? pushPrompt(ctx) : publisherPrompt(ctx));
      if (!shared) {
        await self.onPullRequestOpened(run);
      }
    });
    return run;
  }

/** Sets the work item to Active and assigns it to you in Azure DevOps; never blocks the run. */
export async function pickUpWorkItem(self: RunManager, run: Run, area: TrackerArea, wi: WorkItem): Promise<void> {
    try {
      const [team, states] = await Promise.all([self.teamMembers(area), self.workItemStates(area, wi.type)]);
      const fields = pickUpFields(wi, states, team.me);
      if (Object.keys(fields).length) {
        await self.updateWorkItem(area, wi.id, fields);
      }
      run.push('system', `#${wi.id} set to ${fields.state ?? wi.state}, ${team.me ? `assigned to ${team.me.name}` : 'assignee unchanged (could not tell who you are)'}.`);
    } catch (e) {
      run.push('system', `Could not set #${wi.id} to Active and assign it to you: ${errorMessage(e)}`);
    }
  }

/** Opens the single pull request of a story whose tasks were coded on its shared branch. */
export async function startPublish(self: RunManager, area: TrackerArea, storyId: number, taskIds: number[], repo: RepoConfig, model?: string): Promise<Run> {
    const existing = self.activeFor(storyId, 'publish');
    if (existing) {
      return existing;
    }
    const [story, ...tasks] = await Promise.all([storyId, ...taskIds].map((id) => self.tracker(area).item(id)));
    if (!story) {
      throw new Error(`Work item ${storyId} not found`);
    }
    const branch = `${settings.get<string>('git.branchPrefix', '')}${branchRef(story)}`;
    const run = self.create('publish', `Pull request: #${story.id} ${story.title}`, {
      engine: codingAgent(),
      model,
      servers: self.defaultServers(),
      aliases: self.aliases(),
      ...workItemMeta(story),
      areaName: area.name,
      repo: repo.name,
      branch,
      cwd: path.join(paths.workspace, 'pending'),
    });
    void self.execute(run, async () => {
      run.setStatus('publishing');
      run.push('system', `Preparing ${repo.name} on branch ${branch}...`);
      const checkout = await ensureBranchCheckout(repo, branch);
      run.meta.baseBranch = checkout.base;
      run.meta.cwd = checkout.dir;
      run.meta.hostPath = toHostPath(checkout.dir);
      run.meta.vscodeUrl = vscodeUrlFor(checkout.dir);
      run.push('system', `Checkout ready: ${run.meta.hostPath ?? checkout.dir} (base ${checkout.base}). ${checkout.note}`);
      const ctx = self.promptContext(area, story, branch, checkout.base);
      const coder = await self.openSession(run);
      await run.turn(coder, storyPublisherPrompt(ctx, tasks.filter((t): t is WorkItem => !!t)));
      await self.onPullRequestOpened(run);
    });
    return run;
  }
