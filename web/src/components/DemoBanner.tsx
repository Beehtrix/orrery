import { CompassIcon, FlaskConicalIcon, LogOutIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { setDemoMode } from '../demo/mode';

export const DEMO_TOUR: { path: string; title: string; hint: string }[] = [
  {
    path: '/investigate',
    title: 'Chat: investigate production',
    hint: 'Ask "Why are invoices failing in prd?" and watch it read Datadog, the database and the code.',
  },
  { path: '/monitoring', title: 'Daily monitoring report', hint: 'Findings with evidence, root cause, data-fix scripts and code fixes to delegate.' },
  { path: '/monitoring/services', title: 'Service health', hint: 'Errors, latency and incidents per service at a glance.' },
  { path: '/workitems', title: 'Work items', hint: 'Sprint tree: implement a task, split a story, run a technical test.' },
  { path: '/flows', title: 'Flows', hint: 'A story end to end: implement, review, test, merge, deploy.' },
  { path: '/deployments', title: 'Deployments', hint: 'Release to staging or production with tracked approvals.' },
  { path: '/automations', title: 'Automations', hint: 'Agents on a schedule, like the daily error summary to Teams.' },
  { path: '/dependabot', title: 'Dependabot', hint: 'Dependency pull requests checked and merged for you.' },
  { path: '/rabbitmq', title: 'RabbitMQ', hint: 'Tap queues and inspect live messages.' },
  { path: '/mcp', title: 'MCP servers', hint: 'Every data source in one gateway, read-only where it matters.' },
  { path: '/audit', title: 'Audit', hint: 'Every tool call the agents made, including the blocked ones.' },
];

/** Always visible in demo mode, so nobody mistakes simulated data for real data. */
export function DemoBanner({ navigate }: { navigate: (p: string) => void }) {
  return (
    <div role="status" className="relative z-10 flex shrink-0 items-center gap-2 border-b border-violet-500/30 bg-violet-500/10 px-4 py-1.5 text-sm">
      <FlaskConicalIcon className="size-4 shrink-0 text-violet-500" />
      <span className="shrink-0 font-medium">Demo mode</span>
      <span
        className="min-w-0 flex-1 truncate text-muted-foreground"
        title="Simulated data and agents. Nothing reaches your accounts, servers or Azure DevOps."
      >
        Simulated data and agents. Nothing reaches your accounts, servers or Azure DevOps.
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm">
            <CompassIcon /> Tour
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-96">
          <DropdownMenuLabel>Feature tour</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {DEMO_TOUR.map((s, i) => (
            <DropdownMenuItem key={s.path} onSelect={() => navigate(s.path)} className="items-start">
              <span className="mt-0.5 w-5 shrink-0 text-right text-xs text-muted-foreground">{i + 1}.</span>
              <span className="flex flex-col">
                <span className="font-medium">{s.title}</span>
                <span className="text-xs text-muted-foreground">{s.hint}</span>
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <Button variant="outline" size="sm" onClick={() => setDemoMode(false)}>
        <LogOutIcon /> Exit demo
      </Button>
    </div>
  );
}
