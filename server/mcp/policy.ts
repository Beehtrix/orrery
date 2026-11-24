const WRITE_VERBS =
  /(^|[_\-.])(create|update|delete|drop|insert|write|remove|set|add|upsert|patch|put|post|edit|merge|push|transition|move|rename|execute_sql|exec_sql|run_command|apply|cancel|close|link|unlink|comment|upload|assign|archive|restore|grant|revoke|truncate|alter|commit|fork|publish|send|reply|approve|reject|resolve|trigger|start|stop|restart|deploy|scale|purge)([_\-.]|$)/i;

export interface ToolLike {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

/** Best-effort detection of tools that change data, used when a server is marked read-only. */
export function isWriteTool(tool: ToolLike): boolean {
  if (tool.annotations?.readOnlyHint === true) {
    return false;
  }
  if (tool.annotations?.destructiveHint === true) {
    return true;
  }
  return WRITE_VERBS.test(tool.name);
}

const SQL_KEYS = ['sql', 'query', 's', 'statement', 'q'];
const FORBIDDEN =
  /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|copy|call|exec|execute|do|vacuum|reindex|cluster|lock|comment|security|refresh|import|attach|detach|upsert|into|nextval|setval|pg_terminate_backend|pg_cancel_backend|dblink|lo_import|lo_export|xp_cmdshell|openrowset|bulk|shutdown|kill|backup|restore|dbcc|sp_\w+)\b/i;

function stripSql(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .trim();
}

/** Returns an error message when the SQL is not a single read-only statement, undefined when it is. */
export function checkReadOnlySql(sql: string): string | undefined {
  const stripped = stripSql(sql).replace(/;\s*$/, '');
  if (!stripped) {
    return 'Empty query.';
  }
  if (stripped.includes(';')) {
    return 'Only a single statement is allowed.';
  }
  if (!/^(select|with|show|explain|values|table)\b/i.test(stripped)) {
    return 'Only SELECT/WITH/SHOW/EXPLAIN queries are allowed on a read-only server.';
  }
  const bad = FORBIDDEN.exec(stripped);
  if (bad) {
    return `Keyword "${bad[1]}" is not allowed on a read-only server.`;
  }
  return undefined;
}

/** Finds SQL text in tool arguments (query/sql/statement...). */
export function findSql(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) {
    return undefined;
  }
  for (const key of SQL_KEYS) {
    if (typeof args[key] === 'string') {
      return args[key] as string;
    }
  }
  return undefined;
}

export interface PolicyInput {
  readOnly: boolean;
  toolAllow: string[];
  toolDeny: string[];
}

export function toolVisible(policy: PolicyInput, tool: ToolLike): boolean {
  if (policy.toolDeny.includes(tool.name)) {
    return false;
  }
  if (policy.toolAllow.includes(tool.name)) {
    return true;
  }
  return !(policy.readOnly && isWriteTool(tool));
}

export function checkCall(policy: PolicyInput, tool: ToolLike, args: Record<string, unknown> | undefined): string | undefined {
  if (!toolVisible(policy, tool)) {
    return `Tool "${tool.name}" is blocked by the server policy${policy.readOnly ? ' (read-only server)' : ''}.`;
  }
  if (policy.readOnly && !policy.toolAllow.includes(tool.name)) {
    const sql = findSql(args);
    if (sql !== undefined) {
      return checkReadOnlySql(sql);
    }
  }
  return undefined;
}
