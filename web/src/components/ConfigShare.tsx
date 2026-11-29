import {
  CheckCircle2Icon,
  CircleAlertIcon,
  DownloadIcon,
  FileJsonIcon,
  InfoIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
  UploadIcon,
  XCircleIcon,
} from 'lucide-react';
import { type ChangeEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Field } from '@/components/layout';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { post, useLoad } from '../api';

interface SectionSummary {
  id: string;
  label: string;
  description: string;
  count: number;
  single: boolean;
}

interface ConfigBundle {
  format: string;
  version: number;
  exportedAt: string;
  appVersion: string;
  sections: Record<string, { key: string }[]>;
  secrets?: unknown;
}

type Level = 'ok' | 'info' | 'warning' | 'error';

interface NeedView {
  name: string;
  label: string;
  required: boolean;
  source: 'provided' | 'file' | 'stored' | 'missing';
}

interface ItemCheck {
  key: string;
  label: string;
  detail?: string;
  exists: boolean;
  status: Level;
  notes: { level: Exclude<Level, 'ok'>; text: string }[];
  needs: NeedView[];
}

interface SectionCheck {
  id: string;
  label: string;
  description: string;
  single: boolean;
  status: Level;
  items: ItemCheck[];
}

interface Validation {
  exportedAt: string;
  appVersion: string;
  secrets: 'none' | 'locked' | 'unlocked';
  ignored: string[];
  sections: SectionCheck[];
}

interface ImportResult {
  applied: { section: string; key: string; label: string }[];
  skipped: { section: string; key: string; label: string; reason: string }[];
}

type Provided = Record<string, Record<string, string>>;

const MIN_PASSWORD = 8;
const itemId = (section: string, key: string): string => `${section}/${key}`;

const STATUS: Record<Level, { icon: typeof InfoIcon; className: string; text: string }> = {
  ok: { icon: CheckCircle2Icon, className: 'text-emerald-500', text: 'Valid' },
  info: { icon: CheckCircle2Icon, className: 'text-emerald-500', text: 'Valid' },
  warning: { icon: TriangleAlertIcon, className: 'text-amber-500', text: 'Check the warnings' },
  error: { icon: XCircleIcon, className: 'text-destructive', text: 'Cannot be imported' },
};

function StatusIcon({ level, className }: { level: Level; className?: string }) {
  const s = STATUS[level];
  return <s.icon aria-label={s.text} className={cn('size-4 shrink-0', s.className, className)} />;
}

