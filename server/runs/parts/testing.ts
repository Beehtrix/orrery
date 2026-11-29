import { branchRef } from '../../trackers/common.js';
import { config } from '../../config.js';
import { codingAgent } from '../../engine/registry.js';
import { ensureHostTestCheckout, ensureRepo, ensureTestCheckout, firstRemoteBranch, repoPath, toHostPath, vscodeContainerUrl, vscodeUrlFor } from '../../git.js';
import { testPortalsFor } from '../../portals.js';
import { type TrackerArea, type RepoConfig, defaults, settings } from '../../settings.js';
import { errorMessage, escapeHtml } from '../../util.js';
import {
  type TestEnvironment,
  type TestRequest,
  TEST_ENVIRONMENTS,
  testerPrompt,
} from '../prompts.js';
import { testPageComment } from '../testPage.js';
import { Run } from '../run.js';
import { workItemMeta } from '../tree.js';
import { RunManager } from "../manager.js";

export async function startTest(self: RunManager, area: TrackerArea, workItemId: number, environment: TestEnvironment, repo?: RepoConfig, retest?: TestRequest['retest']): Promise<Run> {
    const existing = self.activeFor(workItemId, 'test');
    if (existing) {
      return existing;
    }
    const service = self.tracker(area);
    const wi = await service.item(workItemId);
    if (!wi) {
      throw new Error(`Work item ${workItemId} not found`);
    }
    const story = wi.parentId ? await service.item(wi.parentId) : undefined;
    const siblings = story ? (await service.children(story.id)).filter((s) => s.id !== wi.id) : [];
    const linkTargets = [wi, ...(story ? [story] : []), ...siblings];
    const artifactLinks = (await Promise.all(linkTargets.map(async (t) => (await service.links(t.id)).map((l) => ({ workItemId: t.id, ...l }))))).flat();
    const repos = settings.get<RepoConfig[]>('repos', defaults.repos).map((r) => ({ name: r.name, path: repoPath(r), remote: r.url }));
    const label = environment === 'dev' ? 'Technical test' : environment === 'local' ? 'Local test' : 'FA test';
    const run = self.create('test', `${retest ? `Re-test ${retest.cycle}: ` : ''}${label} #${wi.id} ${wi.title}`, {
      engine: codingAgent(),
      servers: self.defaultServers(),
      aliases: self.aliases(),
      ...workItemMeta(wi, story),
      areaName: area.name,
      environment,
      repo: repo?.name,
    });
    const environments = { ...TEST_ENVIRONMENTS, ...settings.get('tests.environments', TEST_ENVIRONMENTS) };
    // The agent's own folder (scripts, results, patched copies); local tests also open the feature checkout.
    run.meta.workFolderUrl = vscodeContainerUrl(run.meta.cwd);
    run.meta.vscodeUrl = run.meta.workFolderUrl;
    void self.execute(run, async () => {
      run.setStatus('testing');
      await self.pickUpWorkItem(run, area, wi);
      let local;
      if (environment === 'local' && repo) {
        run.push('system', `Fetching ${repo.name} to test the latest feature branch...`);
        const repoDir = await ensureRepo(repo);
        const prefix = settings.get<string>('git.branchPrefix', '');
        const searched = [wi, ...(story ? [story] : []), ...siblings].map((t) => `${prefix}${branchRef(t)}`);
        const branch = await firstRemoteBranch(repoDir, searched);
        const checkout = branch ? await (config.hostWorkspace ? ensureHostTestCheckout(repo, branch) : ensureTestCheckout(repoDir, repo.name, branch)) : undefined;
        local = { repo: repo.name, repoDir, branch, checkoutDir: checkout?.dir, commit: checkout?.commit, searched };
        run.push('system', checkout ? `Testing origin/${branch} at ${checkout.commit} in ${checkout.dir}` : `No branch named ${searched.join(' / ')} on origin; the agent will look for it from the pull requests.`);
        if (checkout) {
          run.meta.hostPath = toHostPath(checkout.dir);
          run.meta.vscodeUrl = vscodeUrlFor(checkout.dir);
        }
      }
      const portals = testPortalsFor(environment);
      const ctx = { ...self.promptContext(area, wi), test: { environment, story, siblings, artifactLinks, repos, local, portals, retest, date: new Date().toISOString().slice(0, 10) } };
      const session = await self.openSession(run, { agent: 'technical-tester' });
      await run.turn(session, testerPrompt(ctx, environments));
      if (!run.reported) {
        run.push('system', 'The agent ended without reporting a result. Check this transcript and the Confluence page.');
      }
      await self.linkTestPage(run);
    });
    return run;
  }

/**
 * Adds the reported Confluence page as a Hyperlink on the Technical test (or FA test) task, else on the tested task,
 * and a comment with the link, since Hyperlinks only show in the Links tab.
 */
export async function linkTestPage(self: RunManager, run: Run): Promise<void> {
    const { pageUrl, workItemId, environment, outcome } = run.meta;
    if (!pageUrl || !workItemId || environment === 'local') {
      return;
    }
    if (!/^https:\/\//i.test(pageUrl)) {
      run.push('system', `Not linking the test page: "${pageUrl}" is not an https URL.`);
      return;
    }
    const staging = environment === 'staging';
    const pattern = staging ? /\bfa\s*test/i : /technical\s*test/i;
    try {
      const area = self.areaNamed(run.meta.areaName);
      const wi = await self.workItem(area, workItemId);
      if (!wi) {
        throw new Error(`work item ${workItemId} not found`);
      }
      const siblings = !pattern.test(wi.title) && wi.parentId ? await self.storyChildren(area, wi.parentId) : [];
      const target = pattern.test(wi.title) ? wi : (siblings.find((s) => s.id !== wi.id && pattern.test(s.title)) ?? wi);
      const comment = staging ? 'FA test page' : 'Technical test page';
      const added = await self.tracker(area).addLink(target.id, pageUrl, comment);
      run.push('system', added ? `Linked the test page to #${target.id}.` : `#${target.id} already links the test page.`);
      const label = `${run.title.startsWith('Re-test') ? run.title.split(':')[0] : comment}${outcome ? ` (${outcome})` : ''}`;
      const html = testPageComment(label, pageUrl, run.meta.summary);
      const existing = await self.tracker(area).comments(target.id);
      if (existing.some((c) => c.includes(escapeHtml(pageUrl)) && c.includes(escapeHtml(label)))) {
        return;
      }
      await self.addWorkItemComment(area, target.id, html);
      run.push('system', `Commented the test page link on #${target.id}.`);
    } catch (e) {
      run.push('system', `Could not link the test page to the work item: ${errorMessage(e)}`);
    }
  }
