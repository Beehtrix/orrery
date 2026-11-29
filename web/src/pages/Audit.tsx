import { RefreshCwIcon, ScrollTextIcon } from "lucide-react";


import { EmptyState, PageHeader } from "@/components/layout";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";






import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";



import { timeAgo, useLoad } from "../api";











export interface AuditRow {
  id: number;
  ts: number;
  server: string;
  tool: string;
  source: string;
  args: string;
  ok: number;
  duration_ms: number;
  error?: string;
}

export function AuditPage() {
  const list = useLoad<AuditRow[]>("/api/audit?limit=300");
  return (
    <div className="page">
      <PageHeader
        title="Tool call audit"
        description="Every MCP tool call made by chats, agents and automations, with arguments (secrets masked)."
        actions={
          <Button variant="outline" onClick={list.reload}>
            <RefreshCwIcon /> Refresh
          </Button>
        }
      />
      {list.data?.length === 0 ? (
        <EmptyState
          icon={<ScrollTextIcon />}
          title="No tool calls yet"
          description="Tool calls appear here once an agent uses an MCP server."
        />
      ) : (
        <Card className="py-0">
          <Table className="text-sm">
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Server</TableHead>
                <TableHead>Tool</TableHead>
                <TableHead>Source</TableHead>
                <TableHead>Result</TableHead>
                <TableHead>Arguments</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.data?.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    {timeAgo(r.ts)}
                  </TableCell>
                  <TableCell className="font-medium">{r.server}</TableCell>
                  <TableCell className="font-mono text-xs">{r.tool}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {r.source}
                  </TableCell>
                  <TableCell className="max-w-56">
                    <Badge variant={r.ok ? "success" : "destructive"}>
                      {r.ok ? "ok" : "error"} {r.duration_ms}ms
                    </Badge>
                    {r.error && (
                      <div className="mt-1 truncate text-xs text-destructive">
                        {r.error}
                      </div>
                    )}
                  </TableCell>
                  <TableCell
                    className="max-w-md truncate font-mono text-xs text-muted-foreground"
                    title={r.args}
                  >
                    {r.args}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