function saveFile(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function ConfigShareSettings() {
  return (
    <>
      <ExportCard />
      <ImportCard />
    </>
  );
}

function ExportCard() {
  const summary = useLoad<SectionSummary[]>('/api/config/sections');
  const [chosen, setChosen] = useState<Set<string>>();
  const [withSecrets, setWithSecrets] = useState(false);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();
  const available = (summary.data ?? []).filter((s) => s.count > 0);
  useEffect(() => {
    if (summary.data && !chosen) {
      setChosen(new Set(summary.data.filter((s) => s.count > 0).map((s) => s.id)));
    }
  }, [summary.data, chosen]);
  const toggle = (id: string, on: boolean): void => {
    const next = new Set(chosen);
    if (on) {
      next.add(id);
    } else {
      next.delete(id);
    }
    setChosen(next);
  };
  const passwordProblem = withSecrets
    ? password.length < MIN_PASSWORD
      ? `At least ${MIN_PASSWORD} characters.`
      : password !== confirm
        ? 'The two passwords differ.'
        : undefined
    : undefined;
  const exportNow = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    setDone(undefined);
    try {
      const bundle = await post<ConfigBundle>('/api/config/export', {
        sections: [...(chosen ?? [])],
        includeSecrets: withSecrets,
        password: withSecrets ? password : undefined,
      });
      saveFile(`orrery-config-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(bundle, null, 2));
      const count = Object.values(bundle.sections).reduce((n, items) => n + items.length, 0);
      setDone(`Exported ${count} item${count === 1 ? '' : 's'}${bundle.secrets ? ', with encrypted secrets' : ', without secrets'}.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <DownloadIcon className="size-4 text-muted-foreground" /> Export
        </CardTitle>
        <CardDescription>
          A file teammates can import, or to move to another machine. Your own sign-ins (GitHub, Microsoft, AWS, Windows, tracker tokens), git identity, run
          history and caches are never exported.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {summary.error && (
          <Alert variant="destructive">
            <AlertDescription>{summary.error}</AlertDescription>
          </Alert>
        )}
        {summary.loading && !summary.data && <Spinner className="size-4" />}
        {available.length > 0 && chosen && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span>
                {chosen.size} of {available.length} selected
              </span>
              <Button variant="link" size="xs" className="h-auto p-0" onClick={() => setChosen(new Set(available.map((s) => s.id)))}>
                All
              </Button>
              <Button variant="link" size="xs" className="h-auto p-0" onClick={() => setChosen(new Set())}>
                None
              </Button>
            </div>
            <ul className="grid gap-1.5 @2xl:grid-cols-2" aria-label="Sections to export">
              {available.map((s) => (
                <li key={s.id}>
                  <label className="flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2 hover:bg-muted/40">
                    <Checkbox className="mt-0.5" checked={chosen.has(s.id)} onCheckedChange={(v) => toggle(s.id, v === true)} />
                    <span className="flex min-w-0 flex-col">
                      <span className="text-sm font-medium">
                        {s.label} {!s.single && <span className="font-normal text-muted-foreground">({s.count})</span>}
                      </span>
                      <span className="text-xs text-muted-foreground">{s.description}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        )}
        <label className="flex items-start gap-2 text-sm">
          <Checkbox className="mt-0.5" checked={withSecrets} onCheckedChange={(v) => setWithSecrets(v === true)} />
          <span className="flex flex-col">
            Include secrets, encrypted with a password
            <span className="text-xs text-muted-foreground">
              API keys, tokens and passwords of the exported items (AES-256-GCM). Share the password separately from the file.
            </span>
          </span>
        </label>
        {withSecrets && (
          <div className="grid gap-3 @xl:grid-cols-2">
            <Field label="Password">
              <Input type="password" aria-label="Export password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <Field label="Confirm the password" hint={password ? passwordProblem : undefined}>
              <Input
                type="password"
                aria-label="Confirm the export password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
              />
            </Field>
          </div>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="flex items-center gap-3">
          <Button disabled={busy || !chosen?.size || !!passwordProblem} onClick={() => void exportNow()}>
            {busy ? <Spinner /> : <DownloadIcon />} Export
          </Button>
          {done && <span className="text-xs text-muted-foreground">{done}</span>}
        </div>
      </CardContent>
    </Card>
  );
}

function NeedInputs({ section, item, provided, onChange }: { section: string; item: ItemCheck; provided: Provided; onChange: (p: Provided) => void }) {
  const id = itemId(section, item.key);
  const shown = item.needs.filter((n) => n.source !== 'file' || provided[id]?.[n.name]);
  if (!shown.length) {
    return null;
  }
  const set = (name: string, value: string): void => onChange({ ...provided, [id]: { ...provided[id], [name]: value } });
  const sourceText: Record<NeedView['source'], string> = { provided: 'typed', file: 'from the file', stored: 'keeps yours if empty', missing: 'required' };

  return (
    <div className="grid gap-2 @xl:grid-cols-2">
      {shown.map((n) => (
        <label key={n.name} className="flex flex-col gap-1 text-xs">
          <span className="flex items-center gap-1.5">
            {n.label}
            <span className={cn('text-muted-foreground', n.source === 'missing' && n.required && 'text-destructive')}>
              {n.source === 'missing' && !n.required ? 'optional' : sourceText[n.source]}
            </span>
          </span>
          <Input
            type="password"
            aria-label={`${n.label} of ${item.label}`}
            autoComplete="off"
            className="h-8"
            value={provided[id]?.[n.name] ?? ''}
            onChange={(e) => set(n.name, e.target.value)}
          />
        </label>
      ))}
    </div>
  );
}

function ImportCard() {
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; bundle: ConfigBundle }>();
  const [password, setPassword] = useState('');
  const [provided, setProvided] = useState<Provided>({});
  const [checked, setChecked] = useState<{ validation: Validation; inputs: string }>();
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<'check' | 'import'>();
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<ImportResult & { labels: Map<string, string> }>();
  const inputs = JSON.stringify([password, provided]);
  const stale = !!checked && checked.inputs !== inputs;

  const pick = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) {
      return;
    }
    setError(undefined);
    setResult(undefined);
    setChecked(undefined);
    setExcluded(new Set());
    setProvided({});
    setPassword('');
    try {
      const bundle = JSON.parse(await f.text()) as ConfigBundle;
      if (bundle?.format !== 'orrery/config') {
        throw new Error('This is not a Orrery configuration file (export one from Settings > Export & import).');
      }
      setFile({ name: f.name, bundle });
    } catch (err) {
      setFile(undefined);
      setError(err instanceof SyntaxError ? 'The file is not valid JSON.' : (err as Error).message);
    }
  };

  const check = async (): Promise<void> => {
    if (!file) {
      return;
    }
    setBusy('check');
    setError(undefined);
    setResult(undefined);
    try {
      const validation = await post<Validation>('/api/config/validate', { bundle: file.bundle, password: password || undefined, provided });
      setChecked({ validation, inputs });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const importNow = async (): Promise<void> => {
    if (!file || !checked) {
      return;
    }
    setBusy('import');
    setError(undefined);
    try {
      const selection: Record<string, string[]> = {};
      for (const id of chosen) {
        const [section, ...key] = id.split('/');
        (selection[section] ??= []).push(key.join('/'));
      }
      const labels = new Map(checked.validation.sections.map((s) => [s.id, s.label]));
      const r = await post<ImportResult>('/api/config/import', { bundle: file.bundle, password: password || undefined, provided, selection });
      setResult({ ...r, labels });
      setChecked(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const v = checked?.validation;
  const importable = useMemo(() => new Set(v?.sections.flatMap((s) => s.items.filter((i) => i.status !== 'error').map((i) => itemId(s.id, i.key))) ?? []), [v]);
  const chosen = [...importable].filter((id) => !excluded.has(id));
  const selected = (id: string): boolean => importable.has(id) && !excluded.has(id);
  const toggle = (ids: string[], on: boolean): void => {
    const next = new Set(excluded);
    for (const id of ids) {
      if (on) {
        next.delete(id);
      } else {
        next.add(id);
      }
    }
    setExcluded(next);
  };
  const count = file ? Object.values(file.bundle.sections ?? {}).reduce((n, items) => n + (Array.isArray(items) ? items.length : 0), 0) : 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <UploadIcon className="size-4 text-muted-foreground" /> Import
        </CardTitle>
        <CardDescription>
          Every item is checked first: its settings, the secrets it needs, and that it works with your sign-ins (repositories readable, work tracking boards and
          GitHub teams visible, MCP servers and brokers reachable). Only the items you select that pass are imported.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <input ref={fileInput} type="file" accept="application/json,.json" className="hidden" onChange={(e) => void pick(e)} />
          <Button variant="outline" onClick={() => fileInput.current?.click()}>
            <FileJsonIcon /> Choose a file
          </Button>
          {file && (
            <span className="text-sm">
              <span className="font-medium">{file.name}</span>{' '}
              <span className="text-muted-foreground">
                · {count} item{count === 1 ? '' : 's'} · exported {new Date(file.bundle.exportedAt).toLocaleString()} from version {file.bundle.appVersion}
                {file.bundle.secrets ? ' · encrypted secrets' : ''}
              </span>
            </span>
          )}
        </div>
        {file?.bundle.secrets !== undefined && (
          <Field
            label="File password"
            hint="The password chosen at export, to use the secrets in the file. Without it, type the secrets each item needs below."
          >
            <Input
              type="password"
              aria-label="File password"
              autoComplete="off"
              className="max-w-sm"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
        )}
        {file && (
          <div className="flex items-center gap-3">
            <Button variant={v ? 'outline' : 'default'} disabled={!!busy} onClick={() => void check()}>
              {busy === 'check' ? <Spinner /> : v ? <RefreshCwIcon /> : <ShieldCheckIcon />} {v ? 'Check again' : 'Check the file'}
            </Button>
            {busy === 'check' && <span className="text-xs text-muted-foreground">Checking sign-ins and connections; MCP servers can take up to a minute.</span>}
            {stale && !busy && (
              <span className="text-xs text-amber-600 dark:text-amber-400">You changed a password or secret: check again before importing.</span>
            )}
          </div>
        )}
        {error && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription className="whitespace-pre-wrap">{error}</AlertDescription>
          </Alert>
        )}
        {v && (
          <div className="flex flex-col gap-3">
            {v.secrets === 'locked' && (
              <Alert>
                <InfoIcon />
                <AlertDescription>The file has encrypted secrets: enter its password above and check again, or type the secrets below.</AlertDescription>
              </Alert>
            )}
            {v.ignored.length > 0 && <p className="text-xs text-muted-foreground">Ignored, unknown to this version: {v.ignored.join(', ')}.</p>}
            {v.sections.map((s) => {
              const ids = s.items.filter((i) => i.status !== 'error').map((i) => itemId(s.id, i.key));
              const all = ids.length > 0 && ids.every(selected);
              return (
                <section key={s.id} aria-label={s.label} className="rounded-lg border">
                  <header className="flex items-center gap-2.5 border-b bg-muted/30 px-3 py-2">
                    <Checkbox
                      aria-label={`Select all ${s.label}`}
                      disabled={!ids.length}
                      checked={all ? true : ids.some(selected) ? 'indeterminate' : false}
                      onCheckedChange={(on) => toggle(ids, on === true)}
                    />
                    <span className="text-sm font-medium">{s.label}</span>
                    <span className="truncate text-xs text-muted-foreground">{s.description}</span>
                    <span className="flex-1" />
                    <StatusIcon level={s.status} />
                  </header>
                  <ul className="divide-y">
                    {s.items.map((i) => {
                      const id = itemId(s.id, i.key);
                      return (
                        <li key={i.key} className="flex flex-col gap-2 px-3 py-2.5">
                          <div className="flex items-start gap-2.5">
                            <Checkbox
                              className="mt-0.5"
                              aria-label={`Import ${i.label}`}
                              disabled={i.status === 'error'}
                              checked={selected(id)}
                              onCheckedChange={(on) => toggle([id], on === true)}
                            />
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="flex flex-wrap items-center gap-2 text-sm">
                                <span className="font-medium">{i.label}</span>
                                {!s.single && <Badge variant={i.exists ? 'warning' : 'secondary'}>{i.exists ? 'replaces yours' : 'new'}</Badge>}
                              </span>
                              {i.detail && <span className="truncate font-mono text-xs text-muted-foreground">{i.detail}</span>}
                            </span>
                            <StatusIcon level={i.status} className="mt-0.5" />
                          </div>
                          {i.notes.length > 0 && (
                            <ul className="ml-6.5 flex flex-col gap-1">
                              {i.notes.map((n, k) => (
                                <li
                                  key={k}
                                  className={cn(
                                    'flex items-start gap-1.5 text-xs whitespace-pre-wrap',
                                    n.level === 'error'
                                      ? 'text-destructive'
                                      : n.level === 'warning'
                                        ? 'text-amber-600 dark:text-amber-400'
                                        : 'text-muted-foreground',
                                  )}
                                >
                                  <StatusIcon level={n.level} className="mt-px size-3.5" />
                                  {n.text}
                                </li>
                              ))}
                            </ul>
                          )}
                          <div className="ml-6.5">
                            <NeedInputs section={s.id} item={i} provided={provided} onChange={setProvided} />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
            <div className="flex items-center gap-3">
              <Button disabled={!!busy || stale || !chosen.length} onClick={() => void importNow()}>
                {busy === 'import' ? <Spinner /> : <UploadIcon />} Import {chosen.length} selected
              </Button>
              <span className="text-xs text-muted-foreground">
                Items marked with an error cannot be selected; fix them (for example sign in, or type a secret) and check again.
              </span>
            </div>
          </div>
        )}
        {result && (
          <Alert variant={result.skipped.length ? 'warning' : 'info'}>
            {result.skipped.length ? <TriangleAlertIcon /> : <CheckCircle2Icon />}
            <AlertDescription className="flex flex-col gap-1">
              <span>
                Imported {result.applied.length} item{result.applied.length === 1 ? '' : 's'}
                {result.applied.length
                  ? `: ${[...new Set(result.applied.map((a) => a.section))].map((s) => `${result.labels.get(s) ?? s} (${result.applied.filter((a) => a.section === s).length})`).join(', ')}`
                  : ''}
                .
              </span>
              {result.skipped.map((s) => (
                <span key={`${s.section}/${s.key}`}>
                  Not imported: {s.label} ({s.reason})
                </span>
              ))}
            </AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  );
}
