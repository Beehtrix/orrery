import { BracesIcon, ClipboardPasteIcon, CopyPlusIcon, CrosshairIcon, InfoIcon, PlusIcon, ShieldCheckIcon, Trash2Icon, XIcon } from 'lucide-react';
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { Field } from '@/components/layout';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { post, useLoad } from '../../api';
import {
  type Assertion,
  BROWSER_ACTIONS,
  type BrowserConfig,
  type E2eMeta,
  type Extraction,
  type HttpConfig,
  iconOf,
  type KeyValue,
  type McpConfig,
  newId,
  OPS,
  outputFields,
  type PageElement,
  type PageSource,
  type RabbitExpectConfig,
  type RabbitPublishConfig,
  type Step,
  type StepResult,
  TYPE_STYLE,
} from './model';
import { StatusIcon, StepResultView } from './RunView';
import { checkOf, PagePicker } from './PagePicker';

// ---------- variables ----------

interface VarInfo {
  name: string;
  source: string;
}

/** Variables the edited step can use, for the insert menus. */
export const VarsContext = createContext<{ vars: VarInfo[]; dynamic: string[] }>({ vars: [], dynamic: [] });

function insertAt(el: HTMLInputElement | HTMLTextAreaElement | null, current: string, text: string): string {
  if (!el) {
    return current + text;
  }
  const start = el.selectionStart ?? current.length;
  const end = el.selectionEnd ?? current.length;

  return current.slice(0, start) + text + current.slice(end);
}

