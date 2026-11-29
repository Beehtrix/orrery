import { upstream } from '../../mcp/upstream.js';
import { monitoring, parseTsv } from '../../monitoring/service.js';
import { announcementChannels } from '../../chat.js';
import { secrets } from '../../settings.js';
import { errorMessage } from '../../util.js';
import { atLeastVersion, isApproved } from '../ado.js';
import { DeployService } from "../service.js";
import { ACTIVE, CONTRIBUTORS_WAIT_MS, DeployStatus, Deployment, ROLLOUT_GRACE_MS, Rollout, SUPERSEDED_CHECK_MS, VERIFY_WINDOW_MS, envName, rolloutFromLogs, rolloutStart } from "../service.js";

/** Moves a deployment one step forward from the live state of the pipeline, PR and cluster. */
export async function advance(self: DeployService, d: Deployment): Promise<void> {
    const client = self.client();
    const before = JSON.stringify([d.status, d.pr, d.rollout?.ok, d.rollout?.detail, d.announcement?.status]);
    const announcementBefore = JSON.stringify(d.announcement ?? null);
    const statusBefore = d.status;
    try {
      if (d.status === 'queued' && d.runId) {
        const r = await client.run(d.env, d.runId);
        if (r.state === 'completed' && r.result !== 'succeeded') {
          d.status = 'failed';
          d.error = `The release pipeline ${r.result ?? 'failed'}.`;
          self.log(d, d.error, 'error');
        } else if (r.state === 'completed') {
          self.log(d, 'The release pipeline succeeded.');
          d.status = 'awaiting-approval';
        }
      }
      if (d.status === 'awaiting-approval' || d.status === 'ready-to-merge') {
        const pr = d.pr ? await client.pr(d.pr.id) : await client.findPr(d.env, d.component);
        // The pipeline reuses an active PR; an old closed one belongs to an earlier release.
        if (pr && (d.pr || pr.status === 'active' || new Date(pr.createdAt ?? 0).getTime() >= (d.watched?.startedAt ?? d.createdAt))) {
          if (!d.pr) {
            self.log(d, `Found pull request ${pr.id}.`);
            d.prFoundAt = Date.now();
          }
          d.pr = pr;
          d.approved = isApproved(pr);
          // Only deployments that saw their PR appear announce it (older records predate the feature); a watched release's starter announces it.
          if (
            pr.status === 'active' &&
            d.prFoundAt &&
            !d.watched &&
            !d.announcement &&
            self.config().announce &&
            announcementChannels().length > 0 &&
            (pr.contributors.length > 0 || Date.now() - d.prFoundAt > CONTRIBUTORS_WAIT_MS)
          ) {
            await self.prepareAnnouncement(d);
          }
          if (pr.status === 'completed') {
            d.status = 'merged';
            d.mergedAt = pr.closedAt ? new Date(pr.closedAt).getTime() : Date.now();
            self.log(d, 'The pull request was merged outside Orrery.');
          } else if (pr.status === 'abandoned') {
            d.status = 'cancelled';
            self.log(d, 'The pull request was abandoned.', 'warn');
          } else {
            d.status = d.approved ? 'ready-to-merge' : 'awaiting-approval';
            if (!d.approved) {
              d.notifiedApproval = false;
            }
            if (d.approved && !d.notifiedApproval) {
              d.notifiedApproval = true;
              self.log(d, 'Every reviewer approved. Ready to merge.');
              self.notify(d, 'prReady', 'is approved', `Every reviewer approved. Merge it to ship to ${envName(d.env)}.`);
            }
          }
        }
      }
      if ((d.status === 'awaiting-approval' || d.status === 'ready-to-merge') && Date.now() - (self.supersededAt.get(d.id) ?? 0) > SUPERSEDED_CHECK_MS) {
        self.supersededAt.set(d.id, Date.now());
        const running = (await self.componentState(d.component))[d.env];
        if (atLeastVersion(running, d.releaseTag)) {
          // Another release shipped this tag or a later one: waiting for this PR would never end.
          d.status = 'merged';
          d.mergedAt = Date.now();
          self.log(d, `${envName(d.env)} already runs ${running}, which includes ${d.releaseTag}; this release PR is no longer needed${d.pr ? ` (abandon PR ${d.pr.id})` : ''}. Checking the rollout.`, 'warn');
        }
      }
      if (d.status === 'merged') {
        d.rollout = await self.verify(d);
        if (d.rollout.ok) {
          d.status = 'deployed';
          self.log(d, `Rolled out: ${d.rollout.detail}`);
        } else if (Date.now() - rolloutStart(d) > VERIFY_WINDOW_MS) {
          d.status = 'failed';
          d.error = `The rollout was not confirmed within an hour: ${d.rollout.detail}`;
          self.log(d, d.error, 'warn');
        }
      }
    } catch (e) {
      d.error = errorMessage(e);
    }
    if (d.status !== statusBefore) {
      const update: Partial<Record<DeployStatus, [string, string]>> = {
        'awaiting-approval': ['- pipeline succeeded', 'The release PR is waiting for approval.'],
        merged: ['is merged', `Rolling out to ${envName(d.env)}.`],
        deployed: [`is live on ${envName(d.env)}`, 'The rollout is confirmed.'],
        failed: ['failed', d.error ?? 'The deployment failed.'],
        cancelled: ['was cancelled', 'The pull request was abandoned.'],
      };
      const u = update[d.status];
      if (u && !(d.status === 'awaiting-approval' && statusBefore !== 'queued')) {
        self.notify(d, 'deployment', u[0], u[1]);
      }
    }
    if (JSON.stringify([d.status, d.pr, d.rollout?.ok, d.rollout?.detail, d.announcement?.status]) !== before || d.error) {
      if (JSON.stringify(d.announcement ?? null) === announcementBefore) {
        // The user may have edited or sent it while this ran.
        d.announcement = self.get(d.id)?.announcement;
      }
      self.save(d);
    }
  }

