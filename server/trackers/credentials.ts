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

/** Jira Cloud signs in with email + API token; Jira Data Center with a personal access token only. */
export function jiraEmail(): string {
  return settings.get<string>('tracker.jira.email', '');
}
