import { AsanaTracker } from './asana.js';
import { AzureDevOpsTracker } from './azure-devops/index.js';
import { ClickUpTracker } from './clickup.js';
import { GitHubTracker } from './github.js';
import { GitLabTracker } from './gitlab.js';
import { JiraTracker } from './jira.js';
import { LinearTracker } from './linear.js';
import { MondayTracker } from './monday.js';
import { TrelloTracker } from './trello.js';
import { TRACKER_KINDS, type TeamMember, type Tracker, type TrackerArea, type TrackerKind, type WorkItem } from './types.js';

export { jiraEmail, trackerAccount, trackerAccountKey, trackerToken, trackerTokenKey } from './credentials.js';

interface TrackerDef {
  label: string;
  /** MCP catalog entries that reach the tracker; the first enabled one is shown to agents as `tracker`. */
  mcp: string[];
  /** One line telling agents where the work items live. */
  context(a: TrackerArea): string;
  create(a: TrackerArea): Tracker;
}

/** Everything that differs per tracker, in one place: adding a tracker is one entry here plus its profile. */
const TRACKERS: Record<TrackerKind, TrackerDef> = {
  'azure-devops': {
    label: 'Azure DevOps',
    mcp: ['azure-devops'],
    context: (a) => `Azure DevOps organization ${a.organization}, project ${a.project}${a.team ? `, team ${a.team}` : ''}`,
    create: (a) => new AzureDevOpsTracker(a),
  },
  jira: { label: 'Jira', mcp: ['atlassian', 'jira'], context: (a) => `Jira project ${a.project} on ${a.organization}`, create: (a) => new JiraTracker(a) },
  github: { label: 'GitHub Issues', mcp: ['github'], context: (a) => `GitHub Issues of ${a.organization}/${a.project}`, create: (a) => new GitHubTracker(a) },
  gitlab: {
    label: 'GitLab Issues',
    mcp: ['gitlab'],
    context: (a) => `GitLab issues of ${a.project} on ${a.organization || 'https://gitlab.com'}`,
    create: (a) => new GitLabTracker(a),
  },
  linear: { label: 'Linear', mcp: ['linear'], context: (a) => `Linear team ${a.project}`, create: (a) => new LinearTracker(a) },
  trello: { label: 'Trello', mcp: [], context: (a) => `Trello board ${a.project}`, create: (a) => new TrelloTracker(a) },
  clickup: { label: 'ClickUp', mcp: [], context: (a) => `ClickUp list ${a.project}`, create: (a) => new ClickUpTracker(a) },
  asana: { label: 'Asana', mcp: [], context: (a) => `Asana project ${a.project}`, create: (a) => new AsanaTracker(a) },
  monday: { label: 'monday.com', mcp: [], context: (a) => `monday.com board ${a.project}`, create: (a) => new MondayTracker(a) },
};

export const TRACKER_LABELS = Object.fromEntries(TRACKER_KINDS.map((k) => [k, TRACKERS[k].label])) as Record<TrackerKind, string>;

/** MCP catalog entries that reach each tracker. */
export const TRACKER_MCP = Object.fromEntries(TRACKER_KINDS.map((k) => [k, TRACKERS[k].mcp])) as Record<TrackerKind, string[]>;

/** Areas saved before providers existed are Azure DevOps. */
export function normalizeArea(a: TrackerArea): TrackerArea {
  return { ...a, provider: a.provider ?? 'azure-devops', workItemTypes: a.workItemTypes ?? [], team: a.team ?? '', areaPath: a.areaPath ?? '' };
}

/** One line telling agents where the work items live. */
export function trackerContext(area: TrackerArea): string {
  const a = normalizeArea(area);
  return TRACKERS[a.provider].context(a);
}

/** Items of the board by id, key or words of the title; trackers without a search filter their sprint and backlog. */
export async function searchWorkItems(area: TrackerArea, text: string, limit = 20): Promise<WorkItem[]> {
  const tracker = trackerFor(area);
  if (tracker.findItems) {
    return tracker.findItems(text, limit);
  }
  const q = text.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const id = /^#?(\d+)$/.exec(q)?.[1];
  const loads = await Promise.allSettled([tracker.load('sprint'), tracker.load('backlog')]);
  const failed = loads.find((l): l is PromiseRejectedResult => l.status === 'rejected');
  if (failed && loads.every((l) => l.status === 'rejected')) {
    throw failed.reason;
  }
  const [sprint, backlog] = loads.map((l) => (l.status === 'fulfilled' ? l.value : undefined));
  const seen = new Set<number>();
  return [...(sprint?.items ?? []), ...(backlog?.items ?? [])]
    .filter((w) => !w.context && !seen.has(w.id) && seen.add(w.id))
    .filter((w) => (id ? String(w.id) === id : w.key?.toLowerCase() === q || words.every((x) => w.title.toLowerCase().includes(x))))
    .slice(0, limit);
}

/** People matching the text: the tracker's directory when it has one, else its team members. */
export async function searchPeople(area: TrackerArea, text: string): Promise<TeamMember[]> {
  const tracker = trackerFor(area);
  if (tracker.searchPeople) {
    return tracker.searchPeople(text);
  }
  const q = text.toLowerCase();
  return (await tracker.teamMembers()).filter((m) => m.name.toLowerCase().includes(q) || m.email.toLowerCase().includes(q));
}

export function trackerFor(area: TrackerArea): Tracker {
  const a = normalizeArea(area);
  return TRACKERS[a.provider].create(a);
}
