import { categoryOf, htmlToText, linkKindOf, requestJson, sameUrl } from './common.js';
import { requireToken, trackerAccount } from './credentials.js';
import { RemoteRefs } from './refs.js';
import type { ArtifactLink, BoardLoad, FieldUpdate, TeamMember, Tracker, TrackerArea, WorkItem, WorkItemState, WorkItemViewKind } from './types.js';

/**
 * Trello REST API (https://developer.atlassian.com/cloud/trello/rest/). Every call is made with the API key and the
 * token in the documented header `Authorization: OAuth oauth_consumer_key="{key}", oauth_token="{token}"`.
 */
const API = 'https://api.trello.com/1';
/** Per token Trello allows 100 requests in 10 seconds; a 429 says which limit was hit, without a documented Retry-After. */
const CARD_FIELDS = 'id,idShort,shortLink,shortUrl,url,name,desc,idList,idMembers,pos,labels,closed,dateLastActivity';

interface TrelloList {
  id: string;
  name: string;
  pos: number;
  closed?: boolean;
}

interface TrelloCard {
  id: string;
  idShort?: number;
  shortLink?: string;
  shortUrl?: string;
  url: string;
  name: string;
  desc?: string;
  idList: string;
  idMembers?: string[];
  pos?: number;
  labels?: { name?: string }[];
  closed?: boolean;
}

interface TrelloMember {
  id: string;
  fullName?: string;
  username?: string;
}

interface TrelloAction {
  type: string;
  date: string;
  data?: { text?: string };
}

/**
 * Trello: the board's open lists are the states, its open cards the backlog. Trello documents no sprints and no cards
 * under cards, so the sprint view is empty and every card is a task of its own, worked on directly. A member's email is only readable for
 * the token's own user, so people are addressed by their Trello username.
 */
export class TrelloTracker implements Tracker {
  readonly kind = 'trello' as const;
  private readonly refs: RemoteRefs;
  private board?: Promise<{ id: string; lists: TrelloList[]; members: TrelloMember[] }>;

  constructor(private readonly area: TrackerArea) {
    this.refs = new RemoteRefs(`trello:${area.project.trim()}`);
  }

  private headers(): Record<string, string> {
    const key = trackerAccount('trello').trim();
    if (!key) {
      throw new Error('No Trello API key: add it in Settings > Work tracking.');
    }
    return { Authorization: `OAuth oauth_consumer_key="${key}", oauth_token="${requireToken('trello', 'Trello')}"` };
  }

  private call<T>(path: string, params: Record<string, string> = {}, method = 'GET'): Promise<T> {
    const q = new URLSearchParams(params).toString();
    return requestJson<T>('Trello', `${API}${path}${q ? `?${q}` : ''}`, this.headers(), { method });
  }

  /** The board (its id or short link), its open lists in board order and its members. */
  private boardInfo(): Promise<{ id: string; lists: TrelloList[]; members: TrelloMember[] }> {
    const ref = encodeURIComponent(this.area.project.trim());
    this.board ??= (async () => {
      const [board, lists, members] = await Promise.all([
        this.call<{ id: string }>(`/boards/${ref}`, { fields: 'id,name' }),
        this.call<TrelloList[]>(`/boards/${ref}/lists`, { filter: 'open', fields: 'id,name,pos,closed' }),
        this.call<TrelloMember[]>(`/boards/${ref}/members`, { fields: 'id,fullName,username' }),
      ]);
      return { id: board.id, lists: [...lists].sort((a, b) => a.pos - b.pos), members };
    })();
    this.board.catch(() => (this.board = undefined));
    return this.board;
  }

  async load(view: WorkItemViewKind = 'sprint'): Promise<BoardLoad> {
    if (view === 'sprint') {
      return { view, iterations: [], items: [] };
    }
    const info = await this.boardInfo();
    const cards = await this.call<TrelloCard[]>(`/boards/${encodeURIComponent(info.id)}/cards/open`, { fields: CARD_FIELDS });
    const open = new Set(info.lists.filter((l) => !isFinished(l.name)).map((l) => l.id));
    const items = this.ordered(
      cards.filter((c) => !c.closed && open.has(c.idList)),
      info,
    );
    return { view, iterations: [], items };
  }

  async item(id: number): Promise<WorkItem | undefined> {
    return (await this.items([id]))[0];
  }

