import { categoryOf, htmlToText, linkKindOf, requestJson, sameUrl, typeFromLabels, urlsIn } from './common.js';
import { requireToken } from './credentials.js';
import { keepTypes } from './github.js';
import { RemoteRefs } from './refs.js';
import type { ArtifactLink, BoardLoad, FieldUpdate, TeamMember, Tracker, TrackerArea, WorkItem, WorkItemState, WorkItemViewKind } from './types.js';

/**
 * monday.com GraphQL API (https://developer.monday.com/api-reference/). The token goes in `Authorization` without
 * Bearer; `API-Version` pins the schema (2026-10 is the current version). Application errors come back with HTTP 200
 * and an `errors` array; a 429 carries Retry-After.
 */
const API = 'https://api.monday.com/v2';
export const MONDAY_API_VERSION = '2026-10';
/** items_page and next_items_page return at most 500 items; cursors live 60 minutes. */
const PAGE = 500;
const MAX_PAGES = 4;
/** items(ids:) takes at most 100 ids. */
const IDS_PER_CALL = 100;
/** A long text column holds up to 2,000 characters. */
const LONG_TEXT_MAX = 2000;

const ITEM_FIELDS = `id name url state updated_at group { id title } parent_item { id } subitems { id }
  column_values { id type text value
    ... on StatusValue { label is_done }
    ... on PeopleValue { persons_and_teams { id kind } }
    ... on LinkValue { url } }`;

interface MondayColumn {
  id: string;
  title?: string;
  type: string;
  settings?: unknown;
}

interface ColumnValue {
  id: string;
  type: string;
  text?: string | null;
  value?: string | null;
  label?: string | null;
  is_done?: boolean | null;
  persons_and_teams?: { id: string; kind: string }[] | null;
  url?: string | null;
}

interface MondayItem {
  id: string;
  name: string;
  url?: string;
  state?: string;
  group?: { id: string; title: string } | null;
  parent_item?: { id: string } | null;
  subitems?: { id: string }[] | null;
  column_values?: ColumnValue[];
  board?: { id: string; columns?: MondayColumn[] } | null;
}

interface MondayUser {
  id: string;
  name?: string;
  email?: string;
}

interface StatusLabel {
  id?: number | string;
  label: string;
  is_done?: boolean;
  index?: number;
}

/**
 * monday.com: one board's items, the labels of its Status column as the states (labels marked done are finished),
 * its People column as the assignee and subitems as the child tasks. Sprints of monday dev have no documented GraphQL
 * API, so the sprint view is empty.
 */
export class MondayTracker implements Tracker {
  readonly kind = 'monday' as const;
  private readonly refs: RemoteRefs;
  private board?: Promise<{ id: string; columns: MondayColumn[]; people: MondayUser[] }>;

  constructor(private readonly area: TrackerArea) {
    this.refs = new RemoteRefs(`monday:${area.project.trim()}`);
  }

  private get boardId(): string {
    return this.area.project.trim();
  }

