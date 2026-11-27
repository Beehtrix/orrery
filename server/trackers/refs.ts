import { one, run } from '../db.js';

/**
 * Local numbers for trackers whose ids are strings: Trello card ids, ClickUp task ids, Asana gids and monday item ids
 * (all documented as strings, to treat as opaque). The app addresses work items by number everywhere, so each remote id
 * gets a stable number the first time it is seen; the tracker's own reference stays in `WorkItem.key` and `url`.
 */
export class RemoteRefs {
  constructor(private readonly board: string) {}

  /** The local number of a remote id, assigned on first sight. */
  local(remote: string): number {
    const found = one<{ id: number }>('SELECT id FROM tracker_refs WHERE board = ? AND remote = ?', this.board, remote);
    if (found) {
      return found.id;
    }
    run('INSERT OR IGNORE INTO tracker_refs (board, remote) VALUES (?, ?)', this.board, remote);
    return one<{ id: number }>('SELECT id FROM tracker_refs WHERE board = ? AND remote = ?', this.board, remote)!.id;
  }

  /** The remote id of a local number; throws for a number this board never gave out. */
  remote(local: number): string {
    const found = one<{ remote: string }>('SELECT remote FROM tracker_refs WHERE board = ? AND id = ?', this.board, local);
    if (!found) {
      throw new Error(`Work item ${local} is not known on this board; reload the board first.`);
    }
    return found.remote;
  }

  /** Remote ids of the numbers this board knows, skipping the others. */
  remotes(locals: number[]): string[] {
    return locals.flatMap((l) => {
      const found = one<{ remote: string }>('SELECT remote FROM tracker_refs WHERE board = ? AND id = ?', this.board, l);
      return found ? [found.remote] : [];
    });
  }
}
