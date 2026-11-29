import { ServerIcon } from 'lucide-react';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import type { McpStatus } from '../types';

export const ENV_VARIANTS: Record<string, BadgeVariant> = { prd: 'destructive', stg: 'warning', dev: 'success' };

const ENVIRONMENTS = [
  { value: '', label: 'All' },
  { value: 'dev', label: 'dev' },
  { value: 'stg', label: 'stg' },
  { value: 'prd', label: 'prd' },
  { value: 'local', label: 'local' },
];

/** Servers an environment selects: its own and those without an environment. */
export const serversFor = (servers: McpStatus[], environment: string): string[] =>
  servers.filter((s) => !environment || s.envTag === 'none' || s.envTag === environment).map((s) => s.name);

/** MCP servers of a chat: every server can be ticked, an environment button selects its servers in one go. */
export function ServersMenu({
  servers,
  chosen,
  environment,
  onChange,
  title = 'MCP servers the chat can use',
}: {
  servers: McpStatus[];
  chosen: string[];
  environment: string;
  onChange: (names: string[], environment: string) => void;
  title?: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="xs" className="font-normal text-muted-foreground" title={title}>
          <ServerIcon />
          {environment && <Badge variant={ENV_VARIANTS[environment] ?? 'secondary'}>{environment}</Badge>}
          {chosen.length} of {servers.length} servers
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80">
        <DropdownMenuLabel>Environment</DropdownMenuLabel>
        <div className="flex gap-1 px-1 pb-1">
          {ENVIRONMENTS.map((e) => (
            <DropdownMenuItem
              key={e.value}
              title={e.value ? `Select the ${e.value} servers and those without an environment` : 'Select every server'}
              className={cn('flex-1 justify-center border text-xs', environment === e.value && 'border-primary/50 bg-primary/10 font-medium')}
              onSelect={(ev) => {
                ev.preventDefault();
                onChange(serversFor(servers, e.value), e.value);
              }}
            >
              {e.label}
            </DropdownMenuItem>
          ))}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>MCP servers</DropdownMenuLabel>
        {servers.map((s) => (
          <DropdownMenuItem
            key={s.name}
            title={s.error ?? s.state}
            className={cn(s.state !== 'connected' && 'opacity-60')}
            onSelect={(ev) => {
              // Stays open to pick several.
              ev.preventDefault();
              onChange(chosen.includes(s.name) ? chosen.filter((n) => n !== s.name) : [...chosen, s.name], environment);
            }}
          >
            <Checkbox checked={chosen.includes(s.name)} tabIndex={-1} className="pointer-events-none" />
            <span className="min-w-0 flex-1 truncate">{s.name}</span>
            <Badge variant={ENV_VARIANTS[s.envTag] ?? 'secondary'}>{s.envTag}</Badge>
          </DropdownMenuItem>
        ))}
        {servers.length === 0 && <div className="px-2 py-1.5 text-sm text-muted-foreground">No MCP servers yet.</div>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
