import { CheckIcon, KeyRoundIcon, LockIcon, LogInIcon, PlusIcon, Trash2Icon, XIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Field } from '@/components/layout';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { SaveStatus, useAutoSave } from '@/lib/autosave';
import { cn } from '@/lib/utils';
import { del, put, useLoad } from '../../api';
import { type E2eEnvironment, newId } from './model';

function SecretValue({
  envId,
  name,
  set,
  flush,
  onSaved,
}: {
  envId: string;
  name: string;
  set?: boolean;
  flush: () => Promise<void>;
  onSaved: (list: E2eEnvironment[]) => void;
}) {
  const [value, setValue] = useState('');
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [error, setError] = useState<string>();
  const commit = async (v: string): Promise<void> => {
    setState('saving');
    setError(undefined);
    try {
      // The variable has to be saved as a secret before its value can be stored.
      await flush();
      onSaved(await put<E2eEnvironment[]>(`/api/e2e/environments/${envId}/secrets/${encodeURIComponent(name)}`, { value: v }));
      setValue('');
      setState('saved');
    } catch (e) {
      setError((e as Error).message);
      setState('error');
    }
  };

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <Input
        type="password"
        autoComplete="new-password"
        value={value}
        placeholder={set ? '•••••• stored (type to replace)' : 'Secret value'}
        onChange={(e) => {
          setValue(e.target.value);
          setState('idle');
        }}
        onBlur={() => value && void commit(value)}
        onKeyDown={(e) => e.key === 'Enter' && value && void commit(value)}
        className="h-8 font-mono text-xs"
        aria-label={`Secret value of ${name}`}
        disabled={!name}
      />
      {state === 'saved' && <CheckIcon className="size-4 shrink-0 text-emerald-500" aria-label="Saved" />}
      {set && !value && (
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-7 shrink-0"
          title="Clear the stored value"
          aria-label="Clear the secret"
          onClick={() => void commit('')}
        >
          <XIcon className="size-3.5" />
        </Button>
      )}
      {error && <span className="text-xs text-destructive">{error}</span>}
    </div>
  );
}

