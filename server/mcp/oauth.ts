import { randomBytes } from 'node:crypto';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { config } from '../config.js';
import { secrets } from '../settings.js';

interface Saved {
  tokens?: OAuthTokens;
  client?: OAuthClientInformationMixed;
  verifier?: string;
  redirect?: string;
}

const key = (server: string): string => `mcp-oauth:${server}`;

function load(server: string): Saved {
  try {
    return JSON.parse(secrets.get(key(server)) ?? '{}') as Saved;
  } catch {
    return {};
  }
}

function patch(server: string, value: Partial<Saved>): void {
  secrets.set(key(server), JSON.stringify({ ...load(server), ...value }));
}

export const redirectUrl = (): string => `${config.publicUrl}/oauth/callback`;

/** state -> server name for sign-ins in progress. */
export const pendingStates = new Map<string, string>();

/** OAuth client for one remote MCP server; tokens and the client registration live in the vault. */
export class StoredOAuthProvider implements OAuthClientProvider {
  authorizationUrl?: string;
  private readonly stateValue = randomBytes(16).toString('hex');

  constructor(private readonly server: string) {
    // A registration made for another redirect URI (PUBLIC_URL changed) cannot be reused.
    const saved = load(server);
    if (saved.redirect && saved.redirect !== redirectUrl()) {
      secrets.set(key(server), JSON.stringify({}));
    }
  }

  get redirectUrl(): string {
    return redirectUrl();
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Orrery',
      redirect_uris: [redirectUrl()],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  state(): string {
    pendingStates.set(this.stateValue, this.server);
    return this.stateValue;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return load(this.server).client;
  }

  saveClientInformation(client: OAuthClientInformationMixed): void {
    patch(this.server, { client, redirect: redirectUrl() });
  }

  tokens(): OAuthTokens | undefined {
    return load(this.server).tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    patch(this.server, { tokens });
  }

  redirectToAuthorization(url: URL): void {
    this.authorizationUrl = url.toString();
  }

  saveCodeVerifier(verifier: string): void {
    patch(this.server, { verifier });
  }

  codeVerifier(): string {
    return load(this.server).verifier ?? '';
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier'): void {
    const saved = load(this.server);
    if (scope === 'all') {
      secrets.set(key(this.server), JSON.stringify({}));
    } else if (scope === 'tokens') {
      patch(this.server, { ...saved, tokens: undefined });
    } else if (scope === 'client') {
      patch(this.server, { ...saved, client: undefined });
    } else {
      patch(this.server, { ...saved, verifier: undefined });
    }
  }
}

export function hasOAuthTokens(server: string): boolean {
  return load(server).tokens !== undefined;
}

export function forgetOAuth(server: string): void {
  secrets.set(key(server), undefined);
}
