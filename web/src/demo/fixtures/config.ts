/** Export and import of the configuration: a file built from the demo world, and checks that pass unless a secret is missing. */
import { DemoHttpError, route } from '../router';
import { sleep } from '../util';
import { AREA_NAME, GITHUB_ORG, ORG, PROJECT, REPOS, TEAM } from '../world';

interface Item {
  key: string;
  data: unknown;
  secretKeys?: string[];
}

const SECTIONS: { id: string; label: string; description: string; single: boolean; items: () => Item[] }[] = [
  { id: 'general', label: 'General', description: 'AI engine and model, permission level, review cycles, branch prefix.', single: true, items: () => [{ key: 'general', data: { engine: { default: 'copilot' }, permissionLevel: 'balanced' } }] },
  { id: 'ado', label: 'Work tracking boards', description: 'Tracker, organization, project, team, work item types and sign-off people of each board.', single: false, items: () => [{ key: AREA_NAME, data: { provider: 'azure-devops', organization: ORG, project: PROJECT, team: TEAM } }] },
  { id: 'repos', label: 'Repositories', description: 'Repositories agents may clone and work on.', single: false, items: () => REPOS.map((r) => ({ key: r.name, data: r })) },
  { id: 'mcp', label: 'MCP servers', description: 'Servers agents use, with their policy (read-only, environment, tools).', single: false, items: () => ['datadog', 'billing-db-prd', 'github'].map((n) => ({ key: n, data: { name: n } })) },
  { id: 'rabbitmq', label: 'RabbitMQ connections', description: 'Brokers to tap queues and publish messages, with their port-forward commands.', single: false, items: () => [{ key: 'payments dev', data: {}, secretKeys: ['password'] }] },
  { id: 'reviews', label: 'Team pull requests', description: 'Teams, authors and repositories whose pull requests you review.', single: true, items: () => [{ key: 'reviews', data: { teams: [`${GITHUB_ORG}/payments-squad`] } }] },
  { id: 'automations', label: 'Automations', description: 'Scheduled agents: instructions, servers, schedule and write policy. Imported paused.', single: false, items: () => [{ key: 'Daily production error summary', data: {} }] },
];

const DETAILS: Record<string, string> = {
  datadog: 'datadog · https://mcp.datadoghq.com/v1/mcp',
  'billing-db-prd': 'billing-db-prd · node ${builtin:postgres} · prd · read-only',
  github: 'github · https://api.githubcopilot.com/mcp/',
};

route('GET', '/api/config/sections', () => SECTIONS.map(({ items, ...s }) => ({ ...s, count: items().length })));

route('POST', '/api/config/export', (req) => {
  const b = req.body as { sections?: string[]; includeSecrets?: boolean; password?: string };
  if (b.includeSecrets && (b.password ?? '').length < 8) {
    throw new DemoHttpError(400, 'Choose a password of at least 8 characters to protect the secrets.');
  }
  const wanted = new Set(b.sections ?? SECTIONS.map((s) => s.id));
  return {
    format: 'orrery/config',
    version: 1,
    exportedAt: new Date().toISOString(),
    appVersion: '0.1.0',
    sections: Object.fromEntries(SECTIONS.filter((s) => wanted.has(s.id)).map((s) => [s.id, s.items().map((i) => (b.includeSecrets ? i : { key: i.key, data: i.data }))])),
    ...(b.includeSecrets ? { secrets: { kdf: 'scrypt', salt: 'demo', iv: 'demo', tag: 'demo', data: 'demo' } } : {}),
  };
});

interface Body {
  bundle?: { format?: string; sections?: Record<string, Item[]>; secrets?: unknown };
  password?: string;
  provided?: Record<string, Record<string, string>>;
  selection?: Record<string, string[]>;
}

function validate(b: Body) {
  if (b.bundle?.format !== 'orrery/config' || !b.bundle.sections) {
    throw new DemoHttpError(400, 'This is not a Orrery configuration file.');
  }
  const unlocked = !!b.bundle.secrets && !!b.password;
  return {
    exportedAt: new Date().toISOString(),
    appVersion: '0.1.0',
    secrets: b.bundle.secrets ? (unlocked ? 'unlocked' : 'locked') : 'none',
    ignored: [],
    sections: SECTIONS.filter((s) => b.bundle!.sections![s.id]?.length).map((s) => {
      const items = b.bundle!.sections![s.id].map((i) => {
        const needsPassword = s.id === 'rabbitmq';
        const typed = !!b.provided?.[`${s.id}/${i.key}`]?.password;
        const source = typed ? 'provided' : unlocked && i.secretKeys?.includes('password') ? 'file' : 'missing';
        const notes =
          needsPassword && source === 'missing'
            ? [{ level: 'error', text: `Enter Password${b.bundle!.secrets && !unlocked ? ', or the file password' : ''}.` }]
            : s.id === 'mcp'
              ? [{ level: 'info', text: `Connected: ${i.key === 'github' ? 41 : 12} tools.` }]
              : s.id === 'automations'
                ? [{ level: 'info', text: 'Imported paused: turn it on in Automations.' }]
                : s.single
                  ? [{ level: 'info', text: `Replaces your ${s.label.toLowerCase()} settings.` }]
                  : [{ level: 'info', text: 'Readable with your sign-ins.' }];
        return {
          key: i.key,
          label: s.single ? s.label : i.key,
          detail: DETAILS[i.key],
          exists: s.id === 'repos' || s.id === 'ado',
          status: notes.some((n) => n.level === 'error') ? 'error' : 'info',
          notes,
          needs: needsPassword ? [{ name: 'password', label: 'Password', required: true, source }] : [],
        };
      });
      return { id: s.id, label: s.label, description: s.description, single: s.single, status: items.some((i) => i.status === 'error') ? 'error' : 'info', items };
    }),
  };
}

route('POST', '/api/config/validate', async (req) => {
  await sleep(1200);
  return validate(req.body as Body);
});

route('POST', '/api/config/import', (req) => {
  const b = req.body as Body;
  const v = validate(b);
  const applied: { section: string; key: string; label: string }[] = [];
  const skipped: { section: string; key: string; label: string; reason: string }[] = [];
  for (const s of v.sections) {
    for (const i of s.items.filter((x) => b.selection?.[s.id]?.includes(x.key))) {
      if (i.status === 'error') {
        skipped.push({ section: s.id, key: i.key, label: i.label, reason: i.notes.map((n) => n.text).join(' ') });
      } else {
        applied.push({ section: s.id, key: i.key, label: i.label });
      }
    }
  }
  return { applied, skipped };
});