export function EnvironmentsPanel() {
  const loaded = useLoad<E2eEnvironment[]>('/api/e2e/environments');
  const [envs, setEnvs] = useState<E2eEnvironment[]>();
  const [selected, setSelected] = useState<string>();
  useEffect(() => {
    if (loaded.data && !envs) {
      setEnvs(loaded.data);
      setSelected(loaded.data[0]?.id);
    }
  }, [loaded.data, envs]);
  // Secret flags come back from the server; the rest stays as edited.
  const strip = (list: E2eEnvironment[]): E2eEnvironment[] =>
    list.map(({ signIn: _signIn, ...e }) => ({ ...e, vars: e.vars.map(({ secretSet: _s, ...v }) => (v.secret ? { ...v, value: '' } : v)) }));
  const save = useAutoSave(
    envs && strip(envs),
    async (list) => {
      const saved = await put<E2eEnvironment[]>('/api/e2e/environments', { environments: list });
      setEnvs((cur) =>
        cur?.map((e) => ({
          ...e,
          vars: e.vars.map((v) => ({ ...v, secretSet: saved.find((s) => s.id === e.id)?.vars.find((x) => x.key === v.key)?.secretSet })),
        })),
      );
    },
    (list) => {
      if (list.some((e) => !e.name.trim())) {
        return 'every environment needs a name';
      }
      const bad = list.flatMap((e) => e.vars).find((v) => v.key && !/^[A-Za-z_][\w-]*$/.test(v.key));
      if (bad) {
        return `variable "${bad.key}" must start with a letter`;
      }
      const dup = list.find((e) => new Set(e.vars.filter((v) => v.key).map((v) => v.key)).size !== e.vars.filter((v) => v.key).length);
      return dup ? `${dup.name} has the same variable twice` : undefined;
    },
  );
  if (loaded.error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{loaded.error}</AlertDescription>
      </Alert>
    );
  }
  if (!envs) {
    return null;
  }
  const env = envs.find((e) => e.id === selected);
  const update = (patch: Partial<E2eEnvironment>): void => setEnvs(envs.map((e) => (e.id === selected ? { ...e, ...patch } : e)));
  const setVar = (i: number, patch: Partial<E2eEnvironment['vars'][number]>): void =>
    env && update({ vars: env.vars.map((v, j) => (j === i ? { ...v, ...patch } : v)) });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <p className="max-w-3xl text-sm text-muted-foreground">
          Steps use these as <code>{'{{name}}'}</code>, so one test runs against local, dev or staging. Secrets are encrypted, never shown again, and masked in
          every report.
        </p>
        <SaveStatus state={save.state} message={save.message} />
      </div>
      <div className="grid gap-4 md:grid-cols-[220px_1fr]">
        <div className="flex flex-col gap-1">
          {envs.map((e) => (
            <button
              key={e.id}
              data-slot="e2e-button"
              type="button"
              onClick={() => setSelected(e.id)}
              className={cn(
                'flex cursor-pointer items-center justify-between rounded-md border px-3 py-2 text-left text-sm hover:bg-muted/50',
                e.id === selected ? 'border-primary/60 bg-primary/5 font-medium' : 'border-transparent',
              )}
            >
              <span className="truncate">{e.name || 'Unnamed'}</span>
              <span className="text-xs text-muted-foreground">{e.vars.length}</span>
            </button>
          ))}
          <Button
            variant="ghost"
            size="sm"
            className="justify-start"
            onClick={() => {
              const created: E2eEnvironment = { id: newId(), name: 'New environment', description: '', vars: [{ key: 'baseUrl', value: '', secret: false }] };
              setEnvs([...envs, created]);
              setSelected(created.id);
            }}
          >
            <PlusIcon /> Add environment
          </Button>
        </div>
        {env && (
          <div className="flex flex-col gap-4 rounded-xl border bg-card p-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Name">
                <Input value={env.name} onChange={(e) => update({ name: e.target.value })} className="h-8" />
              </Field>
              <Field label="Id" hint="Used in links and secrets; fixed once created.">
                <Input value={env.id} disabled className="h-8 font-mono text-xs" />
              </Field>
            </div>
            <Field label="Description">
              <Textarea
                rows={2}
                value={env.description}
                onChange={(e) => update({ description: e.target.value })}
                placeholder="What runs there, how to reach it (VPN, port-forward...)"
              />
            </Field>
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium">Variables</span>
                <span className="text-xs text-muted-foreground">base URLs, test accounts, tokens, ids</span>
              </div>
              {env.vars.map((v, i) => (
                <div key={i} className="flex items-center gap-1.5">
                  <Input
                    value={v.key}
                    placeholder="name"
                    onChange={(e) => setVar(i, { key: e.target.value.replace(/[^\w-]/g, '') })}
                    className="h-8 w-48 font-mono text-xs"
                    aria-label="Variable name"
                    disabled={v.secret && v.secretSet}
                    title={v.secret && v.secretSet ? 'Clear the secret to rename it' : undefined}
                  />
                  {v.secret ? (
                    <SecretValue
                      envId={env.id}
                      name={v.key}
                      set={v.secretSet}
                      flush={save.flush}
                      onSaved={(list) =>
                        setEnvs((cur) =>
                          cur?.map((e) =>
                            e.id === env.id
                              ? {
                                  ...e,
                                  vars: e.vars.map((x) => ({
                                    ...x,
                                    secretSet: list.find((l) => l.id === env.id)?.vars.find((y) => y.key === x.key)?.secretSet,
                                  })),
                                }
                              : e,
                          ),
                        )
                      }
                    />
                  ) : (
                    <Input
                      value={v.value}
                      placeholder="value"
                      onChange={(e) => setVar(i, { value: e.target.value })}
                      className="h-8 flex-1 font-mono text-xs"
                      aria-label={`Value of ${v.key}`}
                    />
                  )}
                  <label className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground" title="Secret: encrypted and masked in reports">
                    <Switch
                      checked={v.secret}
                      onCheckedChange={(on) => setVar(i, { secret: on, value: on ? '' : v.value, secretSet: false })}
                      aria-label="Secret"
                    />
                    {v.secret ? <LockIcon className="size-3.5" /> : <KeyRoundIcon className="size-3.5 opacity-40" />}
                  </label>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-7"
                    aria-label="Remove the variable"
                    onClick={() => update({ vars: env.vars.filter((_, j) => j !== i) })}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </div>
              ))}
              <Button variant="ghost" size="xs" className="w-fit" onClick={() => update({ vars: [...env.vars, { key: '', value: '', secret: false }] })}>
                <PlusIcon /> Add variable
              </Button>
            </div>
            <div className="flex flex-col gap-1.5 rounded-md border p-3">
              <span className="text-sm font-medium">Browser sign-in</span>
              {env.signIn ? (
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <LogInIcon className="size-3.5 text-emerald-500" />
                  Kept {new Date(env.signIn.savedAt).toLocaleString()} for {env.signIn.sites.join(', ') || 'the sites'}; runs on {env.name} start signed in.
                  <Button
                    variant="outline"
                    size="xs"
                    className="ml-auto"
                    onClick={() =>
                      void del<E2eEnvironment[]>(`/api/e2e/environments/${env.id}/sign-in`).then((list) =>
                        setEnvs((cur) => cur?.map((e) => (e.id === env.id ? { ...e, signIn: list.find((l) => l.id === env.id)?.signIn } : e))),
                      )
                    }
                  >
                    Forget the sign-in
                  </Button>
                </div>
              ) : (
                <span className="text-xs text-muted-foreground">None. A Sign in step of a test keeps it here after you sign in once in the live browser.</span>
              )}
            </div>
            <div className="flex justify-end border-t pt-3">
              <Button
                variant="outline"
                size="sm"
                className="text-destructive"
                disabled={envs.length <= 1}
                onClick={() => {
                  if (confirm(`Delete the environment ${env.name} and its secrets?`)) {
                    const rest = envs.filter((e) => e.id !== env.id);
                    setEnvs(rest);
                    setSelected(rest[0]?.id);
                  }
                }}
              >
                <Trash2Icon /> Delete environment
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
