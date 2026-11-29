import type { FastifyInstance } from 'fastify';
import { TRACKER_LABELS, normalizeArea, trackerAccount, trackerAccountKey, trackerTokenKey } from '../trackers/index.js';
import { TRACKER_KINDS, type TrackerKind } from '../trackers/types.js';
import { TRACKER_PROFILES } from '../trackers/profiles.js';
import { config } from '../config.js';
import { ACP_AGENTS, acpApiKeySecret } from '../engine/agents.js';
import { API_PRESETS, apiKeySecret } from '../engine/openai.js';
import { consumeVerified, engineSettings, listEngines } from '../engine/registry.js';
import { configureGit } from '../git.js';
import { listGithubOrgs, listGithubRepos } from '../github.js';
import { agentNames } from '../library.js';
import { MASK } from '../mcp/store.js';
import { chatChannels, chatStatus, chatUrlSet, saveChatChannels, testChannel } from '../chat.js';
import { upstream } from '../mcp/upstream.js';
import { portalsView, savePortals, type VendorPortal } from '../portals.js';
import { permissionLevel } from '../runs/manager.js';
import { PERMISSION_LEVELS, type PermissionLevel } from '../runs/permission.js';
import { type AcpAgentId, type TrackerArea, type EngineSettings, type RepoConfig, defaults, secrets, settings } from '../settings.js';
import { errorMessage } from '../util.js';
import { normalizeRepo, validateArea, validEngineSettings } from '../validate.js';
import { invalidateWorkItems } from './workitems.js';
import { transaction } from '../db.js';
import { HttpError, body, param, query } from '../http.js';
import { guard } from '../http.js';

export function settingsView(): Record<string, unknown> {
  const engine = engineSettings();
  return {
    engine,
    engines: listEngines(),
    acpAgents: Object.values(ACP_AGENTS).map((d) => ({
      id: d.id,
      label: d.label,
      docs: d.docs,
      apiKeyEnv: d.apiKeyEnv,
      apiKeySet: secrets.has(acpApiKeySecret(d.id)),
      signIn: !!d.login,
    })),
    apiPresets: API_PRESETS,
    apiKeysSet: Object.fromEntries((engine.apis ?? []).map((c) => [c.id, secrets.has(apiKeySecret(c.id))])),
    areas: settings.get<TrackerArea[]>('tracker.areas', defaults.areas).map(normalizeArea),
    activeArea: settings.get<string>('tracker.activeArea', ''),
    trackers: TRACKER_KINDS.map((kind) => ({
      kind,
      label: TRACKER_LABELS[kind],
      tokenSet: secrets.has(trackerTokenKey(kind)),
      profile: TRACKER_PROFILES[kind],
    })),
    trackerAccounts: Object.fromEntries(TRACKER_KINDS.filter((k) => TRACKER_PROFILES[k].account).map((k) => [k, trackerAccount(k)])),
    trackerServer: settings.get<string | null>('tracker.server', null),
    repos: settings.get<RepoConfig[]>('repos', defaults.repos),
    git: settings.get('git', { userName: '', userEmail: '' }),
    branchPrefix: settings.get<string>('git.branchPrefix', ''),
    maxReviewCycles: settings.get<number>('agents.maxReviewCycles', 1),
    permissionLevel: permissionLevel(),
    agents: agentNames(),
    version: config.version,
    inContainer: config.inContainer,
    hostWorkspace: config.hostWorkspace?.hostPath ?? null,
    publicUrl: config.publicUrl,
  };
}

