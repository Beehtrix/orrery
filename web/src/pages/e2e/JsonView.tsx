import { ChevronDownIcon, ChevronRightIcon, CopyIcon, ListChecksIcon, VariableIcon } from 'lucide-react';
import { useState } from 'react';
import { cn } from '@/lib/utils';

export interface PathActions {
  onAssert?: (path: string, value: unknown) => void;
  onExtract?: (path: string, value: unknown) => void;
}

const childPath = (parent: string, key: string | number): string =>
  typeof key === 'number'
    ? `${parent}[${key}]`
    : /^[A-Za-z_$][\w$-]*$/.test(key)
      ? parent
        ? `${parent}.${key}`
        : key
      : `${parent}["${key.replace(/"/g, '\\"')}"]`;

function Scalar({ value }: { value: unknown }) {
  if (value === null) {
    return <span className="text-muted-foreground">null</span>;
  }
  if (typeof value === 'string') {
    return <span className="break-all text-emerald-600 dark:text-emerald-400">"{value.length > 400 ? `${value.slice(0, 400)}...` : value}"</span>;
  }
  if (typeof value === 'number') {
    return <span className="text-sky-600 dark:text-sky-400">{value}</span>;
  }
  if (typeof value === 'boolean') {
    return <span className="text-violet-600 dark:text-violet-400">{String(value)}</span>;
  }

  return <span className="text-muted-foreground">{String(value)}</span>;
}

function Actions({ path, value, actions }: { path: string; value: unknown; actions: PathActions }) {
  const btn =
    'inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground [&_svg]:size-3';

  return (
    <span className="ml-2 hidden shrink-0 items-center gap-0.5 group-hover/row:inline-flex">
      {actions.onAssert && (
        <button
          data-slot="e2e-button"
          type="button"
          className={btn}
          title={`Assert on ${path}`}
          aria-label={`Assert on ${path}`}
          onClick={() => actions.onAssert!(path, value)}
        >
          <ListChecksIcon />
        </button>
      )}
      {actions.onExtract && (
        <button
          data-slot="e2e-button"
          type="button"
          className={btn}
          title={`Save ${path} as a variable`}
          aria-label={`Extract ${path}`}
          onClick={() => actions.onExtract!(path, value)}
        >
          <VariableIcon />
        </button>
      )}
      <button
        data-slot="e2e-button"
        type="button"
        className={btn}
        title="Copy the path"
        aria-label={`Copy ${path}`}
        onClick={() => void navigator.clipboard.writeText(path)}
      >
        <CopyIcon />
      </button>
    </span>
  );
}

function Node({ name, value, path, depth, actions }: { name?: string | number; value: unknown; path: string; depth: number; actions: PathActions }) {
  const isObj = value !== null && typeof value === 'object';
  const entries = isObj ? (Array.isArray(value) ? value.map((v, i) => [i, v] as const) : Object.entries(value as Record<string, unknown>)) : [];
  const [open, setOpen] = useState(depth < 4 && entries.length <= 25);
  const label =
    name === undefined ? null : (
      <span className={cn('shrink-0', typeof name === 'number' ? 'text-muted-foreground' : 'text-foreground')}>
        {typeof name === 'number' ? `[${name}]` : name}
        <span className="text-muted-foreground">: </span>
      </span>
    );
  if (!isObj) {
    return (
      <div className="group/row flex min-w-0 items-start rounded px-1 hover:bg-muted/60" style={{ paddingLeft: depth * 14 + 18 }}>
        {label}
        <Scalar value={value} />
        {path && <Actions path={path} value={value} actions={actions} />}
      </div>
    );
  }

  return (
    <div>
      <div className="group/row flex min-w-0 items-center rounded px-1 hover:bg-muted/60" style={{ paddingLeft: depth * 14 }}>
        <button
          data-slot="e2e-button"
          type="button"
          className="mr-0.5 inline-flex size-4 cursor-pointer items-center justify-center text-muted-foreground"
          onClick={() => setOpen(!open)}
          aria-label={open ? 'Collapse' : 'Expand'}
        >
          {open ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
        </button>
        {label}
        <span className="text-muted-foreground">{Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`}</span>
        {path && <Actions path={path} value={value} actions={actions} />}
      </div>
      {open && entries.map(([k, v]) => <Node key={String(k)} name={k} value={v} path={childPath(path, k)} depth={depth + 1} actions={actions} />)}
    </div>
  );
}

/** Collapsible JSON with per-value actions: hover a value to assert on it or save it as a variable. */
export function JsonView({ value, rootPath = '', actions = {}, className }: { value: unknown; rootPath?: string; actions?: PathActions; className?: string }) {
  if (value === undefined) {
    return <div className="text-xs text-muted-foreground">Nothing</div>;
  }

  return (
    <div className={cn('max-h-[420px] overflow-auto rounded-md border bg-muted/30 p-2 font-mono text-xs leading-5', className)}>
      <Node value={value} path={rootPath} depth={0} actions={actions} />
    </div>
  );
}
