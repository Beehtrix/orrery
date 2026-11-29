import { ChevronDownIcon } from 'lucide-react';
import * as React from 'react';
import { cn } from '@/lib/utils';

function NativeSelect({
  className,
  size = 'default',
  variant = 'default',
  ...props
}: Omit<React.ComponentProps<'select'>, 'size'> & { size?: 'sm' | 'default'; variant?: 'default' | 'ghost' }) {
  const ghost = variant === 'ghost';
  return (
    <div
      className={cn('group/native-select relative has-[select:disabled]:opacity-50', ghost ? 'w-auto' : 'w-full', className)}
      data-slot="native-select-wrapper"
    >
      <select
        data-slot="native-select"
        data-size={size}
        className={cn(
          'h-9 w-full min-w-0 cursor-pointer appearance-none rounded-md border border-input bg-transparent py-1 pl-3 pr-9 text-sm shadow-xs outline-none transition-[color,box-shadow] disabled:cursor-not-allowed data-[size=sm]:h-8 data-[size=sm]:text-xs dark:bg-input/30 dark:hover:bg-input/50 [&_option]:bg-popover [&_option]:text-popover-foreground [&_optgroup]:bg-popover [&_optgroup]:font-semibold [&_optgroup]:text-muted-foreground',
          'focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
          // Sized to the chosen option, for toolbars.
          ghost &&
            'field-sizing-content h-7 border-transparent pl-2 pr-6 text-xs text-muted-foreground shadow-none hover:bg-accent hover:text-foreground data-[size=sm]:h-7 dark:bg-transparent dark:hover:bg-accent/50',
        )}
        {...props}
      />
      <ChevronDownIcon
        className={cn(
          'pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 select-none text-muted-foreground opacity-50',
          ghost && 'right-1.5 size-3.5',
        )}
        aria-hidden="true"
      />
    </div>
  );
}

export { NativeSelect };
