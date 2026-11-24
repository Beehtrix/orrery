import { LocateFixedIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export const browserTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

const ZONES: string[] = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];

export function TimeZoneInput({ value, onChange }: { value: string; onChange: (tz: string) => void }) {
  const mine = browserTimeZone();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input list="tz-list" className="min-w-48 flex-1" value={value} placeholder={mine} onChange={(e) => onChange(e.target.value)} />
      <datalist id="tz-list">
        {ZONES.map((z) => (
          <option key={z} value={z} />
        ))}
      </datalist>
      {value !== mine && (
        <Button variant="outline" size="sm" onClick={() => onChange(mine)}>
          <LocateFixedIcon /> Use my time zone ({mine})
        </Button>
      )}
    </div>
  );
}
