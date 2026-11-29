import { progressFields } from '../../trackers/assignment.js';
import { all } from '../../db.js';
import { prLabels } from '../../flows/github.js';
import { errorMessage } from '../../util.js';
import { Run } from '../run.js';
import { RunManager } from "../manager.js";
import { PR_WATCH_DAYS } from "../manager.js";

/** Moves the run's work item in step with its pull request; returns the new state, or '' when it stays. */
export async function movePrWorkItem(self: RunManager, run: Run, target: 'review' | 'closed'): Promise<string> {
    const id = run.meta.workItemId!;
    const area = self.areaNamed(run.meta.areaName);
    const wi = await self.workItem(area, id);
    if (!wi) {
      throw new Error(`work item ${id} not found`);
    }
    const fields = progressFields(wi, await self.workItemStates(area, wi.type), target, area.stateAfterPullRequest);
    if (!fields.state) {
      return '';
    }
    await self.updateWorkItem(area, id, fields);
    return fields.state;
  }

export async function onPullRequestOpened(self: RunManager, run: Run): Promise<void> {
    if (!run.meta.prUrl || !run.meta.workItemId) {
      return;
    }
    try {
      const state = await self.movePrWorkItem(run, 'review');
      run.push('system', state ? `#${run.meta.workItemId} moved to ${state}.` : `#${run.meta.workItemId} state unchanged.`);
    } catch (e) {
      run.push('system', `Could not move #${run.meta.workItemId} to review: ${errorMessage(e)}`);
    }
  }

/** Closes the work item of finished implement runs once their GitHub pull request is merged; publish runs leave the story open. */
export async function watchPullRequests(self: RunManager): Promise<void> {
    const rows = all<{ id: string; url: string }>(
      `SELECT id, json_extract(meta, '$.prUrl') AS url FROM runs
       WHERE kind = 'implement' AND status = 'done' AND json_extract(meta, '$.prUrl') IS NOT NULL
         AND json_extract(meta, '$.workItemId') IS NOT NULL AND json_extract(meta, '$.prFinal') IS NULL AND updated_at > ?`,
      Date.now() - PR_WATCH_DAYS * 86_400_000,
    );
    if (!rows.length) {
      return;
    }
    let labels: Awaited<ReturnType<typeof prLabels>>;
    try {
      labels = await prLabels(rows.map((r) => r.url));
    } catch (e) {
      console.warn(`Pull request watch: ${errorMessage(e)}`);
      return;
    }
    for (const row of rows) {
      const label = labels[row.url];
      const run = label === 'merged' || label === 'closed' ? self.get(row.id) : undefined;
      if (!run || run.status !== 'done') {
        continue;
      }
      if (label === 'closed') {
        run.meta.prFinal = 'closed';
        run.push('system', `Pull request closed without merging; #${run.meta.workItemId} state unchanged.`);
        continue;
      }
      try {
        const state = await self.movePrWorkItem(run, 'closed');
        run.meta.prFinal = 'merged';
        run.push('system', `Pull request merged${state ? `: #${run.meta.workItemId} moved to ${state}` : ''}.`);
      } catch (e) {
        console.warn(`[run ${run.id}] Could not close #${run.meta.workItemId}: ${errorMessage(e)}`);
      }
    }
  }
