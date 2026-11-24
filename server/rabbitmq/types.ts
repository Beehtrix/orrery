export interface RabbitConnection {
  id: string;
  name: string;
  host: string;
  mgmtPort: number;
  amqpPort: number;
  username: string;
  tls: boolean;
  /** Shell commands that open the tunnel (the last one stays in the foreground, e.g. kubectl port-forward). */
  forward: { enabled: boolean; commands: string };
}

export type ConnectionState = 'stopped' | 'starting' | 'running' | 'failed';

export interface ManagementBinding {
  source: string;
  routing_key: string;
  arguments?: Record<string, unknown>;
}

export interface TapBinding {
  exchange: string;
  routingKey: string;
  args: Record<string, unknown>;
}

export interface QueueInfo {
  name: string;
  vhost: string;
  messages?: number;
  consumers?: number;
  state?: string;
}

export interface ExchangeInfo {
  name: string;
  vhost: string;
  type: string;
  durable?: boolean;
  auto_delete?: boolean;
}

export interface PeekedMessage {
  exchange: string;
  routing_key: string;
  redelivered: boolean;
  properties: Record<string, unknown> & { headers?: Record<string, unknown> };
  /** Base64 because peekMessages requests encoding=base64. */
  payload: string;
}

export interface TapMessage {
  timestamp: number;
  exchange: string;
  routingKey: string;
  redelivered: boolean;
  properties: Record<string, unknown>;
  headers: Record<string, unknown>;
  body: Buffer;
}

/** A message as shown in the UI. */
export interface MessageEntry {
  id: number;
  timestamp: number;
  exchange: string;
  routingKey: string;
  redelivered: boolean;
  size: number;
  properties: Record<string, unknown>;
  headers: Record<string, unknown>;
  format: 'json' | 'xml' | 'text' | 'binary';
  payload: string;
}

export type TapStatus = 'stopped' | 'connecting' | 'listening' | 'error';