function VarMenu({ onPick }: { onPick: (name: string) => void }) {
  const { vars, dynamic } = useContext(VarsContext);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" className="size-7 shrink-0 text-muted-foreground" title="Insert a variable" aria-label="Insert a variable">
          <BracesIcon className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-80 w-72">
        <DropdownMenuLabel>Variables</DropdownMenuLabel>
        {vars.length === 0 && (
          <div className="px-2 pb-1 text-xs text-muted-foreground">None yet. Add environment variables, test inputs, or extract values in earlier steps.</div>
        )}
        {vars.map((v) => (
          <DropdownMenuItem key={v.name} onSelect={() => onPick(v.name)}>
            <span className="font-mono text-xs">{v.name}</span>
            <span className="ml-auto truncate text-[11px] text-muted-foreground">{v.source}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Generated</DropdownMenuLabel>
        {dynamic.map((d) => (
          <DropdownMenuItem key={d} onSelect={() => onPick(d)}>
            <span className="font-mono text-xs">{d}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Input that takes `{{variables}}`, with a menu that inserts one at the cursor. */
export function VarInput({
  value,
  onChange,
  className,
  mono,
  ...rest
}: { value: string; onChange: (v: string) => void; className?: string; mono?: boolean } & Omit<React.ComponentProps<'input'>, 'value' | 'onChange'>) {
  const ref = useRef<HTMLInputElement>(null);

  return (
    <div className={cn('flex min-w-0 items-center gap-1', className)}>
      <Input ref={ref} value={value} onChange={(e) => onChange(e.target.value)} className={cn('h-8 text-sm', mono && 'font-mono text-xs')} {...rest} />
      <VarMenu onPick={(n) => onChange(insertAt(ref.current, value, `{{${n}}}`))} />
    </div>
  );
}

export function VarTextarea({
  value,
  onChange,
  rows = 6,
  placeholder,
  mono = true,
}: {
  value: string;
  onChange: (v: string) => void;
  rows?: number;
  placeholder?: string;
  mono?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  return (
    <div className="relative">
      <Textarea
        ref={ref}
        rows={rows}
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        className={cn('pr-9 [field-sizing:fixed]', mono && 'font-mono text-xs')}
      />
      <div className="absolute top-1 right-1">
        <VarMenu onPick={(n) => onChange(insertAt(ref.current, value, `{{${n}}}`))} />
      </div>
    </div>
  );
}

export function KeyValueEditor({
  rows,
  onChange,
  keyPlaceholder = 'Name',
  valuePlaceholder = 'Value',
  toggles = true,
}: {
  rows: KeyValue[];
  onChange: (rows: KeyValue[]) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  toggles?: boolean;
}) {
  const set = (i: number, patch: Partial<KeyValue>): void => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-1.5">
          {toggles && (
            <Switch
              checked={r.enabled !== false}
              onCheckedChange={(on) => set(i, { enabled: on })}
              aria-label="Enabled"
              title={r.enabled === false ? 'Disabled' : 'Enabled'}
            />
          )}
          <Input value={r.key} placeholder={keyPlaceholder} onChange={(e) => set(i, { key: e.target.value })} className="h-8 w-[38%] font-mono text-xs" />
          <VarInput value={r.value} placeholder={valuePlaceholder} onChange={(v) => set(i, { value: v })} className="flex-1" mono />
          <Button variant="ghost" size="icon-sm" className="size-7 shrink-0" aria-label="Remove" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            <XIcon className="size-3.5" />
          </Button>
        </div>
      ))}
      <Button variant="ghost" size="xs" className="w-fit" onClick={() => onChange([...rows, { key: '', value: '', enabled: true }])}>
        <PlusIcon /> Add
      </Button>
    </div>
  );
}

// ---------- checks ----------

function AssertionRows({
  rows,
  onChange,
  fields,
  emptyText,
}: {
  rows: Assertion[];
  onChange: (rows: Assertion[]) => void;
  fields: string[];
  emptyText: string;
}) {
  const listId = useRef(`paths-${newId()}`).current;
  const set = (i: number, patch: Partial<Assertion>): void => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="flex flex-col gap-2">
      <datalist id={listId}>
        {fields
          .filter((f) => !f.includes('<'))
          .map((f) => (
            <option key={f} value={f} />
          ))}
      </datalist>
      {rows.length === 0 && <div className="text-xs text-muted-foreground">{emptyText}</div>}
      {rows.map((a, i) => {
        const needsValue = OPS.find((o) => o.op === a.op)?.needsValue ?? true;

        return (
          <div key={a.id} className="flex flex-col gap-1.5 rounded-md border p-2">
            <div className="flex items-center gap-1.5">
              <Input
                value={a.path}
                list={listId}
                placeholder="Path, e.g. body.id"
                onChange={(e) => set(i, { path: e.target.value })}
                className="h-8 flex-1 font-mono text-xs"
                aria-label="Path"
              />
              <NativeSelect size="sm" value={a.op} onChange={(e) => set(i, { op: e.target.value as Assertion['op'] })} className="w-36" aria-label="Operator">
                {OPS.map((o) => (
                  <option key={o.op} value={o.op}>
                    {o.label}
                  </option>
                ))}
              </NativeSelect>
              <Button
                variant="ghost"
                size="icon-sm"
                className="size-7 shrink-0"
                aria-label="Remove the check"
                onClick={() => onChange(rows.filter((_, j) => j !== i))}
              >
                <Trash2Icon className="size-3.5" />
              </Button>
            </div>
            {needsValue && (
              <VarInput
                value={a.expected ?? ''}
                placeholder="Expected value (text, number, JSON or {{variable}})"
                onChange={(v) => set(i, { expected: v })}
                mono
              />
            )}
            <Input
              value={a.label ?? ''}
              placeholder="Description in the report (optional)"
              onChange={(e) => set(i, { label: e.target.value || undefined })}
              className="h-7 text-xs"
            />
          </div>
        );
      })}
    </div>
  );
}

function ExtractRows({ rows, onChange, fields }: { rows: Extraction[]; onChange: (rows: Extraction[]) => void; fields: string[] }) {
  const set = (i: number, patch: Partial<Extraction>): void => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const listId = useRef(`xpaths-${newId()}`).current;

  return (
    <div className="flex flex-col gap-2">
      <datalist id={listId}>
        {fields
          .filter((f) => !f.includes('<'))
          .map((f) => (
            <option key={f} value={f} />
          ))}
      </datalist>
      {rows.length === 0 && (
        <div className="text-xs text-muted-foreground">Save values of the output (an id, a token, a URL) as variables for the next steps.</div>
      )}
      {rows.map((x, i) => (
        <div key={x.id} className="flex items-center gap-1.5">
          <Input
            value={x.name}
            placeholder="Variable"
            onChange={(e) => set(i, { name: e.target.value.replace(/[^\w-]/g, '') })}
            className="h-8 w-[30%] font-mono text-xs text-pink-500"
            aria-label="Variable name"
          />
          <span className="text-xs text-muted-foreground">=</span>
          <Input
            value={x.path}
            list={listId}
            placeholder="Path, e.g. body.id"
            onChange={(e) => set(i, { path: e.target.value })}
            className="h-8 flex-1 font-mono text-xs"
            aria-label="Path"
          />
          <Input
            value={x.regex ?? ''}
            placeholder="Regex (optional)"
            onChange={(e) => set(i, { regex: e.target.value || undefined })}
            className="h-8 w-[24%] font-mono text-xs"
            aria-label="Regex"
          />
          <Button variant="ghost" size="icon-sm" className="size-7 shrink-0" aria-label="Remove" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            <XIcon className="size-3.5" />
          </Button>
        </div>
      ))}
      <Button variant="ghost" size="xs" className="w-fit" onClick={() => onChange([...rows, { id: newId(), name: '', path: '' }])}>
        <PlusIcon /> Add variable
      </Button>
    </div>
  );
}

const QUICK_CHECKS: Partial<Record<Step['type'], Omit<Assertion, 'id'>[]>> = {
  http: [
    { path: 'status', op: 'eq', expected: '200' },
    { path: 'status', op: 'lt', expected: '400' },
    { path: 'body', op: 'exists' },
    { path: 'durationMs', op: 'lt', expected: '2000' },
  ],
  browser: [
    { path: 'visible', op: 'eq', expected: 'true' },
    { path: 'text', op: 'contains', expected: '' },
    { path: 'url', op: 'contains', expected: '' },
    { path: 'title', op: 'eq', expected: '' },
  ],
  mcp: [
    { path: 'isError', op: 'eq', expected: 'false' },
    { path: 'json.rowCount', op: 'gt', expected: '0' },
    { path: 'text', op: 'contains', expected: '' },
  ],
  command: [
    { path: 'exitCode', op: 'eq', expected: '0' },
    { path: 'stdout', op: 'contains', expected: '' },
  ],
  'rabbit-publish': [{ path: 'routed', op: 'eq', expected: 'true' }],
  'rabbit-expect': [{ path: 'message.body', op: 'exists' }],
};

// ---------- per type ----------

function CurlImport({ onImport }: { onImport: (c: HttpConfig) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState<string>();

  return (
    <>
      <Button variant="outline" size="xs" onClick={() => setOpen(true)}>
        <ClipboardPasteIcon /> Import cURL
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Import a cURL command</DialogTitle>
            <DialogDescription>
              Paste a command, e.g. from the browser DevTools (Copy as cURL) or API docs. It replaces the request of this step.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            autoFocus
            rows={10}
            className="font-mono text-xs [field-sizing:fixed]"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="curl 'https://...' -H 'accept: application/json'"
          />
          {error && <div className="text-xs text-destructive">{error}</div>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                setError(undefined);
                post<HttpConfig>('/api/e2e/parse-curl', { text })
                  .then((c) => {
                    onImport(c);
                    setOpen(false);
                    setText('');
                  })
                  .catch((e: Error) => setError(e.message));
              }}
            >
              Import
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function HttpForm({ c, set }: { c: HttpConfig; set: (c: HttpConfig) => void }) {
  const [section, setSection] = useState<'params' | 'headers' | 'auth' | 'body'>(c.body.mode !== 'none' ? 'body' : 'headers');
  const count = (rows: KeyValue[]): string => (rows.filter((r) => r.key).length ? ` (${rows.filter((r) => r.key).length})` : '');

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-1.5">
        <NativeSelect size="sm" value={c.method} onChange={(e) => set({ ...c, method: e.target.value })} className="w-28 font-mono" aria-label="Method">
          {['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].map((m) => (
            <option key={m}>{m}</option>
          ))}
        </NativeSelect>
        <VarInput value={c.url} onChange={(url) => set({ ...c, url })} placeholder="{{baseUrl}}/api/orders" className="flex-1" mono aria-label="URL" />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex gap-1">
          {(['params', 'headers', 'auth', 'body'] as const).map((s) => (
            <Button key={s} variant={section === s ? 'secondary' : 'ghost'} size="xs" onClick={() => setSection(s)}>
              {s === 'params'
                ? `Query${count(c.query)}`
                : s === 'headers'
                  ? `Headers${count(c.headers)}`
                  : s === 'auth'
                    ? `Auth${c.auth.type !== 'none' ? ' •' : ''}`
                    : `Body${c.body.mode !== 'none' ? ' •' : ''}`}
            </Button>
          ))}
        </div>
        <CurlImport onImport={set} />
      </div>
      {section === 'params' && <KeyValueEditor rows={c.query} onChange={(query) => set({ ...c, query })} />}
      {section === 'headers' && <KeyValueEditor rows={c.headers} onChange={(headers) => set({ ...c, headers })} keyPlaceholder="Header" />}
      {section === 'auth' && (
        <div className="flex flex-col gap-2">
          <NativeSelect
            size="sm"
            value={c.auth.type}
            onChange={(e) => set({ ...c, auth: { ...c.auth, type: e.target.value as HttpConfig['auth']['type'] } })}
            aria-label="Authentication"
          >
            <option value="none">No authentication</option>
            <option value="bearer">Bearer token</option>
            <option value="basic">Basic (user and password)</option>
          </NativeSelect>
          {c.auth.type === 'bearer' && (
            <VarInput
              value={c.auth.token ?? ''}
              onChange={(token) => set({ ...c, auth: { ...c.auth, token } })}
              placeholder="{{token}} (keep tokens in a secret environment variable)"
              mono
            />
          )}
          {c.auth.type === 'basic' && (
            <>
              <VarInput value={c.auth.username ?? ''} onChange={(username) => set({ ...c, auth: { ...c.auth, username } })} placeholder="User" mono />
              <VarInput value={c.auth.password ?? ''} onChange={(password) => set({ ...c, auth: { ...c.auth, password } })} placeholder="{{password}}" mono />
            </>
          )}
        </div>
      )}
      {section === 'body' && (
        <div className="flex flex-col gap-2">
          <NativeSelect
            size="sm"
            value={c.body.mode}
            onChange={(e) => set({ ...c, body: { ...c.body, mode: e.target.value as HttpConfig['body']['mode'] } })}
            aria-label="Body type"
          >
            <option value="none">No body</option>
            <option value="json">JSON</option>
            <option value="text">Text / XML</option>
            <option value="form">Form (one key=value per line)</option>
          </NativeSelect>
          {c.body.mode !== 'none' && (
            <>
              <VarTextarea
                rows={10}
                value={c.body.text}
                onChange={(text) => set({ ...c, body: { ...c.body, text } })}
                placeholder={c.body.mode === 'json' ? '{\n  "name": "{{customer}}"\n}' : ''}
              />
              {c.body.mode === 'json' && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="w-fit"
                  onClick={() => {
                    try {
                      set({ ...c, body: { ...c.body, text: JSON.stringify(JSON.parse(c.body.text), null, 2) } });
                    } catch {
                      // Not valid JSON yet (placeholders without quotes): left as typed.
                    }
                  }}
                >
                  Format JSON
                </Button>
              )}
            </>
          )}
        </div>
      )}
      <label className="flex items-center gap-2 text-sm">
        <Switch checked={c.followRedirects} onCheckedChange={(on) => set({ ...c, followRedirects: on })} /> Follow redirects
      </label>
    </div>
  );
}

function BrowserForm({ c, set, onPickClick }: { c: BrowserConfig; set: (c: BrowserConfig) => void; onPickClick: () => void }) {
  const needsSelector = !['navigate', 'login', 'waitUrl', 'evaluate'].includes(c.action);
  const selectorOptional = ['press', 'wait', 'screenshot', 'read'].includes(c.action);

  return (
    <div className="flex flex-col gap-3">
      <Field label="Action">
        <NativeSelect size="sm" value={c.action} onChange={(e) => set({ ...c, action: e.target.value as BrowserConfig['action'] })}>
          {BROWSER_ACTIONS.map((a) => (
            <option key={a.action} value={a.action}>
              {a.label}: {a.hint}
            </option>
          ))}
        </NativeSelect>
      </Field>
      {c.action === 'login' && (
        <>
          <Field label="Page that needs the sign-in">
            <VarInput value={c.url ?? ''} onChange={(url) => set({ ...c, url })} placeholder="{{baseUrl}}/" mono />
          </Field>
          <Field
            label="Signed in when the URL matches (optional)"
            hint="Glob like **/dashboard** or /regex/. Leave empty: signed in once back on this site, off any sign-in page, with no password field."
          >
            <VarInput value={c.doneUrl ?? ''} onChange={(doneUrl) => set({ ...c, doneUrl: doneUrl || undefined })} placeholder="**/dashboard**" mono />
          </Field>
          <Field label="Or when this element shows (optional)">
            <VarInput
              value={c.doneSelector ?? ''}
              onChange={(doneSelector) => set({ ...c, doneSelector: doneSelector || undefined })}
              placeholder='role=button[name="Sign out"]'
              mono
            />
          </Field>
          <label className="flex items-start gap-2 text-sm">
            <Switch checked={c.keepSession !== false} onCheckedChange={(on) => set({ ...c, keepSession: on ? undefined : false })} className="mt-0.5" />
            <span>
              Remember the sign-in for the next runs on this environment
              <span className="block text-xs text-muted-foreground">Cookies and storage are kept encrypted; forget them in Environments.</span>
            </span>
          </label>
          <div className="flex items-start gap-2 rounded-md bg-sky-500/10 p-2 text-xs text-sky-800 dark:text-sky-200">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
            The run opens the page. If it is not signed in, the run pauses and the report shows the live browser: click and type in it to sign in (SSO, MFA...).
            The run goes on by itself once you are signed in (or click I am signed in). Waits up to 10 minutes, or the step timeout.
          </div>
        </>
      )}
      {(c.action === 'navigate' || c.action === 'waitUrl') && (
        <Field label={c.action === 'navigate' ? 'URL' : 'URL (glob like **/orders/** or /regex/)'}>
          <VarInput
            value={c.url ?? ''}
            onChange={(url) => set({ ...c, url })}
            placeholder={c.action === 'navigate' ? '{{baseUrl}}/orders' : '**/orders/**'}
            mono
          />
        </Field>
      )}
      {c.action === 'navigate' && (
        <label className="flex items-start gap-2 text-sm">
          <Switch checked={c.signIn !== 'off'} onCheckedChange={(on) => set({ ...c, signIn: on ? undefined : 'off' })} className="mt-0.5" />
          <span>
            Pause for me to sign in when the page sends me to a sign-in page
            <span className="block text-xs text-muted-foreground">
              The run shows its browser live; once you are signed in it goes on from this page. The sign-in is kept for the next runs on the environment.
            </span>
          </span>
        </label>
      )}
      {(c.action === 'navigate' || (c.action === 'wait' && !c.selector)) && (
        <Field label="Wait until">
          <NativeSelect
            size="sm"
            value={c.waitUntil ?? (c.action === 'navigate' ? 'load' : 'networkidle')}
            onChange={(e) => set({ ...c, waitUntil: e.target.value as BrowserConfig['waitUntil'] })}
          >
            <option value="load">Page loaded</option>
            <option value="domcontentloaded">DOM ready</option>
            <option value="networkidle">Network idle (SPAs)</option>
            {c.action === 'navigate' && <option value="commit">Response received</option>}
          </NativeSelect>
        </Field>
      )}
      {needsSelector && (
        <Field
          label={`Element${selectorOptional ? ' (optional)' : ''}`}
          hint={
            c.action === 'read' ? (
              <>
                Leave empty to check all the text of the page (<code>text</code> contains ...). Otherwise pick the element, or write CSS (<code>#save</code>),{' '}
                <code>text=Save</code>, <code>role=button[name="Save"]</code> or XPath.
              </>
            ) : (
              <>
                Pick it from the page, or write CSS (<code>#save</code>), text (<code>text=Save</code>), role (<code>role=button[name="Save"]</code>), test id (
                <code>[data-testid=save]</code>) or XPath.
              </>
            )
          }
        >
          <div className="flex items-center gap-1.5">
            <VarInput
              value={c.selector ?? ''}
              onChange={(selector) => set({ ...c, selector })}
              placeholder='role=button[name="Save"]'
              className="flex-1"
              mono
            />
            <Button
              variant="outline"
              size="xs"
              className="shrink-0"
              onClick={onPickClick}
              title="Search the elements of the page the earlier steps ended on and pick one"
            >
              <CrosshairIcon /> Pick from the page
            </Button>
          </div>
        </Field>
      )}
      {(c.action === 'fill' || c.action === 'select') && (
        <Field label={c.action === 'fill' ? 'Text' : 'Option value or label'}>
          <VarInput value={c.value ?? ''} onChange={(value) => set({ ...c, value })} mono />
        </Field>
      )}
      {c.action === 'press' && (
        <Field label="Key" hint="Enter, Tab, Escape, ArrowDown, Control+A...">
          <Input value={c.key ?? ''} onChange={(e) => set({ ...c, key: e.target.value })} className="h-8 font-mono text-xs" placeholder="Enter" />
        </Field>
      )}
      {c.action === 'wait' && c.selector && (
        <Field label="Until the element is">
          <NativeSelect size="sm" value={c.state ?? 'visible'} onChange={(e) => set({ ...c, state: e.target.value as BrowserConfig['state'] })}>
            <option value="visible">visible</option>
            <option value="hidden">hidden</option>
            <option value="attached">in the page</option>
            <option value="detached">removed</option>
          </NativeSelect>
        </Field>
      )}
      {c.action === 'screenshot' && (
        <label className="flex items-center gap-2 text-sm">
          <Switch checked={!!c.fullPage} onCheckedChange={(on) => set({ ...c, fullPage: on })} /> Whole page (not only the visible part)
        </label>
      )}
      {c.action === 'evaluate' && (
        <Field label="Script (runs in the page; return a value to assert on it as result)">
          <VarTextarea
            rows={8}
            value={c.script ?? ''}
            onChange={(script) => set({ ...c, script })}
            placeholder="return document.querySelectorAll('tr.order').length;"
          />
        </Field>
      )}
      <div className="flex items-start gap-2 rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">
        <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
        Steps share one browser per run, so a sign-in stays for the next steps. A screenshot is kept after each browser step (Test settings).
        {c.action === 'read' && ' Checks on an element wait until they pass (up to 10 s, or the step timeout), so content that loads after a click is found.'}
      </div>
    </div>
  );
}

interface ToolInfo {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, { type?: string; description?: string; default?: unknown }>; required?: string[] };
  readOnly: boolean;
}

function McpForm({ c, set, meta }: { c: McpConfig; set: (c: McpConfig) => void; meta?: E2eMeta }) {
  const tools = useLoad<ToolInfo[]>(c.server ? `/api/e2e/meta/mcp/${encodeURIComponent(c.server)}/tools` : undefined);
  const tool = tools.data?.find((t) => t.name === c.tool);
  const props = Object.entries(tool?.inputSchema?.properties ?? {});
  const template = (): string =>
    JSON.stringify(
      Object.fromEntries(
        props.map(([k, p]) => [
          k,
          p.default ??
            (p.type === 'number' || p.type === 'integer' ? 0 : p.type === 'boolean' ? false : p.type === 'array' ? [] : p.type === 'object' ? {} : ''),
        ]),
      ),
      null,
      2,
    );
  let argsError: string | undefined;
  try {
    // Placeholders inside strings are valid JSON; unquoted ones are checked when the step runs.
    JSON.parse(c.args.replace(/\{\{[^{}]+\}\}/g, '0') || '{}');
  } catch (e) {
    argsError = (e as Error).message;
  }

  return (
    <div className="flex flex-col gap-3">
      <Field label="Server">
        <NativeSelect size="sm" value={c.server} onChange={(e) => set({ ...c, server: e.target.value })}>
          <option value="">Choose an MCP server</option>
          {meta?.mcpServers.map((s) => (
            <option key={s.name} value={s.name} disabled={!s.enabled}>
              {s.title ?? s.name}
              {s.envTag !== 'none' ? ` [${s.envTag}]` : ''} {s.state !== 'connected' ? `(${s.state})` : ''}
            </option>
          ))}
        </NativeSelect>
      </Field>
      {c.server && (
        <Field label="Tool">
          <NativeSelect size="sm" value={c.tool} onChange={(e) => set({ ...c, tool: e.target.value })} disabled={tools.loading}>
            <option value="">{tools.loading ? 'Loading tools...' : 'Choose a tool'}</option>
            {c.tool && !tools.data?.some((t) => t.name === c.tool) && <option value={c.tool}>{c.tool}</option>}
            {tools.data?.map((t) => (
              <option key={t.name} value={t.name}>
                {t.name}
                {t.readOnly ? '' : ' (can change data)'}
              </option>
            ))}
          </NativeSelect>
          {tools.error && <span className="text-xs text-destructive">{tools.error}</span>}
        </Field>
      )}
      {tool?.description && (
        <div className="max-h-28 overflow-auto rounded-md bg-muted/50 p-2 text-xs whitespace-pre-wrap text-muted-foreground">{tool.description}</div>
      )}
      <Field label="Arguments (JSON)">
        <VarTextarea rows={8} value={c.args} onChange={(args) => set({ ...c, args })} />
        {argsError && <span className="text-xs text-amber-600 dark:text-amber-400">Not valid JSON yet: {argsError}</span>}
      </Field>
      {props.length > 0 && (
        <div className="flex flex-col gap-1 rounded-md border p-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-medium">Parameters</span>
            <Button variant="ghost" size="xs" onClick={() => set({ ...c, args: template() })}>
              <CopyPlusIcon /> Fill a template
            </Button>
          </div>
          {props.map(([k, p]) => (
            <div key={k} className="flex gap-2">
              <code className="shrink-0">
                {k}
                {tool?.inputSchema?.required?.includes(k) ? '*' : ''}
              </code>
              <span className="text-muted-foreground">
                {p.type}
                {p.description ? ` · ${p.description}` : ''}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function RabbitConnection({ value, onChange, meta }: { value: string; onChange: (id: string) => void; meta?: E2eMeta }) {
  return (
    <Field
      label="Connection"
      hint={meta?.rabbitConnections.length ? 'Started automatically when the step runs.' : 'Add a connection on the RabbitMQ page first.'}
    >
      <NativeSelect size="sm" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose a RabbitMQ connection</option>
        {meta?.rabbitConnections.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name} ({r.state})
          </option>
        ))}
      </NativeSelect>
    </Field>
  );
}

function RabbitPublishForm({ c, set, meta }: { c: RabbitPublishConfig; set: (c: RabbitPublishConfig) => void; meta?: E2eMeta }) {
  return (
    <div className="flex flex-col gap-3">
      <RabbitConnection value={c.connectionId} onChange={(connectionId) => set({ ...c, connectionId })} meta={meta} />
      <div className="grid grid-cols-2 gap-2">
        <Field label="Virtual host">
          <VarInput value={c.vhost} onChange={(vhost) => set({ ...c, vhost })} mono />
        </Field>
        <Field label="Content type">
          <Input value={c.contentType} onChange={(e) => set({ ...c, contentType: e.target.value })} className="h-8 font-mono text-xs" />
        </Field>
        <Field label="Exchange (empty = default)">
          <VarInput value={c.exchange} onChange={(exchange) => set({ ...c, exchange })} mono />
        </Field>
        <Field label="Routing key">
          <VarInput value={c.routingKey} onChange={(routingKey) => set({ ...c, routingKey })} mono />
        </Field>
      </div>
      <Field label="Headers (JSON)">
        <VarTextarea rows={3} value={c.headers} onChange={(headers) => set({ ...c, headers })} />
      </Field>
      <Field label="Payload">
        <VarTextarea rows={10} value={c.payload} onChange={(payload) => set({ ...c, payload })} />
      </Field>
    </div>
  );
}

function RabbitExpectForm({ c, set, meta }: { c: RabbitExpectConfig; set: (c: RabbitExpectConfig) => void; meta?: E2eMeta }) {
  return (
    <div className="flex flex-col gap-3">
      <RabbitConnection value={c.connectionId} onChange={(connectionId) => set({ ...c, connectionId })} meta={meta} />
      <div className="grid grid-cols-2 gap-2">
        <Field label="Virtual host">
          <VarInput value={c.vhost} onChange={(vhost) => set({ ...c, vhost })} mono />
        </Field>
        <Field label="Queue">
          <VarInput value={c.queue} onChange={(queue) => set({ ...c, queue })} mono />
        </Field>
      </div>
      <div className="flex items-start gap-2 rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">
        <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
        The queue is watched from the start of the run (without consuming its messages), so a message caused by an earlier step is found. The step waits up to
        its timeout (Options).
      </div>
      <Field label="The message must match">
        <AssertionRows
          rows={c.where}
          onChange={(where) => set({ ...c, where })}
          fields={['body', 'body.<field>', 'headers.<name>', 'routingKey', 'exchange']}
          emptyText="No conditions: the first new message on the queue matches."
        />
        <Button
          variant="ghost"
          size="xs"
          className="w-fit"
          onClick={() => set({ ...c, where: [...c.where, { id: newId(), path: 'body.', op: 'eq', expected: '' }] })}
        >
          <PlusIcon /> Add condition
        </Button>
      </Field>
    </div>
  );
}

function ConfigForm({ step, set, meta, onPickClick }: { step: Step; set: (config: Step['config']) => void; meta?: E2eMeta; onPickClick: () => void }) {
  const c = step.config;
  switch (step.type) {
    case 'http':
      return <HttpForm c={c} set={set} />;
    case 'browser':
      return <BrowserForm c={c} set={set} onPickClick={onPickClick} />;
    case 'mcp':
      return <McpForm c={c} set={set} meta={meta} />;
    case 'rabbit-publish':
      return <RabbitPublishForm c={c} set={set} meta={meta} />;
    case 'rabbit-expect':
      return <RabbitExpectForm c={c} set={set} meta={meta} />;
    case 'command':
      return (
        <div className="flex flex-col gap-3">
          <Field
            label="Command"
            hint={`Runs with ${navigator.platform.startsWith('Win') ? 'PowerShell (or bash in the container)' : 'bash'} where Orrery runs. Output: exitCode, stdout, stderr, json.`}
          >
            <VarTextarea rows={8} value={c.command} onChange={(command) => set({ ...c, command })} placeholder="kubectl get pods -n my-namespace -o json" />
          </Field>
          <Field label="Working folder (optional)">
            <VarInput value={c.cwd ?? ''} onChange={(cwd) => set({ ...c, cwd: cwd || undefined })} mono />
          </Field>
        </div>
      );
    case 'wait':
      return (
        <Field label="Seconds">
          <Input type="number" min={0} max={3600} value={c.seconds} onChange={(e) => set({ seconds: Number(e.target.value) })} className="h-8 w-32" />
        </Field>
      );
    case 'set':
      return (
        <Field label="Variables" hint="Values take variables and generated values, e.g. order-{{$randomString}}; numbers and JSON are typed.">
          <KeyValueEditor rows={c.vars} onChange={(vars) => set({ vars })} keyPlaceholder="name" valuePlaceholder="value" toggles={false} />
        </Field>
      );
    case 'manual':
      return (
        <Field label="What the person checks" hint="The run pauses here and asks you to mark it passed or failed, with a note and pasted screenshots.">
          <VarTextarea
            rows={6}
            mono={false}
            value={c.instructions}
            onChange={(instructions) => set({ instructions })}
            placeholder="Open the inbox of {{email}} and check the welcome email arrived."
          />
        </Field>
      );
  }
}

// ---------- inspector ----------

export type InspectorTab = 'config' | 'checks' | 'options' | 'result';

// Same as UNTRUSTED_CERT in server/e2e/runner.ts.
const UNTRUSTED_CERT = /ERR_CERT_|CERT_AUTHORITY|UNABLE_TO_(GET_ISSUER|VERIFY_LEAF)|SELF_SIGNED_CERT|unable to verify the first certificate/i;

export function Inspector({
  step,
  index,
  onChange,
  meta,
  result,
  runId,
  tab,
  onTab,
  actions,
  pageSources,
  onAddCheck,
  onAcceptCertificate,
}: {
  step: Step;
  index: number;
  onChange: (s: Step) => void;
  meta?: E2eMeta;
  result?: StepResult;
  runId?: string;
  tab: InspectorTab;
  onTab: (t: InspectorTab) => void;
  actions: ReactNode;
  /** Pages the earlier browser steps of the last runs kept, nearest first. */
  pageSources: PageSource[];
  /** Adds a Check element step for the picked element, after this step. */
  onAddCheck: (afterIndex: number, element: PageElement) => void;
  /** Set while the test rejects invalid certificates: turns them on and runs the step again. */
  onAcceptCertificate?: () => void;
}) {
  const Icon = iconOf(step);
  const fields = outputFields(step);
  const [notice, setNotice] = useState<string>();
  const [picking, setPicking] = useState<'selector' | 'check'>();
  useEffect(() => {
    setNotice(undefined);
    setPicking(undefined);
  }, [step.id]);
  const quick = QUICK_CHECKS[step.type] ?? [];
  const noChecks = step.type === 'wait' || step.type === 'manual';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b p-3">
        <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-md [&_svg]:size-4', TYPE_STYLE[step.type].color)}>
          <Icon />
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          <Input
            value={step.title}
            onChange={(e) => onChange({ ...step, title: e.target.value })}
            className="h-7 border-transparent px-1 font-medium shadow-none hover:border-input"
            aria-label="Step name"
          />
          <span className="px-1 text-[11px] text-muted-foreground">
            Step {index + 1} · {TYPE_STYLE[step.type].label}
          </span>
        </div>
        {actions}
      </div>
      <Tabs value={tab} onValueChange={(v) => onTab(v as InspectorTab)} className="min-h-0 flex-1 gap-0">
        <TabsList className="mx-3 mt-3 w-[calc(100%-1.5rem)]">
          <TabsTrigger value="config">Configure</TabsTrigger>
          {!noChecks && (
            <TabsTrigger value="checks">
              Checks
              {step.assertions.length + step.extract.length > 0 && (
                <Badge variant="secondary" className="px-1 py-0 text-[10px]">
                  {step.assertions.length + step.extract.length}
                </Badge>
              )}
            </TabsTrigger>
          )}
          <TabsTrigger value="options">Options</TabsTrigger>
          <TabsTrigger value="result">Result {result && <StatusIcon status={result.status} className="size-3.5" />}</TabsTrigger>
        </TabsList>
        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <TabsContent value="config">
            <ConfigForm step={step} set={(config) => onChange({ ...step, config })} meta={meta} onPickClick={() => setPicking('selector')} />
          </TabsContent>
          <TabsContent value="checks" className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium">Assertions</span>
                <span className="text-[11px] text-muted-foreground">All must pass for the step to pass</span>
              </div>
              <AssertionRows
                rows={step.assertions}
                onChange={(assertions) => onChange({ ...step, assertions })}
                fields={fields}
                emptyText="No assertions: the step passes when it runs without an error."
              />
              <div className="flex flex-wrap gap-1">
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => onChange({ ...step, assertions: [...step.assertions, { id: newId(), path: '', op: 'eq', expected: '' }] })}
                >
                  <PlusIcon /> Add assertion
                </Button>
                {quick.map((q) => (
                  <Button
                    key={`${q.path}${q.op}${q.expected}`}
                    variant="outline"
                    size="xs"
                    className="font-mono text-[11px]"
                    onClick={() => onChange({ ...step, assertions: [...step.assertions, { ...q, id: newId() }] })}
                  >
                    {q.path} {OPS.find((o) => o.op === q.op)?.label} {q.expected}
                  </Button>
                ))}
              </div>
              {fields.length > 0 && (
                <div className="text-[11px] text-muted-foreground">
                  Output: {fields.join(', ')}. Run the step once to pick values from its real output (Result tab).
                </div>
              )}
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium">Save as variables</span>
              <ExtractRows rows={step.extract} onChange={(extract) => onChange({ ...step, extract })} fields={fields} />
            </div>
          </TabsContent>
          <TabsContent value="options" className="flex flex-col gap-4">
            <div className="grid grid-cols-3 gap-2">
              <Field label="Timeout (s)" hint="Empty: test default">
                <Input
                  type="number"
                  min={1}
                  max={3600}
                  value={step.timeoutSec ?? ''}
                  onChange={(e) => onChange({ ...step, timeoutSec: e.target.value ? Number(e.target.value) : undefined })}
                  className="h-8"
                />
              </Field>
              <Field label="Attempts" hint="Retries until it passes">
                <Input
                  type="number"
                  min={1}
                  max={100}
                  value={step.retry?.attempts ?? 1}
                  onChange={(e) => {
                    const attempts = Number(e.target.value);
                    onChange({ ...step, retry: attempts > 1 ? { attempts, intervalSec: step.retry?.intervalSec ?? 5 } : undefined });
                  }}
                  className="h-8"
                />
              </Field>
              <Field label="Between (s)">
                <Input
                  type="number"
                  min={0}
                  max={600}
                  disabled={!step.retry}
                  value={step.retry?.intervalSec ?? 5}
                  onChange={(e) => step.retry && onChange({ ...step, retry: { ...step.retry, intervalSec: Number(e.target.value) } })}
                  className="h-8"
                />
              </Field>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <Switch checked={!!step.continueOnFail} onCheckedChange={(on) => onChange({ ...step, continueOnFail: on || undefined })} className="mt-0.5" />
              <span>
                Keep going when it fails
                <span className="block text-xs text-muted-foreground">The failure is reported, the next steps still run.</span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <Switch checked={!!step.alwaysRun} onCheckedChange={(on) => onChange({ ...step, alwaysRun: on || undefined })} className="mt-0.5" />
              <span>
                Always run (cleanup)
                <span className="block text-xs text-muted-foreground">Runs even after an earlier failure, e.g. to delete test data.</span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <Switch checked={!!step.disabled} onCheckedChange={(on) => onChange({ ...step, disabled: on || undefined })} className="mt-0.5" />
              <span>
                Disabled
                <span className="block text-xs text-muted-foreground">Kept in the design but skipped by the runs.</span>
              </span>
            </label>
            <Field label="Notes (shown in the report)">
              <Textarea rows={3} value={step.notes ?? ''} onChange={(e) => onChange({ ...step, notes: e.target.value || undefined })} />
            </Field>
          </TabsContent>
          <TabsContent value="result">
            {notice && (
              <Alert variant="info" className="mb-3">
                <AlertDescription>{notice}</AlertDescription>
              </Alert>
            )}
            {result && runId ? (
              <div className="flex flex-col gap-3">
                {onAcceptCertificate && step.type === 'browser' && result.status === 'failed' && UNTRUSTED_CERT.test(result.error ?? '') && (
                  <Alert variant="warning">
                    <AlertDescription className="flex flex-wrap items-center gap-2">
                      <span className="flex-1">The browser does not trust the certificate of this site. Accept it for this test and continue?</span>
                      <Button size="xs" onClick={onAcceptCertificate}>
                        <ShieldCheckIcon /> Accept the certificate and run again
                      </Button>
                    </AlertDescription>
                  </Alert>
                )}
                {result.page && step.type === 'browser' && (
                  <div className="flex flex-wrap items-center gap-2 rounded-md border border-dashed p-2 text-xs text-muted-foreground">
                    <CrosshairIcon className="size-3.5 shrink-0" />
                    <span className="flex-1">The page after this step has {result.page.elements} elements. Search them instead of writing selectors.</span>
                    <Button size="xs" variant="outline" onClick={() => setPicking('check')}>
                      <PlusIcon /> Add a check from the page
                    </Button>
                  </div>
                )}
                <StepResultView
                  runId={runId}
                  result={result}
                  outputActions={
                    noChecks
                      ? undefined
                      : {
                          onAssert: (path, value) => {
                            const expected = typeof value === 'object' ? JSON.stringify(value) : String(value);
                            onChange({ ...step, assertions: [...step.assertions, { id: newId(), path, op: value === null ? 'exists' : 'eq', expected }] });
                            setNotice(`Added the check ${path} equals ${expected.length > 60 ? `${expected.slice(0, 60)}...` : expected}.`);
                          },
                          onExtract: (path) => {
                            const name = (path.match(/([A-Za-z_][\w]*)\W*$/)?.[1] ?? 'value').replace(/^(body|json|message)$/, 'value');
                            onChange({ ...step, extract: [...step.extract, { id: newId(), name, path }] });
                            setNotice(`Saved ${path} as {{${name}}} for the next steps.`);
                          },
                        }
                  }
                />
              </div>
            ) : (
              <div className="text-sm text-muted-foreground">
                Not run yet. Use Run step (play button on the node) to try it against the selected environment.
              </div>
            )}
          </TabsContent>
        </div>
      </Tabs>
      <PagePicker
        open={!!picking}
        onClose={() => setPicking(undefined)}
        sources={
          picking === 'check' && result?.page && runId ? [{ stepId: step.id, title: step.title, runId, index, elements: result.page.elements }] : pageSources
        }
        title={picking === 'check' ? 'Add a check from the page' : 'Pick an element of the page'}
        hint={
          picking === 'check'
            ? 'Click the element to check. A Check element step with its text (or value) is added after this step.'
            : step.type === 'browser' && (step.config as BrowserConfig).action === 'read'
              ? 'Click the element. Its text (or value) is added as a check, so you can run it as is.'
              : undefined
        }
        onPick={(el) => {
          if (picking === 'check') {
            onAddCheck(index, el);
          } else {
            const c = step.config as BrowserConfig;
            const check = checkOf(el);
            const asserts =
              c.action === 'read' && !step.assertions.some((x) => x.path === check.path)
                ? [...step.assertions, { id: newId(), path: check.path, op: 'eq' as const, expected: check.expected }]
                : step.assertions;
            onChange({ ...step, config: { ...c, selector: el.selector }, assertions: asserts });
          }
          setPicking(undefined);
        }}
      />
    </div>
  );
}