/** Checks the running version with Argo CD when configured, otherwise from Datadog logs (the GitOps repository backs quiet services). */
export async function verify(self: DeployService, d: Pick<Deployment, 'env' | 'services' | 'releaseTag'> & Partial<Pick<Deployment, 'component' | 'mergedAt'>>): Promise<Rollout> {
    const cfg = self.config();
    const url = cfg.argocdUrl[d.env];
    const token = secrets.get(`deploy.argocdToken.${d.env}`);
    if (url && token) {
      try {
        const apps = await Promise.all(d.services.map(async (service) => ({ service, ...(await self.argoApp(url, token, service, d.releaseTag)) })));
        const ok = apps.length > 0 && apps.every((a) => atLeastVersion(a.version, d.releaseTag) && a.synced && a.healthy);
        return {
          method: 'argocd',
          checkedAt: Date.now(),
          ok,
          versions: apps.map(({ service, version }) => ({ service, version })),
          detail: apps.map((a) => `${a.service} ${a.version || '?'} ${a.synced ? 'synced' : 'out of sync'}, ${a.healthy ? 'healthy' : 'not healthy'}`).join('; '),
        };
      } catch (e) {
        // Fall back to Datadog when Argo CD is unreachable.
        const fallback = await self.verifyDatadog(d, cfg.datadogEnv[d.env], await self.gitHasTag(d));
        return { ...fallback, detail: `${fallback.detail} (Argo CD: ${errorMessage(e)})` };
      }
    }
    return self.verifyDatadog(d, cfg.datadogEnv[d.env], await self.gitHasTag(d));
  }

/** The environment's the GitOps repository branch has the release tag or a later one, merged long enough ago for Argo CD to sync it. */
export async function gitHasTag(self: DeployService, d: Pick<Deployment, 'env' | 'releaseTag'> & Partial<Pick<Deployment, 'component' | 'mergedAt'>>): Promise<boolean> {
    if (!d.component || (d.mergedAt && Date.now() - d.mergedAt < ROLLOUT_GRACE_MS)) {
      return false;
    }
    try {
      return atLeastVersion((await self.componentState(d.component))[d.env], d.releaseTag);
    } catch {
      return false;
    }
  }