  private async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const r = await requestJson<{ data?: T; errors?: { message: string }[]; error_message?: string }>(
      'monday.com',
      API,
      { Authorization: requireToken('monday', 'monday.com'), 'API-Version': MONDAY_API_VERSION },
      { method: 'POST', body: { query, variables }, retryOn429MaxMs: 60_000 },
    );
    if (r.errors?.length || r.error_message || !r.data) {
      throw new Error(`monday.com: ${r.errors?.map((e) => e.message).join('; ') || r.error_message || 'no data'}`);
    }
    return r.data;
  }

  private boardInfo(): Promise<{ id: string; columns: MondayColumn[]; people: MondayUser[] }> {
    this.board ??= this.gql<{ boards: { id: string; columns: MondayColumn[]; owners?: MondayUser[]; subscribers?: MondayUser[] }[] }>(
      'query($ids: [ID!]) { boards(ids: $ids) { id columns { id title type settings } owners { id name email } subscribers { id name email } } }',
      { ids: [this.boardId] },
    ).then((r) => {
      const b = r.boards[0];
      if (!b) {
        throw new Error(`monday.com has no board ${this.boardId} for this token`);
      }
      const people = new Map<string, MondayUser>();
      [...(b.owners ?? []), ...(b.subscribers ?? [])].forEach((u) => people.set(u.id, u));
      return { id: b.id, columns: b.columns, people: [...people.values()] };
    });
    this.board.catch(() => (this.board = undefined));
    return this.board;
  }

  async load(view: WorkItemViewKind = 'sprint'): Promise<BoardLoad> {
    if (view === 'sprint') {
      return { view, iterations: [], items: [] };
    }
    const info = await this.boardInfo();
    const statusCol = this.statusColumn(info.columns)?.id;
    const top = (await this.boardItems()).filter((i) => !this.isDone(i, statusCol));
    const subIds = [...new Set(top.flatMap((i) => i.subitems?.map((s) => s.id) ?? []))];
    const subs = (await this.byIds(subIds)).filter((s) => !this.isDone(s, this.statusColumn(s.board?.columns ?? [])?.id));
    let items = [...top, ...subs].map((i, rank) => this.toItem(i, info, rank));
    if (this.area.workItemTypes.length) {
      items = keepTypes(items, this.area.workItemTypes);
    }
    return { view, iterations: [], items };
  }

  async item(id: number): Promise<WorkItem | undefined> {
    return (await this.items([id]))[0];
  }

  async items(ids: number[]): Promise<WorkItem[]> {
    const info = await this.boardInfo();
    const found = await this.byIds(this.refs.remotes(ids));
    const byId = new Map(found.map((i) => [this.refs.local(i.id), this.toItem(i, info)]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  async children(id: number): Promise<WorkItem[]> {
    const info = await this.boardInfo();
    const [parent] = await this.byIds([this.refs.remote(id)]);
    return (await this.byIds(parent?.subitems?.map((s) => s.id) ?? [])).map((i, rank) => this.toItem(i, info, rank));
  }

  /** Labels of the Status column: of the board for its items, of the subitems board for a Task. */
  async states(type: string): Promise<WorkItemState[]> {
    let columns = (await this.boardInfo()).columns;
    if (type.toLowerCase() === 'task') {
      const sub = (await this.boardItems(1)).find((i) => i.subitems?.length)?.subitems?.[0];
      const [item] = sub ? await this.byIds([sub.id]) : [];
      columns = item?.board?.columns ?? [];
    }
    return statusLabels(this.statusColumn(columns)).map((l) => ({ name: l.label, category: l.is_done ? 'Completed' : categoryOf(l.label) }));
  }

  async update(id: number, fields: FieldUpdate): Promise<WorkItem | undefined> {
    const [item] = await this.byIds([this.refs.remote(id)]);
    if (!item?.board) {
      throw new Error(`monday.com item ${id} was not found`);
    }
    const columns = item.board.columns ?? [];
    const values: Record<string, unknown> = {};
    if (fields.title) {
      values.name = fields.title.slice(0, 255);
    }
    if (fields.state) {
      const col = this.statusColumn(columns);
      const label = statusLabels(col).find((l) => l.label.toLowerCase() === fields.state!.toLowerCase());
      if (!col || !label) {
        throw new Error(`The monday.com board has no status "${fields.state}"`);
      }
      values[col.id] = { label: label.label };
    }
    if (fields.assignee !== undefined) {
      const col = columns.find((c) => c.type === 'people');
      if (!col) {
        throw new Error('The monday.com board has no People column to assign the item with');
      }
      // "Updating a people column replaces all currently assigned people."
      values[col.id] = fields.assignee ? { personsAndTeams: [{ id: Number(await this.userId(fields.assignee)), kind: 'person' }] } : null;
    }
    if (fields.description !== undefined) {
      const col = columns.find((c) => c.type === 'long_text');
      if (col) {
        values[col.id] = fields.description ? { text: htmlToText(fields.description).slice(0, LONG_TEXT_MAX) } : null;
      }
    }
    if (Object.keys(values).length) {
      await this.gql(
        'mutation($item: ID!, $board: ID!, $values: JSON!) { change_multiple_column_values(item_id: $item, board_id: $board, column_values: $values) { id } }',
        {
          item: item.id,
          board: item.board.id,
          values: JSON.stringify(values),
        },
      );
    }
    return this.item(id);
  }

  async createChild(parent: WorkItem, _type: string, fields: FieldUpdate): Promise<number> {
    const r = await this.gql<{ create_subitem: { id: string } }>(
      'mutation($parent: ID!, $name: String!) { create_subitem(parent_item_id: $parent, item_name: $name) { id } }',
      {
        parent: this.refs.remote(parent.id),
        name: (fields.title ?? '').slice(0, 255) || 'Task',
      },
    );
    const id = this.refs.local(r.create_subitem.id);
    // The subitem's columns live on the subitems board: set them once the subitem exists.
    const { title: _title, ...rest } = fields;
    if (Object.values(rest).some((v) => v !== undefined)) {
      await this.update(id, rest);
    }
    return id;
  }

  async comments(id: number): Promise<string[]> {
    return (await this.updatesOf(this.refs.remote(id))).map((u) => u.text_body ?? '').filter(Boolean);
  }

  async addComment(id: number, html: string): Promise<void> {
    await this.gql('mutation($item: ID!, $body: String!) { create_update(item_id: $item, body: $body) { id } }', {
      item: this.refs.remote(id),
      body: htmlToText(html),
    });
  }

  /** URLs of the item's Link columns, and those written in its updates. */
  async links(id: number): Promise<ArtifactLink[]> {
    const remote = this.refs.remote(id);
    const [[item], updates] = await Promise.all([this.byIds([remote]), this.updatesOf(remote)]);
    const fromColumns = (item?.column_values ?? []).filter((v) => v.type === 'link' && v.url).map((v) => v.url!);
    return [...new Set([...fromColumns, ...urlsIn(updates.map((u) => u.text_body ?? '').join('\n'))])].map((url) => ({ kind: linkKindOf(url), url }));
  }

  /** Posted as an update: a Link column holds a single URL, which a second link would overwrite. */
  async addLink(id: number, url: string, comment: string): Promise<boolean> {
    if ((await this.links(id)).some((l) => sameUrl(l.url, url))) {
      return false;
    }
    await this.gql('mutation($item: ID!, $body: String!) { create_update(item_id: $item, body: $body) { id } }', {
      item: this.refs.remote(id),
      body: comment ? `${comment}: ${url}` : url,
    });
    return true;
  }

  /** Owners and subscribers of the board. */
  async teamMembers(): Promise<TeamMember[]> {
    return (await this.boardInfo()).people
      .filter((u) => u.email)
      .map(person)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async me(): Promise<TeamMember | undefined> {
    const r = await this.gql<{ me?: MondayUser | null }>('query { me { id name email } }');
    return r.me ? person(r.me) : undefined;
  }

  async findItems(text: string, limit = 20): Promise<WorkItem[]> {
    const q = text.trim();
    if (!q) {
      return [];
    }
    const info = await this.boardInfo();
    const r = await this.gql<{ boards: { items_page: { items: MondayItem[] } }[] }>(
      `query($ids: [ID!], $limit: Int!, $q: ItemsQuery) { boards(ids: $ids) { items_page(limit: $limit, query_params: $q) { items { ${ITEM_FIELDS} } } } }`,
      { ids: [this.boardId], limit: Math.min(Math.max(limit, 1), PAGE), q: { rules: [{ column_id: 'name', compare_value: [q], operator: 'contains_text' }] } },
    );
    return (r.boards[0]?.items_page.items ?? []).map((i, rank) => this.toItem(i, info, rank));
  }

  /** The Status column named in the board settings, else the first one. */
  private statusColumn(columns: MondayColumn[]): MondayColumn | undefined {
    const wanted = this.area.team.trim();
    return (wanted ? columns.find((c) => c.id === wanted && c.type === 'status') : undefined) ?? columns.find((c) => c.type === 'status');
  }

  private isDone(i: MondayItem, statusCol?: string): boolean {
    return !!i.column_values?.find((v) => v.type === 'status' && (!statusCol || v.id === statusCol))?.is_done;
  }

  /** Active items of the board, following the cursor. */
  private async boardItems(maxPages = MAX_PAGES): Promise<MondayItem[]> {
    const first = await this.gql<{ boards: { items_page: { cursor?: string | null; items: MondayItem[] } }[] }>(
      `query($ids: [ID!], $limit: Int!) { boards(ids: $ids) { items_page(limit: $limit) { cursor items { ${ITEM_FIELDS} } } } }`,
      { ids: [this.boardId], limit: PAGE },
    );
    const page = first.boards[0]?.items_page;
    const items = [...(page?.items ?? [])];
    let cursor = page?.cursor ?? undefined;
    for (let n = 1; n < maxPages && cursor; n++) {
      const next = await this.gql<{ next_items_page: { cursor?: string | null; items: MondayItem[] } }>(
        `query($cursor: String!, $limit: Int!) { next_items_page(cursor: $cursor, limit: $limit) { cursor items { ${ITEM_FIELDS} } } }`,
        { cursor, limit: PAGE },
      );
      items.push(...next.next_items_page.items);
      cursor = next.next_items_page.cursor ?? undefined;
    }
    return items;
  }

  /** Items by id with their board's columns, 100 ids a call. */
  private async byIds(ids: string[]): Promise<MondayItem[]> {
    const found: MondayItem[] = [];
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += IDS_PER_CALL) {
      const r = await this.gql<{ items: MondayItem[] }>(
        `query($ids: [ID!], $limit: Int) { items(ids: $ids, limit: $limit) { ${ITEM_FIELDS} board { id columns { id title type settings } } } }`,
        { ids: unique.slice(i, i + IDS_PER_CALL), limit: IDS_PER_CALL },
      );
      found.push(...r.items);
    }
    return found;
  }

  private async updatesOf(remote: string): Promise<{ text_body?: string; created_at?: string }[]> {
    const r = await this.gql<{ items: { updates?: { text_body?: string; created_at?: string }[] }[] }>(
      'query($ids: [ID!]) { items(ids: $ids) { updates { text_body created_at } } }',
      {
        ids: [remote],
      },
    );
    return [...(r.items[0]?.updates ?? [])].sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''));
  }

  private async userId(who: string): Promise<string> {
    const w = who.trim().toLowerCase();
    const known = (await this.boardInfo()).people.find((u) => u.email?.toLowerCase() === w || u.id === who.trim() || u.name?.toLowerCase() === w);
    if (known) {
      return known.id;
    }
    if (w.includes('@')) {
      const r = await this.gql<{ users: MondayUser[] }>('query($emails: [String!]) { users(emails: $emails) { id name email } }', { emails: [who.trim()] });
      if (r.users[0]) {
        return r.users[0].id;
      }
    }
    throw new Error(`monday.com has no user ${who}`);
  }

  private toItem(i: MondayItem, info: { columns: MondayColumn[]; people: MondayUser[] }, rank?: number): WorkItem {
    const ownColumns = i.board?.columns ?? info.columns;
    const statusCol = this.statusColumn(ownColumns)?.id;
    const status = i.column_values?.find((v) => v.type === 'status' && (!statusCol || v.id === statusCol));
    const personId = i.column_values?.find((v) => v.type === 'people')?.persons_and_teams?.find((p) => p.kind === 'person')?.id;
    const assignee = personId ? info.people.find((u) => u.id === String(personId)) : undefined;
    const peopleText = i.column_values?.find((v) => v.type === 'people')?.text;
    const description = i.column_values?.find((v) => v.type === 'long_text')?.text;
    const state = status?.label ?? status?.text ?? '';
    return {
      id: this.refs.local(i.id),
      type: typeFromLabels(!!i.parent_item, []),
      title: i.name,
      state,
      stateCategory: status?.is_done ? 'Completed' : state ? categoryOf(state) : undefined,
      parentId: i.parent_item ? this.refs.local(i.parent_item.id) : undefined,
      areaPath: i.group?.title,
      description: description || undefined,
      assignedTo: assignee ? { name: assignee.name ?? assignee.email ?? assignee.id, email: assignee.email } : peopleText ? { name: peopleText } : undefined,
      rank,
      url: i.url ?? '',
      source: 'backlog',
    };
  }
}

/** Labels of a Status column, from its `settings` (JSON; settings_str is deprecated since 2025-10). */
export function statusLabels(col?: MondayColumn): StatusLabel[] {
  if (!col) {
    return [];
  }
  let settings: unknown = col.settings;
  if (typeof settings === 'string') {
    try {
      settings = JSON.parse(settings);
    } catch {
      return [];
    }
  }
  const labels = (settings as { labels?: unknown } | undefined)?.labels;
  if (!Array.isArray(labels)) {
    return [];
  }
  return labels
    .filter((l): l is StatusLabel => !!l && typeof (l as StatusLabel).label === 'string' && (l as StatusLabel).label.trim() !== '')
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

function person(u: MondayUser): TeamMember {
  return { name: u.name || u.email || u.id, email: u.email ?? '', id: u.id };
}
