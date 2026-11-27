import type { TrackerArea, TrackerKind } from './types.js';

/** A field of the board connection form, stored in the area field of the same name. */
export interface BoardField {
  key: 'organization' | 'project' | 'team';
  label: string;
  placeholder: string;
  required: boolean;
  hint?: string;
  /** Prefilled when the tracker is picked. */
  initial?: string;
}

/**
 * What the UI needs to know about a tracker: how a board is addressed, what it calls a sprint and a child item,
 * whether items move through a workflow of named states, and the token it reads with. One source for the settings
 * form and the Work items page, so neither assumes one tracker's vocabulary.
 */
export interface TrackerProfile {
  kind: TrackerKind;
  label: string;
  fields: BoardField[];
  /** What the tracker calls a sprint: Iteration, Sprint, Milestone, Cycle. */
  sprint: { singular: string; plural: string };
  /** What the tracker calls the items under an item. */
  child: { singular: string; plural: string };
  /** 'workflow': named states the team defines; 'open-closed': only open and closed. */
  states: 'workflow' | 'open-closed';
  /** Example item types, for the backlog filter. */
  typesExample: string;
  token: { label: string; hint: string; optional: boolean };
  /** Jira Cloud signs in with the account email and an API token. */
  needsEmail?: boolean;
}

export const TRACKER_PROFILES: Record<TrackerKind, TrackerProfile> = {
  'azure-devops': {
    kind: 'azure-devops',
    label: 'Azure DevOps',
    fields: [
      { key: 'organization', label: 'Organization', placeholder: 'my-organization', required: true },
      { key: 'project', label: 'Project', placeholder: 'My Project', required: true },
      { key: 'team', label: 'Team', placeholder: 'My Team', required: true, hint: 'Its sprints and backlog are listed.' },
    ],
    sprint: { singular: 'Sprint', plural: 'Sprints' },
    child: { singular: 'Task', plural: 'Tasks' },
    states: 'workflow',
    typesExample: 'User Story, Bug',
    token: { label: 'Azure DevOps personal access token', hint: 'Optional: without it, your Microsoft sign-in is used.', optional: true },
  },
  jira: {
    kind: 'jira',
    label: 'Jira',
    fields: [
      { key: 'organization', label: 'Site URL', placeholder: 'https://acme.atlassian.net', required: true },
      { key: 'project', label: 'Project key', placeholder: 'PROJ', required: true },
      { key: 'team', label: 'Board id', placeholder: '42', required: false, hint: 'Optional: the first Scrum board of the project otherwise.' },
    ],
    sprint: { singular: 'Sprint', plural: 'Sprints' },
    child: { singular: 'Sub-task', plural: 'Sub-tasks' },
    states: 'workflow',
    typesExample: 'Story, Bug',
    token: { label: 'Jira API token', hint: 'Jira Cloud: an API token of your Atlassian account, with its email below. Data Center: a personal access token.', optional: false },
    needsEmail: true,
  },
  github: {
    kind: 'github',
    label: 'GitHub Issues',
    fields: [
      { key: 'organization', label: 'Owner', placeholder: 'my-org', required: true },
      { key: 'project', label: 'Repository', placeholder: 'my-repo', required: true },
    ],
    sprint: { singular: 'Milestone', plural: 'Milestones' },
    child: { singular: 'Sub-issue', plural: 'Sub-issues' },
    states: 'open-closed',
    typesExample: 'Bug, User Story',
    token: { label: 'GitHub token', hint: 'Optional: your GitHub sign-in is used otherwise.', optional: true },
  },
  gitlab: {
    kind: 'gitlab',
    label: 'GitLab Issues',
    fields: [
      { key: 'organization', label: 'GitLab URL', placeholder: 'https://gitlab.com', required: true, initial: 'https://gitlab.com' },
      { key: 'project', label: 'Project path', placeholder: 'group/name', required: true },
    ],
    sprint: { singular: 'Milestone', plural: 'Milestones' },
    child: { singular: 'Child task', plural: 'Child tasks' },
    states: 'open-closed',
    typesExample: 'Bug, User Story',
    token: { label: 'GitLab personal access token', hint: 'Needs the api scope.', optional: false },
  },
  linear: {
    kind: 'linear',
    label: 'Linear',
    fields: [{ key: 'project', label: 'Team key', placeholder: 'ENG', required: true }],
    sprint: { singular: 'Cycle', plural: 'Cycles' },
    child: { singular: 'Sub-issue', plural: 'Sub-issues' },
    states: 'workflow',
    typesExample: 'Bug, Feature',
    token: { label: 'Linear personal API key', hint: 'Linear settings > Security & access > Personal API keys.', optional: false },
  },
};

/** How the board is named in headers: owner/repo, PROJ on acme.atlassian.net, Project / Team. */
export function boardLabel(area: TrackerArea): string {
  const host = (url: string): string => url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  switch (area.provider) {
    case 'jira':
      return `${area.project} on ${host(area.organization)}`;
    case 'github':
      return `${area.organization}/${area.project}`;
    case 'gitlab':
      return `${area.project} on ${host(area.organization || 'https://gitlab.com')}`;
    case 'linear':
      return `Linear team ${area.project}`;
    default:
      return [area.organization, area.project, area.team].filter(Boolean).join(' / ');
  }
}