  async items(ids: number[]): Promise<WorkItem[]> {
    const info = await this.boardInfo();
    const cards = await Promise.all(
      this.refs.remotes(ids).map((r) => this.call<TrelloCard>(`/cards/${encodeURIComponent(r)}`, { fields: CARD_FIELDS }).catch(() => undefined)),
    );
    const byId = new Map(
      this.ordered(
        cards.filter((c): c is TrelloCard => !!c),
        info,
      ).map((w) => [w.id, w]),
    );
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  async children(): Promise<WorkItem[]> {
    return [];
  }

  async states(): Promise<WorkItemState[]> {
    return (await this.boardInfo()).lists.map((l) => ({ name: l.name, category: categoryOf(l.name) }));
  }

  async update(id: number, fields: FieldUpdate): Promise<WorkItem | undefined> {
    const card = encodeURIComponent(this.refs.remote(id));
    const info = await this.boardInfo();
    const params: Record<string, string> = {};
    if (fields.state) {
      const list = info.lists.find((l) => l.name.toLowerCase() === fields.state!.toLowerCase());
      if (!list) {
        throw new Error(`The Trello board has no open list "${fields.state}"`);
      }
      params.idList = list.id;
    }
    if (fields.title) {
      params.name = fields.title;
    }
    if (fields.description !== undefined) {
      params.desc = htmlToText(fields.description).slice(0, 16384);
    }
    if (Object.keys(params).length) {
      await this.call(`/cards/${card}`, params, 'PUT');
    }
    if (fields.assignee !== undefined) {
      const current = (await this.call<TrelloCard>(`/cards/${card}`, { fields: 'idMembers' })).idMembers ?? [];
      const target = fields.assignee ? this.memberId(info.members, fields.assignee) : undefined;
      for (const m of current.filter((m) => m !== target)) {
        await this.call(`/cards/${card}/idMembers/${encodeURIComponent(m)}`, {}, 'DELETE');
      }
      if (target && !current.includes(target)) {
        await this.call(`/cards/${card}/idMembers`, { value: target }, 'POST');
      }
    }
    return this.item(id);
  }

  async createChild(): Promise<number> {
    throw new Error('Trello cards have no cards under them, so this item cannot be split into tasks.');
  }

  async comments(id: number): Promise<string[]> {
    const actions = await this.call<TrelloAction[]>(`/cards/${encodeURIComponent(this.refs.remote(id))}/actions`, { filter: 'commentCard' });
    return actions
      .filter((a) => a.type === 'commentCard' && a.data?.text)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((a) => a.data!.text!);
  }

  async addComment(id: number, html: string): Promise<void> {
    await this.call(`/cards/${encodeURIComponent(this.refs.remote(id))}/actions/comments`, { text: htmlToText(html) }, 'POST');
  }

  async links(id: number): Promise<ArtifactLink[]> {
    const attachments = await this.call<{ url?: string; name?: string }[]>(`/cards/${encodeURIComponent(this.refs.remote(id))}/attachments`, {
      fields: 'url,name',
    });
    return attachments.filter((a) => a.url).map((a) => ({ kind: linkKindOf(a.url!), url: a.url! }));
  }

  async addLink(id: number, url: string, comment: string): Promise<boolean> {
    if ((await this.links(id)).some((l) => sameUrl(l.url, url))) {
      return false;
    }
    await this.call(`/cards/${encodeURIComponent(this.refs.remote(id))}/attachments`, { url, name: (comment || url).slice(0, 256) }, 'POST');
    return true;
  }

  async teamMembers(): Promise<TeamMember[]> {
    return (await this.boardInfo()).members
      .filter((m) => m.username)
      .map((m) => member(m))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async me(): Promise<TeamMember | undefined> {
    const m = await this.call<TrelloMember>('/members/me', { fields: 'id,fullName,username' });
    return m?.username ? member(m) : undefined;
  }

  async findItems(text: string, limit = 20): Promise<WorkItem[]> {
    const info = await this.boardInfo();
    const q = text.trim();
    if (!q) {
      return [];
    }
    const r = await this.call<{ cards?: TrelloCard[] }>('/search', {
      query: q,
      idBoards: info.id,
      modelTypes: 'cards',
      card_fields: CARD_FIELDS,
      cards_limit: String(Math.min(Math.max(limit, 1), 1000)),
      partial: 'true',
    });
    return this.ordered(r.cards ?? [], info).slice(0, limit);
  }

  /** A member by Trello username, id or full name, as the people picker and "assign to me" send it. */
  private memberId(members: TrelloMember[], who: string): string {
    const w = who.trim().toLowerCase().replace(/^@/, '');
    const m = members.find((x) => x.username?.toLowerCase() === w || x.id === who.trim() || x.fullName?.toLowerCase() === w);
    if (!m) {
      throw new Error(`${who} is not a member of the Trello board`);
    }
    return m.id;
  }

  /** Cards in board order: by list, then by position in the list. */
  private ordered(cards: TrelloCard[], info: { lists: TrelloList[]; members: TrelloMember[] }): WorkItem[] {
    const listIndex = new Map(info.lists.map((l, i) => [l.id, i]));
    const sorted = [...cards].sort((a, b) => (listIndex.get(a.idList) ?? 1e6) - (listIndex.get(b.idList) ?? 1e6) || (a.pos ?? 0) - (b.pos ?? 0));
    return sorted.map((c, i) => this.toItem(c, info, i));
  }

  private toItem(c: TrelloCard, info: { lists: TrelloList[]; members: TrelloMember[] }, rank: number): WorkItem {
    const list = info.lists.find((l) => l.id === c.idList);
    const assignee = info.members.find((m) => m.id === c.idMembers?.[0]);
    return {
      id: this.refs.local(c.id),
      key: c.shortLink,
      // Trello has no cards under cards: each card is the unit of work.
      type: 'Task',
      title: c.name,
      state: list?.name ?? '',
      stateCategory: list ? categoryOf(list.name) : undefined,
      description: c.desc || undefined,
      assignedTo: assignee ? { name: assignee.fullName || assignee.username || assignee.id, email: assignee.username } : undefined,
      rank,
      url: c.shortUrl || c.url,
      source: 'backlog',
    };
  }
}

function member(m: TrelloMember): TeamMember {
  return { name: m.fullName || m.username || m.id, email: m.username ?? '', id: m.id };
}

/** Lists that hold finished cards are left out of the backlog. */
function isFinished(listName: string): boolean {
  const c = categoryOf(listName);
  return c === 'Completed' || c === 'Removed';
}
