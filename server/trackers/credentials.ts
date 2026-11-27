import { secrets, settings } from '../settings.js';
import { githubToken } from '../signin/signin.js';
import type { TrackerKind } from './types.js';

/** Secret holding the token of a tracker (PAT, API token or API key). */
export const trackerTokenKey = (kind: TrackerKind): string => `tracker.${kind}.token`;

export function trackerToken(kind: TrackerKind): string | undefined {
  return secrets.get(trackerTokenKey(kind)) ?? (kind === 'github' ? githubToken() : undefined);
}

export function requireToken(kind: TrackerKind, label: string): string {
  const token = trackerToken(kind);
  if (!token) {
    throw new Error(`No ${label} token: add it in Settings > Work tracking.`);
  }

  return token;
}

/**
 * Setting holding the account of a tracker that signs in with two values: the Jira Cloud account email (with the API
 * token), the Trello API key (with the token). Jira kept its key from before other trackers had one.
 */
export const trackerAccountKey = (kind: TrackerKind): string => (kind === 'jira' ? 'tracker.jira.email' : `tracker.${kind}.account`);

export function trackerAccount(kind: TrackerKind): string {
  return settings.get<string>(trackerAccountKey(kind), '');
}

/** Jira Cloud signs in with email + API token; Jira Data Center with a personal access token only. */
export function jiraEmail(): string {
  return trackerAccount('jira');
}
