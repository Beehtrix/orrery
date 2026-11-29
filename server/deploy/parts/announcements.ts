import { announce } from '../../chat.js';
import { errorMessage } from '../../util.js';
import { DeployService } from "../service.js";
import { ANNOUNCE_DELAY_MS, Announcement, Deployment, Person, announcementPeople, clean, releaseMessage } from "../service.js";

/** The stored announcement, or a draft (with e-mails looked up so people can be tagged). */
export async function draft(self: DeployService, d: Deployment): Promise<Announcement> {
    if (d.announcement) {
      return d.announcement;
    }
    return { status: 'held', ...releaseMessage(d, await self.resolvePeople(d)) };
  }

export async function resolvePeople(self: DeployService, d: Deployment): Promise<Person[]> {
    const client = self.client();
    return Promise.all(announcementPeople(d.pr).map(async (p) => ({ name: p.name, email: p.email ?? (await client.emailOf(p.name)) })));
  }

/** Edits the message; any edit stops the countdown so nothing is sent half-written. */
export async function holdAnnouncement(self: DeployService, id: string, edit: { title?: string; text?: string }): Promise<Deployment> {
    const d = self.getOrThrow(id);
    const a = await self.draft(d);
    if (a.status === 'sent') {
      throw new Error('The announcement was already sent.');
    }
    d.announcement = { ...a, status: 'held', sendAt: undefined, title: clean(edit.title, a.title, 200), text: clean(edit.text, a.text, 4000) };
    return self.save(d);
  }

export function skipAnnouncement(self: DeployService, id: string): Deployment {
    const d = self.getOrThrow(id);
    if (d.announcement?.status === 'sent') {
      throw new Error('The announcement was already sent.');
    }
    d.announcement = { ...(d.announcement ?? { ...releaseMessage(d) }), status: 'skipped', sendAt: undefined };
    self.log(d, 'Release announcement not sent.');
    return self.save(d);
  }

export async function sendAnnouncement(self: DeployService, id: string, edit: { title?: string; text?: string } = {}): Promise<Deployment> {
    const d = self.getOrThrow(id);
    const a = await self.draft(d);
    const title = clean(edit.title, a.title, 200);
    const text = clean(edit.text, a.text, 4000);
    try {
      const { posted, failed } = await announce({ title, body: text, url: d.pr?.url, linkTitle: 'Open pull request', people: a.people });
      d.announcement = { ...a, title, text, status: 'sent', sendAt: undefined, sentAt: Date.now(), error: undefined };
      self.log(d, `Posted the announcement to ${posted.join(', ')}.`);
      for (const f of failed) {
        self.log(d, `Could not post to ${f.channel}: ${f.error}`, 'warn');
      }
    } catch (e) {
      d.announcement = { ...a, title, text, status: 'failed', sendAt: undefined, error: errorMessage(e) };
      self.log(d, `Could not post the announcement: ${errorMessage(e)}`, 'error');
    }
    return self.save(d);
  }

/** Drafts the announcement once the PR lists its contributors, and sends it after a short countdown. */
export async function prepareAnnouncement(self: DeployService, d: Deployment): Promise<void> {
    d.announcement = { status: 'pending', ...releaseMessage(d, await self.resolvePeople(d)), sendAt: Date.now() + ANNOUNCE_DELAY_MS };
    self.log(d, 'Release announcement ready; it is sent in 10 seconds unless you edit or cancel it.');
    self.notify(d, 'deployment', '- release PR is open', 'The release announcement goes out in 10 seconds.');
    setTimeout(() => void self.sendDue(d.id), ANNOUNCE_DELAY_MS + 200).unref();
  }

export async function sendDue(self: DeployService, id: string): Promise<void> {
    const d = self.get(id);
    if (d?.announcement?.status === 'pending' && (d.announcement.sendAt ?? 0) <= Date.now()) {
      await self.sendAnnouncement(id);
    }
  }
