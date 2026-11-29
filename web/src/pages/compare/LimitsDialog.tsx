import { useEffect, useState } from 'react';
import { Field } from '@/components/layout';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { put, useLoad } from '../../api';
import { type CompareMeta, mb } from './shared';

type Limits = CompareMeta['limits'];

/** The machine's share the app keeps for itself, and your own cap on agents at once; every comparison obeys them. */
export function LimitsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const meta = useLoad<CompareMeta>(open ? '/api/compare/meta' : undefined);
  const [limits, setLimits] = useState<Limits>();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (meta.data) {
      setLimits(meta.data.limits);
    }
  }, [meta.data]);
  const set = (patch: Partial<Limits>): void => setLimits((l) => (l ? { ...l, ...patch } : l));
  const save = async (): Promise<void> => {
    setSaving(true);
    setError(undefined);
    try {
      await put('/api/compare/limits', limits);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const host = meta.data?.host;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Machine limits</DialogTitle>
          <DialogDescription>
            Agents compile and run tests, so many at once can freeze a machine or get a container killed. These limits apply to every comparison.
            {host && (
              <>
                {' '}
                Right now: {host.cpuCores} cores ({Math.round(host.cpuBusy * 100)}% busy), {mb(host.memAvailableMb)} free of {mb(host.memTotalMb)}
                {host.limitedBy === 'container' ? ', within the limits of the container' : ''}.
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        {!limits ? (
          <Spinner />
        ) : (
          <div className="flex flex-col gap-4">
            <Field label="Most agents at once" hint="0 leaves it to the machine: the app picks what fits. A number is a hard cap, and the app refuses more.">
              <Input
                type="number"
                min={0}
                max={32}
                className="w-28"
                value={limits.maxConcurrent}
                onChange={(e) => set({ maxConcurrent: Number(e.target.value) })}
              />
            </Field>
            <Field
              label="Memory kept free for everything else (MB)"
              hint="The app, your browser, the database. Candidates only get what is left; more at once than that asks you to confirm."
            >
              <Input type="number" min={0} className="w-36" value={limits.reserveMemMb} onChange={(e) => set({ reserveMemMb: Number(e.target.value) })} />
            </Field>
            <Field label="Cores kept free" hint="Cores that are never counted as available to the candidates.">
              <Input
                type="number"
                min={0}
                step={0.5}
                className="w-28"
                value={limits.reserveCpu}
                onChange={(e) => set({ reserveCpu: Number(e.target.value) })}
              />
            </Field>
            <Field
              label="Never start an agent below this free memory (MB)"
              hint="The point where the system starts killing programs. Nothing starts under it, even when you confirmed a strained run."
            >
              <Input type="number" min={128} className="w-36" value={limits.criticalMemMb} onChange={(e) => set({ criticalMemMb: Number(e.target.value) })} />
            </Field>
          </div>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!limits || saving} onClick={() => void save()}>
            {saving && <Spinner />} Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
