export type WorkItemSource = 'sprint' | 'backlog';

/** Work tracking systems the app reads and updates. */
export type TrackerKind = 'azure-devops' | 'jira' | 'github' | 'gitlab' | 'linear' | 'trello' | 'clickup' | 'asana' | 'monday';

export const TRACKER_KINDS: TrackerKind[] = ['azure-devops', 'jira', 'github', 'gitlab', 'linear', 'trello', 'clickup', 'asana', 'monday'];

/**
 * One board the user works on. Field meaning per provider (see TRACKER_PROFILES for the form):
 * - azure-devops: organization, project, team (areaPath only on boards saved before it was dropped from the settings)
 * - jira: organization = site URL (https://acme.atlassian.net), project = project key, team = board id (optional)
 * - github: organization = owner, project = repository
 * - gitlab: organization = base URL (default https://gitlab.com), project = project path (group/name)
 * - linear: project = team key (ENG)
 * - trello: project = board id or the short link of its URL (trello.com/b/{shortLink}/...)
 * - clickup: project = List id
 * - asana: project = project gid
 * - monday: project = board id
 */
export interface TrackerArea {
  name: string;
  provider: TrackerKind;
  organization: string;
  project: string;
  team: string;
  areaPath: string;
  workItemTypes: string[];
  stateAfterPullRequest: string;
  /** People who approve production releases (PO/FA); tagged in the production announcement. */
  signOff?: { name: string; email: string }[];
}

/** State categories shared by every provider: not started, in progress, waiting for verification, done, dropped. */
export type StateCategory = 'Proposed' | 'InProgress' | 'Resolved' | 'Completed' | 'Removed';

export interface WorkItemState {
  name: string;
  color?: string;
  category?: StateCategory | string;
}

export interface Iteration {
  id: string;
  name: string;
  path?: string;
  timeFrame?: string;
  startDate?: string;
  finishDate?: string;
}

export interface ArtifactLink {
  /** For example "GitHub Pull Request", "Merge Request" or "Hyperlink". */
  kind: string;
  url: string;
}

export interface TeamMember {
  name: string;
  email: string;
  id?: string;
}

/** Provider-neutral fields the app writes; each tracker maps them to its own API. */
export type FieldKey = 'state' | 'assignee' | 'title' | 'description' | 'originalEstimate' | 'remainingWork' | 'completedWork' | 'areaPath' | 'iterationPath';

export type FieldUpdate = Partial<Record<FieldKey, string>>;

export interface Tracker {
  readonly kind: TrackerKind;
  load(view?: WorkItemViewKind, iterationId?: string): Promise<BoardLoad>;
  item(id: number): Promise<WorkItem | undefined>;
  items(ids: number[]): Promise<WorkItem[]>;
  children(id: number): Promise<WorkItem[]>;
  states(type: string): Promise<WorkItemState[]>;
  /** '' clears a field. */
  update(id: number, fields: FieldUpdate): Promise<WorkItem | undefined>;
  createChild(parent: WorkItem, type: string, fields: FieldUpdate): Promise<number>;
  comments(id: number): Promise<string[]>;
  addComment(id: number, html: string): Promise<void>;
  /** Pull requests, commits and web links attached to the item. */
  links(id: number): Promise<ArtifactLink[]>;
  /** Attaches the URL unless it is already there; returns whether it was added. */
  addLink(id: number, url: string, comment: string): Promise<boolean>;
  teamMembers(): Promise<TeamMember[]>;
  /** People of the organization whose name or e-mail starts with the text; trackers without a directory search their team. */
  searchPeople?(text: string): Promise<TeamMember[]>;
  /** Items of the board by id or words of the title, most recently changed first. */
  findItems?(text: string, limit?: number): Promise<WorkItem[]>;
  me(): Promise<TeamMember | undefined>;
}

export interface WorkItem {
  id: number;
  /** How people refer to the item: AB#123, PROJ-123, #123, ENG-12. */
  key?: string;
  type: string;
  title: string;
  state: string;
  /** Category of the state, from the tracker's workflow; set on the items the Work items page lists. */
  stateCategory?: StateCategory | string;
  iterationPath?: string;
  areaPath?: string;
  parentId?: number;
  description?: string;
  acceptanceCriteria?: string;
  originalEstimate?: number;
  remainingWork?: number;
  completedWork?: number;
  assignedTo?: { name: string; email?: string };
  /** Backlog order (BacklogPriority, or StackRank on Agile/CMMI); lower comes first. */
  rank?: number;
  url: string;
  source: WorkItemSource;
  /** Parent loaded only to show where a sprint item belongs; it is not itself in the sprint. */
  context?: boolean;
}

export type WorkItemViewKind = 'sprint' | 'backlog';

export interface IterationInfo {
  id: string;
  name: string;
  path?: string;
  timeFrame?: string;
  startDate?: string;
  finishDate?: string;
}

/** What a tracker reads for one view of a board. */
export interface BoardLoad {
  view: WorkItemViewKind;
  /** The sprint shown (the current one unless another was asked for); none in the backlog or without sprints. */
  iteration?: IterationInfo;
  iterations: IterationInfo[];
  /** Flat list; the tree comes from parentId. */
  items: WorkItem[];
}

/** The board a view belongs to, named the tracker's way. */
export interface BoardInfo {
  name: string;
  provider: TrackerKind;
  label: string;
}

export interface WorkItemSnapshot extends BoardLoad {
  board: BoardInfo;
}