export function registerSettingsRoutes(app: FastifyInstance): void {
  // ---------- settings ----------
  app.get('/api/github/repos', async (req) => {
    return guard(502, async () => listGithubRepos(!!query(req).refresh));
  });
  // ---------- team chat channels (Slack, Teams, Discord incoming webhooks) ----------
  const chatView = (): Record<string, unknown> => ({
    channels: chatChannels().map((c) => ({ ...c, urlSet: chatUrlSet(c.id), status: chatStatus(c.id) })),
    publicUrl: config.publicUrl,
  });

  app.get('/api/team-chat/channels', async () => chatView());

  app.put('/api/team-chat/channels', async (req) => {
    const b = body<{ channels?: unknown; urls?: Record<string, string> }>(req);
    try {
      saveChatChannels(b.channels ?? [], b.urls ?? {}, MASK);
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    return chatView();
  });

  app.post('/api/team-chat/channels/:id/test', async (req) => {
    try {
      await testChannel(param(req, 'id'));
      return { ok: true, message: 'Sent. Check the channel.' };
    } catch (e) {
      return { ok: false, message: errorMessage(e) };
    }
  });

  app.get('/api/github/orgs', async (req) => {
    return guard(502, async () => listGithubOrgs(!!query(req).refresh));
  });

  app.get('/api/settings', async () => settingsView());
  app.put('/api/settings', async (req) => {
    const b = body<{
      engine?: EngineSettings;
      apiKeys?: Record<string, string>;
      acpKeys?: Partial<Record<AcpAgentId, string>>;
      trackerTokens?: Partial<Record<TrackerKind, string>>;
      trackerAccounts?: Partial<Record<TrackerKind, string>>;
      areas?: TrackerArea[];
      activeArea?: string;
      trackerServer?: string | null;
      repos?: RepoConfig[];
      git?: { userName?: string; userEmail?: string };
      branchPrefix?: string;
      maxReviewCycles?: number;
      permissionLevel?: PermissionLevel;
    }>(req);
    // Everything is checked first and written in one transaction, so a bad field leaves the settings as they were.
    const engine = b.engine && validEngineSettings(b.engine);
    const areas = b.areas?.map(validateArea);
    const repos = b.repos?.map(normalizeRepo);
    if (b.permissionLevel !== undefined && !PERMISSION_LEVELS.includes(b.permissionLevel)) {
      throw new HttpError(400, 'Unknown permission level');
    }
    transaction(() => {
      if (engine) {
        try {
          consumeVerified(engineSettings(), engine);
        } catch (e) {
          throw new HttpError(400, errorMessage(e));
        }
        settings.set('engine', engine);
      }
      for (const [id, key] of Object.entries(b.apiKeys ?? {})) {
        if (key !== MASK && (engineSettings().apis ?? []).some((c) => c.id === id)) {
          secrets.set(apiKeySecret(id), key || undefined);
        }
      }
      for (const [id, key] of Object.entries(b.acpKeys ?? {})) {
        if (key !== MASK && id in ACP_AGENTS) {
          secrets.set(acpApiKeySecret(id as AcpAgentId), key || undefined);
        }
      }
      for (const [kind, token] of Object.entries(b.trackerTokens ?? {})) {
        if (token !== MASK && TRACKER_KINDS.includes(kind as TrackerKind)) {
          secrets.set(trackerTokenKey(kind as TrackerKind), token || undefined);
        }
      }
      for (const [kind, account] of Object.entries(b.trackerAccounts ?? {})) {
        if (TRACKER_KINDS.includes(kind as TrackerKind) && TRACKER_PROFILES[kind as TrackerKind].account) {
          settings.set(
            trackerAccountKey(kind as TrackerKind),
            String(account ?? '')
              .trim()
              .slice(0, 200),
          );
        }
      }
      if (areas) {
        settings.set('tracker.areas', areas);
      }
      if (b.activeArea !== undefined) {
        settings.set('tracker.activeArea', b.activeArea);
      }
      if (b.trackerServer !== undefined) {
        settings.set('tracker.server', b.trackerServer || null);
      }
      if (repos) {
        settings.set('repos', repos);
      }
      if (b.git) {
        settings.set('git', { userName: b.git.userName ?? '', userEmail: b.git.userEmail ?? '' });
      }
      if (b.branchPrefix !== undefined) {
        settings.set('git.branchPrefix', b.branchPrefix.replace(/[^\w./-]/g, ''));
      }
      if (b.maxReviewCycles !== undefined) {
        settings.set('agents.maxReviewCycles', Math.max(0, Math.min(5, Number(b.maxReviewCycles) || 0)));
      }
      if (b.permissionLevel !== undefined) {
        settings.set('agents.permissionLevel', b.permissionLevel);
      }
    });
    if (b.git) {
      await configureGit({ name: b.git.userName, email: b.git.userEmail });
    }
    invalidateWorkItems();
    return settingsView();
  });

  // ---------- vendor portals (end-to-end test verification) ----------
  app.get('/api/portals', async () => portalsView());
  app.put('/api/portals', async (req) => {
    const b = body<{ portals?: (Partial<VendorPortal> & { password?: string; totpSecret?: string })[] }>(req);
    if (!Array.isArray(b.portals)) {
      throw new HttpError(400, 'portals is required');
    }
    const before = portalsView()
      .map((p) => p.id)
      .join();
    try {
      savePortals(b.portals);
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    // The browser server reads the portal secrets at start; restarting it interrupts running tests, so only when they changed.
    if (
      b.portals.some((p) => p.password !== undefined || p.totpSecret !== undefined) ||
      portalsView()
        .map((p) => p.id)
        .join() !== before
    ) {
      upstream.restartCatalog('playwright');
    }
    return portalsView();
  });
}
