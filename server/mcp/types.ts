export type McpTransport = 'stdio' | 'http' | 'sse';
export type EnvTag = 'none' | 'local' | 'dev' | 'stg' | 'prd';
export type McpState = 'disabled' | 'connecting' | 'connected' | 'needs-auth' | 'failed';

export interface McpServerConfig {
  name: string;
  title?: string;
  description?: string;
  catalogId?: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  /** Values may contain ${env:X}, ${userHome}, ${data}, ${builtin:name} and ${signin:windows.user|password|domain|realm}. */
  env: Record<string, string>;
  headers: Record<string, string>;
  envTag: EnvTag;
  /** Hide and block tools that can change data (and non read-only SQL). */
  readOnly: boolean;
  /** Always allowed even when read-only (exact tool names). */
  toolAllow: string[];
  /** Never exposed (exact tool names). */
  toolDeny: string[];
  /** Remote servers: sign in with OAuth when the server asks for it. */
  oauth: boolean;
  /** Remote GitHub servers: send the GitHub sign-in token. */
  useGithubAuth?: boolean;
  enabled: boolean;
  timeoutSec?: number;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

export interface McpStatus {
  name: string;
  title?: string;
  transport: McpTransport;
  envTag: EnvTag;
  readOnly: boolean;
  enabled: boolean;
  state: McpState;
  error?: string;
  toolCount: number;
  hiddenToolCount: number;
  connectedAt?: number;
  catalogId?: string;
}
