import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// Read-only access to the Snyk REST API: projects and their open issues (the reports the Snyk UI shows).
const token = process.env.SNYK_TOKEN ?? '';
const api = (process.env.SNYK_API_URL || 'https://api.snyk.io').replace(/\/+$/, '');
const app = api.replace('://api.', '://app.');
const VERSION = '2024-10-15';
// Snyk resolves a date to the API version in effect on that day; this one returns exploit_details on issues.
const ISSUES_VERSION = '2025-11-05';
const orgFilter = (process.env.SNYK_ORG_IDS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
type Severity = (typeof SEVERITIES)[number];

interface JsonApiPage<T> {
  data: T[];
  links?: { next?: string };
}

interface OrgData {
  id: string;
  attributes: { name: string; slug: string };
}

interface ProjectData {
  id: string;
  attributes: { name: string; type: string; origin?: string; status?: string; target_reference?: string; created?: string };
  meta?: { latest_issue_counts?: { critical?: number; high?: number; medium?: number; low?: number; updated_at?: string } };
}

interface IssueData {
  id: string;
  attributes: {
    key?: string;
    title: string;
    type?: string;
    effective_severity_level?: Severity;
    status?: string;
    ignored?: boolean;
    created_at?: string;
    problems?: { id: string; source?: string; url?: string }[];
    classes?: { id: string; source?: string }[];
    exploit_details?: { sources?: string[]; maturity_levels?: { format?: string; level?: string }[] };
    coordinates?: {
      is_fixable_snyk?: boolean;
      is_upgradeable?: boolean;
      is_patchable?: boolean;
      remedies?: { type?: string; description?: string; details?: { upgrade_package?: string } }[];
      representations?: { dependency?: { package_name?: string; package_version?: string } }[];
    }[];
    risk?: { score?: { value?: number } };
  };
}

async function request<T>(path: string): Promise<T> {
  if (!token) {
    throw new Error('SNYK_TOKEN is not set. Add your Snyk API token on the MCP Servers page.');
  }
  const url = path.startsWith('http') ? path : `${api}${path.startsWith('/rest') ? '' : '/rest'}${path}`;
  // API tokens use "token"; OAuth access tokens (snyk auth, JWT) use "Bearer".
  const scheme = token.startsWith('ey') ? 'Bearer' : 'token';
  const res = await fetch(url, { headers: { Authorization: `${scheme} ${token}`, Accept: 'application/vnd.api+json' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    throw new Error(`Snyk API ${res.status} ${res.statusText}: ${(await res.text()).slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

async function pages<T>(first: string, max = 20): Promise<T[]> {
  const out: T[] = [];
  let next: string | undefined = first;
  for (let i = 0; next && i < max; i++) {
    const page: JsonApiPage<T> = await request<JsonApiPage<T>>(next);
    out.push(...page.data);
    next = page.links?.next ? (page.links.next.startsWith('http') ? page.links.next : `${api}${page.links.next}`) : undefined;
  }
  return out;
}

let orgCache: { id: string; name: string; slug: string }[] | undefined;

async function orgs(): Promise<{ id: string; name: string; slug: string }[]> {
  orgCache ??= (await pages<OrgData>(`/orgs?version=${VERSION}&limit=100`)).map((o) => ({ id: o.id, name: o.attributes.name, slug: o.attributes.slug }));
  return orgFilter.length ? orgCache.filter((o) => orgFilter.includes(o.id) || orgFilter.includes(o.slug)) : orgCache;
}

async function projects(nameStartsWith?: string, orgId?: string, targetIds?: string[], target?: string) {
  const targets = orgId ? (await orgs()).filter((o) => o.id === orgId || o.slug === orgId) : await orgs();
  const filter = nameStartsWith ? `&names_start_with=${encodeURIComponent(nameStartsWith)}` : '';
  const byTarget = targetIds?.length ? `&target_id=${targetIds.map(encodeURIComponent).join(',')}` : '';
  const all = await Promise.all(
    targets.map(async (o) =>
      (await pages<ProjectData>(`/orgs/${o.id}/projects?version=${VERSION}&limit=100&meta.latest_issue_counts=true${filter}${byTarget}`)).map((p) => {
        const c = p.meta?.latest_issue_counts ?? {};
        return {
          id: p.id,
          name: p.attributes.name,
          ...(target ? { target } : {}),
          type: p.attributes.type,
          product: productOf(p.attributes.type),
          origin: p.attributes.origin,
          branch: p.attributes.target_reference,
          status: p.attributes.status,
          orgId: o.id,
          org: o.slug,
          url: `${app}/org/${o.slug}/project/${p.id}`,
          critical: c.critical ?? 0,
          high: c.high ?? 0,
          medium: c.medium ?? 0,
          low: c.low ?? 0,
          lastTested: c.updated_at,
        };
      }),
    ),
  );
  return all.flat();
}

const rank = (s?: string): number => (s ? SEVERITIES.indexOf(s as Severity) : 9);

const IAC_TYPES = new Set(['terraformconfig', 'k8sconfig', 'helmconfig', 'cloudformationconfig', 'armconfig', 'customconfig']);
const CONTAINER_TYPES = new Set(['apk', 'deb', 'rpm', 'linux', 'dockerfile']);

/** The "Snyk product" column of the Snyk reports, from the project type. */
function productOf(type?: string): string {
  if (type === 'sast') {
    return 'Snyk Code';
  }
  if (type && IAC_TYPES.has(type)) {
    return 'Snyk IaC';
  }
  if (type && CONTAINER_TYPES.has(type)) {
    return 'Snyk Container';
  }
  return 'Snyk Open Source';
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Pipeline scans name targets after the repository with underscores (Acme_Billing_Api, plus Acme_Billing_Api_Code for Snyk Code). */
async function repoTargets(repo: string): Promise<{ orgId: string; ids: string[]; names: string[] }[]> {
  const base = repo.split('/').pop() ?? repo;
  const wanted = new Set([norm(base), `${norm(base)}code`]);
  const underscored = base.replace(/[.-]/g, '_');
  const out: { orgId: string; ids: string[]; names: string[] }[] = [];
  for (const o of await orgs()) {
    const found = new Map<string, string>();
    for (const name of [underscored, `${underscored}_Code`, base]) {
      const data = await pages<{ id: string; attributes: { display_name: string } }>(
        `/orgs/${o.id}/targets?version=${VERSION}&limit=100&display_name=${encodeURIComponent(name)}`,
        3,
      );
      for (const t of data) {
        const display = t.attributes.display_name;
        // SCM imports are named owner/repo; pipeline targets are the underscored repo name.
        if (wanted.has(norm(display)) || wanted.has(norm(display.split('/').pop() ?? ''))) {
          found.set(t.id, display);
        }
      }
    }
    if (found.size) {
      out.push({ orgId: o.id, ids: [...found.keys()], names: [...found.values()] });
    }
  }
  return out;
}

async function issues(orgId: string, projectId: string, minSeverity: Severity, limit: number) {
  const levels = SEVERITIES.slice(0, SEVERITIES.indexOf(minSeverity) + 1).join(',');
  const data = await pages<IssueData>(
    `/orgs/${orgId}/issues?version=${ISSUES_VERSION}&limit=100&status=open&ignored=false&scan_item.type=project&scan_item.id=${projectId}&effective_severity_level=${levels}`,
    10,
  );
  return data
    .map((i) => {
      const a = i.attributes;
      const coord = a.coordinates?.[0];
      const dep = coord?.representations?.find((r) => r.dependency)?.dependency;
      const upgrade = coord?.remedies?.find((r) => r.details?.upgrade_package)?.details?.upgrade_package;
      const problem = a.problems?.find((p) => p.source === 'SNYK') ?? a.problems?.[0];
      const cve = (a.problems ?? []).filter((p) => p.source?.toUpperCase() === 'CVE' || p.id.startsWith('CVE-')).map((p) => p.id);
      const cwe = (a.classes ?? []).filter((c) => c.source?.toUpperCase() === 'CWE' || c.id.startsWith('CWE-')).map((c) => c.id);
      const maturity = a.exploit_details?.maturity_levels ?? [];
      const exploit = (maturity.find((m) => !/v4/i.test(m.format ?? '')) ?? maturity[0])?.level;
      return {
        id: problem?.id ?? a.key ?? i.id,
        title: a.title,
        severity: a.effective_severity_level,
        type: a.type,
        cve: cve.length ? cve.join(', ') : undefined,
        cwe: cwe.length ? cwe.join(', ') : undefined,
        package: dep?.package_name,
        version: dep?.package_version,
        fixedIn: upgrade,
        fixable: Boolean(coord?.is_fixable_snyk || coord?.is_upgradeable || coord?.is_patchable || upgrade),
        exploitMaturity: exploit,
        riskScore: a.risk?.score?.value,
        introduced: a.created_at,
        url: problem?.url ?? (problem?.id?.startsWith('SNYK-') ? `https://security.snyk.io/vuln/${problem.id}` : undefined),
      };
    })
    .sort((x, y) => rank(x.severity) - rank(y.severity) || (y.riskScore ?? 0) - (x.riskScore ?? 0))
    .slice(0, limit);
}

type Project = Awaited<ReturnType<typeof projects>>[number];

async function withIssues(found: Project[], minSeverity: Severity, maxIssues: number) {
  return Promise.all(
    found.map(async (p) => {
      const open = SEVERITIES.slice(0, rank(minSeverity) + 1).reduce((n, s) => n + p[s], 0);
      return { ...p, issues: maxIssues && open ? await issues(p.orgId, p.id, minSeverity, maxIssues) : [] };
    }),
  );
}

const totals = (list: Project[]): Record<Severity, number> =>
  Object.fromEntries(SEVERITIES.map((s) => [s, list.reduce((n, p) => n + p[s], 0)])) as Record<Severity, number>;

/** Targets whose display name equals one of the names (case-insensitive), like the "Project target" filter of the Snyk reports. */
async function targetsByName(names: string[]): Promise<Map<string, { orgId: string; ids: string[] }[]>> {
  const out = new Map<string, { orgId: string; ids: string[] }[]>();
  for (const o of await orgs()) {
    for (const name of names) {
      const data = await pages<{ id: string; attributes: { display_name: string } }>(
        `/orgs/${o.id}/targets?version=${VERSION}&limit=100&display_name=${encodeURIComponent(name)}`,
        3,
      );
      const ids = data.filter((t) => t.attributes.display_name.toLowerCase() === name.toLowerCase()).map((t) => t.id);
      if (ids.length) {
        out.set(name, [...(out.get(name) ?? []), { orgId: o.id, ids }]);
      }
    }
  }
  return out;
}

const json = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
const error = (e: unknown) => ({ content: [{ type: 'text' as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true });
const severityArg = z.enum(SEVERITIES).default('high').describe('Lowest severity to include.');

const server = new McpServer({ name: 'orrery-snyk', version: '0.1.0' });

server.registerTool(
  'list_orgs',
  { description: 'List the Snyk organizations the token can read (filtered by SNYK_ORG_IDS when set).', annotations: { readOnlyHint: true } },
  async () => {
    try {
      return json(await orgs());
    } catch (e) {
      return error(e);
    }
  },
);

server.registerTool(
  'find_projects',
  {
    description:
      'Find Snyk projects whose name starts with a prefix (SCM projects are named "owner/repo(branch):path"), with their latest open issue counts per severity and a link.',
    inputSchema: { name_starts_with: z.string().describe('e.g. "acme/Acme.Billing.Api"'), org_id: z.string().optional() },
    annotations: { readOnlyHint: true },
  },
  async ({ name_starts_with, org_id }) => {
    try {
      return json(await projects(name_starts_with, org_id));
    } catch (e) {
      return error(e);
    }
  },
);

server.registerTool(
  'project_issues',
  {
    description: 'Open, non-ignored issues of one Snyk project, most severe first: id, title, severity, package@version, upgrade that fixes it, link.',
    inputSchema: { org_id: z.string(), project_id: z.string(), min_severity: severityArg, limit: z.number().int().min(1).max(200).default(50) },
    annotations: { readOnlyHint: true },
  },
  async ({ org_id, project_id, min_severity, limit }) => {
    try {
      return json(await issues(org_id, project_id, min_severity, limit));
    } catch (e) {
      return error(e);
    }
  },
);

server.registerTool(
  'repo_vulnerabilities',
  {
    description:
      'Snyk vulnerability report for a GitHub repository: every Snyk project of the repo (all manifests/branches) with open issue counts per severity, last test date, link and its top open issues. Use this first.',
    inputSchema: {
      repository: z.string().describe('owner/repo, e.g. "acme/Acme.Billing.Api"'),
      min_severity: severityArg,
      max_issues_per_project: z.number().int().min(0).max(100).default(15),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ repository, min_severity, max_issues_per_project }) => {
    try {
      const repo = repository.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '');
      const targets = await repoTargets(repo);
      let found = (await Promise.all(targets.map((t) => projects(undefined, t.orgId, t.ids)))).flat();
      if (!found.length) {
        found = (await projects(repo)).filter((p) => {
          const rest = p.name.slice(repo.length);
          return p.name.toLowerCase().startsWith(repo.toLowerCase()) && (rest === '' || rest.startsWith('(') || rest.startsWith(':'));
        });
      }
      if (!found.length) {
        return json({
          repository: repo,
          projects: [],
          note: `No Snyk project found for this repository (looked for targets ${repo.split('/').pop()?.replace(/[.-]/g, '_')} and ${repo.split('/').pop()?.replace(/[.-]/g, '_')}_Code, and projects named ${repo}).`,
        });
      }
      return json({ repository: repo, totals: totals(found), projects: await withIssues(found, min_severity, max_issues_per_project) });
    } catch (e) {
      return error(e);
    }
  },
);

server.registerTool(
  'report_issues',
  {
    description:
      'Open, non-ignored issues of the given Snyk project targets, like the Snyk Analytics "Issues detail" report filtered by Project target (e.g. Acme_Billing_Api, Acme_Billing_Api_Code): per target its projects with counts per severity, last test date, link and top issues with CVE, CWE, risk score, exploit maturity, fixability, introduced date, Snyk product, package@version and fixed-in version.',
    inputSchema: {
      targets: z.array(z.string().min(1)).min(1).max(50).describe('Snyk target display names, e.g. ["Acme_Billing_Api", "Acme_Billing_Api_Code"].'),
      min_severity: severityArg,
      max_issues_per_project: z.number().int().min(0).max(100).default(15),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ targets, min_severity, max_issues_per_project }) => {
    try {
      const resolved = await targetsByName(targets);
      const report = await Promise.all(
        targets.map(async (target) => {
          const found = (await Promise.all((resolved.get(target) ?? []).map((t) => projects(undefined, t.orgId, t.ids, target)))).flat();
          return { target, totals: totals(found), projects: await withIssues(found, min_severity, max_issues_per_project) };
        }),
      );
      const all = report.flatMap((r) => r.projects);
      const missing = report.filter((r) => !r.projects.length).map((r) => r.target);
      return json({ totals: totals(all), targets: report, ...(missing.length ? { missing } : {}) });
    } catch (e) {
      return error(e);
    }
  },
);

await server.connect(new StdioServerTransport());