export async function verifyDatadog(self: DeployService, d: Pick<Deployment, 'services' | 'releaseTag'>, env: string, trustGit = false): Promise<Rollout> {
    const server = monitoring.datadogServer();
    if (!server || !d.services.length) {
      const why = server ? 'No services known for this component' : 'Neither Argo CD nor a Datadog MCP server is configured';
      return { method: 'none', checkedAt: Date.now(), ok: trustGit, detail: trustGit ? `${why}; the GitOps repository has ${d.releaseTag} or later.` : `${why}.` };
    }
    const quote = (s: string): string => s.replace(/[^\w.-]/g, '');
    const result = await upstream.callTool(
      server,
      'analyze_datadog_logs',
      {
        sql_query: 'SELECT service, image_tag, version, max(timestamp) AS last_seen, count(*) AS c FROM logs GROUP BY service, image_tag, version ORDER BY last_seen DESC LIMIT 50',
        // Kubernetes logs carry the container tag as image_tag; version is often empty.
        extra_columns: [{ name: 'image_tag', type: 'varchar' }],
        filter: `service:(${d.services.map(quote).join(' OR ')}) env:${quote(env)}`,
        from: 'now-1h',
        to: 'now',
        telemetry: { intent: 'Check which image tag of a service is running after a deployment' },
      },
      'deploy',
    );
    const text = (result.content ?? []).map((c) => (c.type === 'text' ? c.text : '')).join('\n');
    if (result.isError) {
      return { method: 'datadog', checkedAt: Date.now(), ok: false, detail: `Datadog: ${text.slice(0, 300)}` };
    }
    return { method: 'datadog', checkedAt: Date.now(), ...rolloutFromLogs(d.services, d.releaseTag, parseTsv(text), Date.now(), trustGit) };
  }

/** Argo CD application named after the service; `expected` picks its tag among the images (sidecars included). */
export async function argoApp(self: DeployService, base: string, token: string, service: string, expected?: string): Promise<{ version: string; synced: boolean; healthy: boolean }> {
    const res = await fetch(`${base}/api/v1/applications/${encodeURIComponent(service)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) {
      throw new Error(`Argo CD ${res.status} for ${service}`);
    }
    const app = (await res.json()) as { status?: { sync?: { status?: string }; health?: { status?: string }; summary?: { images?: string[] } } };
    const images = app.status?.summary?.images ?? [];
    const tag = (i: string): string => i.split(':').pop() ?? '';
    const image = images.find((i) => atLeastVersion(tag(i), expected)) ?? images.find((i) => i.split(':')[0].includes(service)) ?? images[0];
    return { version: image ? tag(image) : '', synced: app.status?.sync?.status === 'Synced', healthy: app.status?.health?.status === 'Healthy' };
  }

/** Image tag check in Datadog logs for any environment (dev included); `trustGit` when the GitOps repository already has the tag. */
export async function checkDatadog(self: DeployService, services: string[], releaseTag: string, ddEnv: string, trustGit = false): Promise<Rollout> {
    return self.verifyDatadog({ services, releaseTag }, ddEnv, trustGit);
  }

/** Argo CD application pages of the deployment's services (the Argo CD application is named after the service). */
export function argocdLinks(self: DeployService, d: Pick<Deployment, 'env' | 'services'>): { service: string; url: string }[] {
    const base = self.config().argocdUrl[d.env];
    return base ? d.services.map((service) => ({ service, url: `${base}/applications/argocd/${encodeURIComponent(service)}` })) : [];
  }

export async function poll(self: DeployService): Promise<void> {
    if (self.polling) {
      return;
    }
    self.polling = true;
    try {
      for (const d of self.list(200)) {
        if (d.announcement?.status === 'pending') {
          // Covers a restart during the countdown.
          await self.sendDue(d.id);
        }
        if (ACTIVE.includes(d.status)) {
          await self.advance(self.get(d.id) ?? d);
        }
      }
    } finally {
      self.polling = false;
    }
  }
