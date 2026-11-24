import { randomBytes, timingSafeEqual } from 'node:crypto';

export interface RunGrant {
  runId: string;
  /** Gateway servers this run may use; '*' for all enabled servers. */
  servers: string[] | '*';
}

const grants = new Map<string, RunGrant>();

/** Issues the bearer token a Copilot CLI session uses to reach the gateway and the bridge. */
export function issueToken(grant: RunGrant): string {
  const token = randomBytes(24).toString('hex');
  grants.set(token, grant);
  return token;
}

export function revokeRunTokens(runId: string): void {
  for (const [token, grant] of grants) {
    if (grant.runId === runId) {
      grants.delete(token);
    }
  }
}

export function verifyToken(header: string | undefined): RunGrant | undefined {
  const token = /^Bearer\s+([0-9a-f]{48})$/i.exec(header ?? '')?.[1];
  if (!token) {
    return undefined;
  }
  for (const [candidate, grant] of grants) {
    if (candidate.length === token.length && timingSafeEqual(Buffer.from(candidate), Buffer.from(token))) {
      return grant;
    }
  }
  return undefined;
}

export function grantAllows(grant: RunGrant, server: string): boolean {
  return grant.servers === '*' || grant.servers.includes(server);
}
