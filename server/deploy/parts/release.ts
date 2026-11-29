import { settings } from '../../settings.js';
import { newId } from '../../util.js';
import {
  BRANCHES,
  type DeployEnv,
  type PrInfo,
  compareVersions,
  githubChangedFiles,
  githubComponentBuild,
  guessComponents,
  isApproved,
  matchesTriggerPaths,
  parseReleaseLink,
  pipelinePositionOf,
  releaseBranch,
  releaseNumberInTitle,
  releaseTagOf,
  sameVersion,
} from '../ado.js';
import { DeployService } from "../service.js";
import { ACTIVE, Analysis, ComponentState, DeployStatus, Deployment, WatchPreview, approvalWarning, envName, prStep, signOffOf, sourceTag } from "../service.js";

export async function start(self: DeployService, input: {
    env: DeployEnv;
    component: string;
    workItemId?: number;
    workItemTitle?: string;
    taskTag?: string;
    repo?: string;
    remember?: boolean;
    area?: string;
  }): Promise<Deployment> {
    const { env, component } = input;
    const client = self.client();
    const components = await client.components(env);
    if (!components.includes(component)) {
      throw new Error(`"${component}" is not a component of the ${env} release pipeline.`);
    }
    if (self.list(200).some((d) => d.component === component && d.env === env && ACTIVE.includes(d.status))) {
      throw new Error(`A ${env} deployment of ${component} is already in progress.`);
    }
    const state = await self.componentState(component);
    const releaseTag = env === 'stg' ? state.dev : state.stg;
    if (!releaseTag) {
      throw new Error(`No image tag found for ${component} on the ${BRANCHES[env].source} branch.`);
    }
    if (input.remember && input.repo) {
      self.rememberComponent(input.repo, component);
    }
    const queued = await client.queueRelease(env, component, releaseTag.replace(/^v/i, ''));
    const d: Deployment = {
      id: newId(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'queued',
      env,
      component,
      services: state.services,
      workItemId: input.workItemId,
      workItemTitle: input.workItemTitle,
      taskTag: input.taskTag,
      releaseTag,
      previousTag: env === 'stg' ? state.stg : state.prd,
      runId: queued.id,
      runUrl: queued.url,
      approved: false,
      signOff: env === 'prd' ? signOffOf(input.area) : undefined,
      events: [],
    };
    self.log(d, `Queued the ${env === 'stg' ? 'dev-to-stg' : 'stg-to-prd'} release pipeline for ${component} ${releaseTag} (run ${queued.id}).`);
    self.save(d);
    self.schedulePoll(5000);
    return d;
  }

/** Reads the release behind a pipeline run or release pull request link, without tracking it yet. */
export async function inspect(self: DeployService, url: string): Promise<WatchPreview> {
    const cfg = self.config();
    const client = self.client();
    const link = parseReleaseLink(url, cfg);
    let preview: Omit<WatchPreview, 'services' | 'currentTag' | 'trackedBy'>;
    if (link.kind === 'run') {
      const run = await client.build(link.runId);
      const env: DeployEnv | undefined = run.pipelineId === cfg.stgPipelineId ? 'stg' : run.pipelineId === cfg.prdPipelineId ? 'prd' : undefined;
      if (!env) {
        throw new Error(`Run ${link.runId} is not a run of the release pipelines (${cfg.stgPipelineId} dev to stg, ${cfg.prdPipelineId} stg to prd).`);
      }
      const component = run.parameters.component;
      const releaseNumber = run.parameters.releaseNumber;
      if (!component || !releaseNumber) {
        throw new Error(`Run ${link.runId} has no component or release number parameter.`);
      }
      const state = await self.componentState(component);
      const startedAt = run.createdAt ? new Date(run.createdAt).getTime() : Date.now();
      const base = { source: 'run' as const, url: run.url, env, component, releaseTag: releaseTagOf(releaseNumber, sourceTag(state, env)), startedAt, runId: link.runId, runUrl: run.url };
      if (run.state !== 'completed') {
        preview = { ...base, step: 'pipeline-running', detail: await pipelinePositionOf(run.url).catch(() => undefined) };
      } else if (run.result !== 'succeeded') {
        preview = { ...base, step: 'pipeline-failed', detail: `The pipeline ${run.result ?? 'failed'}.` };
      } else {
        const pr = await client.findPr(env, component);
        // The pipeline reuses an active PR; a closed one older than the run belongs to an earlier release.
        const own = pr && (pr.status === 'active' || new Date(pr.createdAt ?? 0).getTime() >= startedAt) ? pr : undefined;
        preview = own ? { ...base, ...prStep(own), pr: own } : { ...base, step: 'pipeline-running', detail: 'Pipeline succeeded; waiting for its pull request' };
      }
    } else {
      const pr = await client.pr(link.prId);
      const branch = releaseBranch(pr.sourceBranch ?? '', pr.targetBranch ?? '');
      if (!branch) {
        throw new Error(`Pull request ${pr.id} (${pr.sourceBranch ?? '?'} into ${pr.targetBranch ?? '?'}) is not a release pull request.`);
      }
      const state = await self.componentState(branch.component);
      const releaseTag = await self.prReleaseTag(pr, branch.component, sourceTag(state, branch.env));
      if (!releaseTag) {
        throw new Error(`No image tag found for ${branch.component} in pull request ${pr.id}.`);
      }
      preview = { source: 'pr', url: pr.url, ...branch, releaseTag, startedAt: pr.createdAt ? new Date(pr.createdAt).getTime() : Date.now(), ...prStep(pr), pr };
    }
    const state = await self.componentState(preview.component);
    const current = state[preview.env];
    // A failed or stopped record does not block watching the release again.
    const trackedBy = self.list(200).find(
      (d) =>
        !['failed', 'cancelled'].includes(d.status) &&
        ((link.kind === 'run' && d.runId === link.runId) ||
          (link.kind === 'pr' && d.pr?.id === link.prId) ||
          (d.env === preview.env && d.component === preview.component && ACTIVE.includes(d.status) && sameVersion(d.releaseTag, preview.releaseTag))),
    )?.id;
    return { ...preview, services: state.services, currentTag: current && !sameVersion(current, preview.releaseTag) ? current : undefined, trackedBy };
  }

/**
 * The tag a release pull request ships. Release branches are reused by every release candidate, so for a merged PR the
 * branch now may hold a later tag: read it at the commit the PR merged, then from the release number in its title.
 */
export async function prReleaseTag(self: DeployService, pr: PrInfo, component: string, fallback?: string): Promise<string | undefined> {
    const client = self.client();
    const first = (list: { tag?: string }[]): string | undefined => list.find((s) => s.tag)?.tag;
    if (pr.mergeSourceCommit) {
      const atCommit = first(await client.serviceTags(component, { commit: pr.mergeSourceCommit }));
      if (atCommit) {
        return atCommit;
      }
    }
    const inTitle = releaseNumberInTitle(pr.title);
    if (inTitle) {
      return releaseTagOf(inTitle, fallback);
    }
    if (pr.status === 'active' && pr.sourceBranch) {
      return first(await client.serviceTags(component, pr.sourceBranch)) ?? fallback;
    }
    return fallback;
  }

/** Tracks a release someone else started, from the step it is at; the rest (approvals, merge, rollout) continues here. */
export async function watch(self: DeployService, input: { url: string; workItemId?: number; workItemTitle?: string; area?: string }): Promise<{ deployment: Deployment; existing: boolean }> {
    const p = await self.inspect(input.url);
    if (p.trackedBy) {
      return { deployment: self.getOrThrow(p.trackedBy), existing: true };
    }
    if (p.step === 'pipeline-failed') {
      throw new Error(`${p.detail} Nothing to watch: start a new release instead.`);
    }
    if (p.step === 'abandoned') {
      throw new Error(`Pull request ${p.pr?.id} was abandoned. Nothing to watch: start a new release instead.`);
    }
    const status: DeployStatus = p.step === 'pipeline-running' ? 'queued' : p.step === 'merged' ? 'merged' : 'awaiting-approval';
    const d: Deployment = {
      id: newId(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status,
      env: p.env,
      component: p.component,
      services: p.services,
      workItemId: input.workItemId,
      workItemTitle: input.workItemTitle,
      releaseTag: p.releaseTag,
      previousTag: p.currentTag,
      runId: p.runId,
      runUrl: p.runUrl,
      pr: p.pr,
      approved: !!p.pr && isApproved(p.pr),
      // Already approved before watching: not worth a "ready to merge" notification.
      notifiedApproval: !!p.pr && isApproved(p.pr),
      mergedAt: p.step === 'merged' ? (p.pr?.closedAt ? new Date(p.pr.closedAt).getTime() : Date.now()) : undefined,
      signOff: p.env === 'prd' ? signOffOf(input.area) : undefined,
      watched: { from: p.source, url: p.url, startedAt: p.startedAt },
      events: [],
    };
    const what = p.source === 'run' ? `release pipeline run ${p.runId}` : `release pull request ${p.pr?.id}`;
    self.log(d, `Watching ${what}: ${p.component} ${p.releaseTag} to ${envName(p.env)}, started outside Orrery. The release announcement is not sent automatically.`);
    self.save(d);
    await self.advance(d);
    return { deployment: self.get(d.id) ?? d, existing: false };
  }

export async function merge(self: DeployService, id: string, bypass: boolean): Promise<Deployment> {
    const d = self.get(id);
    if (!d) {
      throw new Error('Deployment not found.');
    }
    const client = self.client();
    if (!d.pr) {
      throw new Error('The pull request was not found yet.');
    }
    d.pr = await client.pr(d.pr.id);
    d.approved = isApproved(d.pr);
    if (d.pr.status !== 'active') {
      throw new Error(`The pull request is ${d.pr.status}.`);
    }
    const warning = approvalWarning(d);
    if (warning && !bypass) {
      throw Object.assign(new Error(warning), { statusCode: 409 });
    }
    if (warning && d.env !== 'stg') {
      throw Object.assign(new Error(`${warning} Bypassing approvals is only allowed for staging.`), { statusCode: 409 });
    }
    if (!d.pr.mergeSourceCommit) {
      throw new Error('The pull request has no source commit yet.');
    }
    await client.completePr(d.pr.id, d.pr.mergeSourceCommit, warning ? `Orrery: merged by the developer without all approvals (${warning})` : undefined);
    d.bypassed = !!warning;
    d.status = 'merged';
    d.mergedAt = Date.now();
    self.log(d, warning ? `Merged the pull request without all approvals. ${warning}` : 'Merged the pull request.', warning ? 'warn' : 'info');
    self.save(d);
    self.schedulePoll(30_000);
    return d;
  }

export function cancel(self: DeployService, id: string): Deployment {
    const d = self.get(id);
    if (!d) {
      throw new Error('Deployment not found.');
    }
    d.status = 'cancelled';
    self.log(d, 'Stopped tracking. The pipeline and the pull request were not changed.', 'warn');
    return self.save(d);
  }

export async function analyze(self: DeployService, workItemId: number, env: DeployEnv): Promise<Analysis> {
    const client = self.client();
    const githubOrgs = self.githubOrgs();
    const [info, components] = await Promise.all([client.linkedPrs(workItemId, githubOrgs), client.components(env)]);
    let prs: Analysis['prs'] = info.prs;
    if (!prs.length && info.parentId) {
      prs = (await client.linkedPrs(info.parentId, githubOrgs)).prs.map((p) => ({ ...p, fromParent: true }));
    }
    const merged = prs.filter((p) => p.merged);
    const repos = [...new Set((merged.length ? merged : prs).map((p) => p.repo))];
    const saved = self.repoComponents();
    const remembered = repos.map((r) => saved[r.toLowerCase()]).filter((c): c is string => !!c && components.includes(c));
    const suggested = [...new Set(remembered.length ? remembered : repos.flatMap((r) => guessComponents(r, components)))];
    const componentTags: Record<string, string> = {};
    for (const p of merged.filter((x) => x.tag)) {
      const saved = self.repoComponents()[p.repo.toLowerCase()];
      for (const c of saved ? [saved] : guessComponents(p.repo, components)) {
        if (!componentTags[c] || compareVersions(p.tag!, componentTags[c]) > 0) {
          componentTags[c] = p.tag!;
        }
      }
    }
    const tagged = merged.filter((p) => p.tag);
    return {
      workItem: { id: workItemId, title: info.title, type: info.type, parentId: info.parentId },
      env,
      prs,
      taskTag: new Set(tagged.map((p) => p.repo)).size === 1 ? tagged.map((p) => p.tag!).sort(compareVersions).pop() : undefined,
      componentTags,
      components,
      suggested,
      remembered: remembered.length > 0,
      repos,
      states: await Promise.all(suggested.map((c) => self.componentState(c))),
    };
  }

/** Components of the environment's release pipeline. */
export function components(self: DeployService, env: DeployEnv): Promise<string[]> {
    return self.client().components(env);
  }

export async function componentState(self: DeployService, component: string): Promise<ComponentState> {
    return { component, ...(await self.client().componentTags(component)) };
  }

/**
 * GitOps components a merged commit ships, each with its release tag series; undefined when unknown.
 * A repository that builds several components (one `<component>-build.yaml` each) ships those whose trigger paths it changed.
 */
export async function componentsForCommit(self: DeployService, repo: string, sha: string): Promise<{ component: string; tagPrefix: string }[] | undefined> {
    const saved = self.repoComponents()[repo.toLowerCase()] ?? self.repoComponents()[repo.split('/').pop()!.toLowerCase()];
    const candidates = saved ? [saved] : guessComponents(repo, await self.client().components('stg'));
    if (!candidates.length) {
      return undefined;
    }
    const builds = await Promise.all(candidates.map(async (component) => ({ component, build: await githubComponentBuild(repo, component) })));
    if (candidates.length === 1) {
      return [{ component: candidates[0], tagPrefix: builds[0].build?.tagPrefix ?? '' }];
    }
    if (builds.some((b) => !b.build)) {
      return undefined;
    }
    const files = await githubChangedFiles(repo, sha);

    return builds.filter((b) => files.some((f) => matchesTriggerPaths(f, b.build!.paths))).map((b) => ({ component: b.component, tagPrefix: b.build!.tagPrefix }));
  }

export function rememberComponent(self: DeployService, repo: string, component: string): void {
    settings.set('deploy.repoComponents', { ...self.repoComponents(), [repo.toLowerCase()]: component });
  }
