import type { DependabotView } from '../../pages/Dependabot';
import { DemoHttpError, route } from '../router';
import { ago, DAY, emit, HOUR, MINUTE, notify, sleep } from '../util';
import { AREA_NAME, DEPENDABOT_PRS, GITHUB_ORG, prUrl, REPOS } from '../world';

type DependabotConfig = DependabotView['config'];
type DependabotPr = DependabotView['prs'][number];
type DependabotLink = DependabotView['lastLinks'][number];

const slug = (repo: string): string => `${GITHUB_ORG}/${repo}`;
const CRON = /^(\S+\s+){4}\S+$/;

const toPr = (p: (typeof DEPENDABOT_PRS)[number]): DependabotPr => {
  const title = `Bump ${p.package} from ${p.from} to ${p.to}`;
  return {
    repo: slug(p.repo),
    number: p.number,
    title: p.taskId ? `AB#${p.taskId} ${title}` : title,
    url: prUrl(p.repo, p.number),
    createdAt: new Date(ago(p.ageDays * DAY + 3 * HOUR)).toISOString(),
    linked: !!p.taskId,
  };
};

/** Shows up on the first refresh, so the audience sees the list change. */
const LATE_PR: DependabotPr = {
  repo: slug('invoice-worker'),
  number: 191,
  title: 'Bump Serilog.Sinks.Datadog.Logs from 0.5.2 to 0.5.4',
  url: prUrl('invoice-worker', 191),
  createdAt: new Date(ago(25 * MINUTE)).toISOString(),
  linked: false,
};

let config: DependabotConfig = { enabled: true, repos: REPOS.filter((r) => r.name !== 'gitops-config').map((r) => r.name), cron: '0 8 * * 1-5', area: undefined };
let prs: DependabotPr[] = DEPENDABOT_PRS.map(toPr);
let lastCheckAt = ago(2 * HOUR + 12 * MINUTE);
let lastLinkAt: number | undefined = ago(DAY + 2 * HOUR);
let lastLinks: DependabotLink[] = [
  { repo: slug('payments-api'), number: 412, task: 'AB#48290', created: true },
  { repo: slug('invoice-worker'), number: 186, task: 'AB#48272', created: false },
];
let running = false;
let refreshed = false;
let nextTaskId = 48301;

const selected = (p: DependabotPr): boolean => config.repos.some((r) => p.repo === slug(r));

function nextRunAt(): number | undefined {
  if (!config.enabled || !config.repos.length) {
    return undefined;
  }
  const d = new Date();
  d.setHours(8, 0, 0, 0);
  while (d.getTime() <= Date.now() || d.getDay() === 0 || d.getDay() === 6) {
    d.setDate(d.getDate() + 1);
  }
  return d.getTime();
}

function view(): DependabotView {
  const shown = prs.filter(selected);
  return {
    config,
    repos: [
      ...REPOS.map((r) => ({ name: r.name, url: `${r.url}.git`, github: true })),
      { name: 'legacy-billing', url: 'https://git.contoso.example/scm/pay/legacy-billing.git', github: false },
    ],
    areas: [AREA_NAME, 'Platform', 'Customer Experience'],
    lastCheckAt,
    lastLinkAt,
    lastLinks,
    prs: shown,
    nextRunAt: nextRunAt(),
    running,
    working: running,
    pending: shown.filter((p) => !p.linked).length,
    attention: false,
  };
}

async function link(): Promise<void> {
  running = true;
  emit('dependabot', {});
  const links: DependabotLink[] = [];
  for (const pr of prs.filter((p) => !p.linked && selected(p))) {
    await sleep(1400);
    const taskId = nextTaskId++;
    pr.title = `AB#${taskId} ${pr.title}`;
    pr.linked = true;
    links.push({ repo: pr.repo, number: pr.number, task: `AB#${taskId}`, created: true });
    lastLinks = [...links];
    lastLinkAt = Date.now();
    emit('dependabot', {});
  }
  running = false;
  lastLinkAt = Date.now();
  lastLinks = links;
  emit('dependabot', {});
  notify({
    kind: 'dependabot',
    title: 'Dependabot pull requests linked',
    body: links.length ? links.map((l) => `${l.repo}#${l.number} -> ${l.task}`).join('\n') : 'Nothing new to link.',
    link: '/dependabot',
    tag: `dependabot-${Date.now()}`,
  });
}

route('GET', '/api/dependabot', () => view());

route('PUT', '/api/dependabot/config', (req) => {
  const input = req.body as Partial<DependabotConfig>;
  const cron = input.cron?.trim() || '0 8 * * *';
  if (!CRON.test(cron)) {
    throw new DemoHttpError(400, `Invalid cron expression: ${cron}`);
  }
  const known = new Set(REPOS.map((r) => r.name));
  config = { enabled: input.enabled ?? true, repos: [...new Set((input.repos ?? []).filter((r) => known.has(r)))], cron, area: input.area || undefined };
  emit('dependabot', {});
  return view();
});

route('POST', '/api/dependabot/check', async (req) => {
  await sleep(900);
  if (!refreshed) {
    refreshed = true;
    prs = [LATE_PR, ...prs];
  }
  lastCheckAt = Date.now();
  emit('dependabot', {});
  if (req.body.start === true && !running && prs.some((p) => !p.linked && selected(p))) {
    void link();
  }
  return view();
});
