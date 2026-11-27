import { AsanaTracker } from './asana.js';
import { AzureDevOpsTracker } from './azure-devops/index.js';
import { ClickUpTracker } from './clickup.js';
import { GitHubTracker } from './github.js';
import { GitLabTracker } from './gitlab.js';
import { JiraTracker } from './jira.js';
import { LinearTracker } from './linear.js';
import { MondayTracker } from './monday.js';
import { TrelloTracker } from './trello.js';
import type { TeamMember, Tracker, TrackerArea, TrackerKind, WorkItem } from './types.js';

export { jiraEmail, trackerAccount, trackerAccountKey, trackerToken, trackerTokenKey } from './credentials.js';

export const TRACKER_LABELS: Record<TrackerKind, string> = {
  'azure-devops': 'Azure DevOps',
  jira: 'Jira',
  github: 'GitHub Issues',
  gitlab: 'GitLab Issues',
  linear: 'Linear',
  trello: 'Trello',
  clickup: 'ClickUp',
  asana: 'Asana',
  monday: 'monday.com',
};

/** MCP catalog entries that reach each tracker; the first enabled one is shown to agents as `tracker`. */
export const TRACKER_MCP: Record<TrackerKind, string[]> = {
  'azure-devops': ['azure-devops'],
  jira: ['atlassian', 'jira'],
  github: ['github'],
  gitlab: ['gitlab'],
  linear: ['linear'],
  trello: [],
  clickup: [],
  asana: [],
  monday: [],
};

/** Areas saved before providers existed are Azure DevOps. */
export function normalizeArea(a: TrackerArea): TrackerArea {
  return { ...a, provider: a.provider ?? 'azure-devops', workItemTypes: a.workItemTypes ?? [], team: a.team ?? '', areaPath: a.areaPath ?? '' };
}

/** One line telling agents where the work items live. */
export function trackerContext(area: TrackerArea): string {
  const a = normalizeArea(area);
  switch (a.provider) {
    case 'jira':
      return `Jira project ${a.project} on ${a.organization}`;
    case 'github':
      return `GitHub Issues of ${a.organization}/${a.project}`;
    case 'gitlab':
      return `GitLab issues of ${a.project} on ${a.organization || 'https://gitlab.com'}`;
    case 'linear':
      return `Linear team ${a.project}`;
    case 'trello':
      return `Trello board ${a.project}`;
    case 'clickup':
      return `ClickUp list ${a.project}`;
    case 'asana':
      return `Asana project ${a.project}`;
    case 'monday':
      return `monday.com board ${a.project}`;
    default:
      return `Azure DevOps organization ${a.organization}, project ${a.project}${a.team ? `, team ${a.team}` : ''}`;
  }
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
  const [sprint, backlog] = await Promise.all([tracker.load('sprint').catch(() => undefined), tracker.load('backlog').catch(() => undefined)]);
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
  switch (a.provider) {
    case 'jira':
      return new JiraTracker(a);
    case 'github':
      return new GitHubTracker(a);
    case 'gitlab':
      return new GitLabTracker(a);
    case 'linear':
      return new LinearTracker(a);
    case 'trello':
      return new TrelloTracker(a);
    case 'clickup':
      return new ClickUpTracker(a);
    case 'asana':
      return new AsanaTracker(a);
    case 'monday':
      return new MondayTracker(a);
    default:
      return new AzureDevOpsTracker(a);
  }
}
