import { SendIcon, SquareIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { type PastedImages, PastedImageStrip } from './PastedImages';

/** A chat message box: pasted images, the text, and a toolbar with controls and the send button, all in one box. */
export function Composer({
  value,
  onChange,
  pasted,
  placeholder,
  onSend,
  onStop,
  sending,
  controls,
  info,
  minLines = 1.5,
  autoFocus,
}: {
  value: string;
  onChange: (value: string) => void;
  pasted: PastedImages;
  placeholder: string;
  onSend: () => void;
  /** Takes the place of send while the box is empty. */
  onStop?: () => void;
  sending?: boolean;
  /** Left side of the toolbar. */
  controls?: ReactNode;
  /** Right side of the toolbar, before the button. */
  info?: ReactNode;
  /** Height of the empty box, in lines of text. */
  minLines?: number;
  autoFocus?: boolean;
}) {
  const empty = !value.trim() && !pasted.images.length;
  return (
    <div className="composer-box">
      {(pasted.images.length > 0 || pasted.error) && (
        <div className="flex flex-col gap-2 px-3 pt-3">
          <PastedImageStrip images={pasted.images} onRemove={pasted.remove} />
          {pasted.error && <span className="text-xs text-destructive">{pasted.error}</span>}
        </div>
      )}
      <Textarea
        className="max-h-60 min-h-0 resize-none rounded-none border-0 bg-transparent px-3 leading-5.5 shadow-none focus-visible:ring-0 dark:bg-transparent"
        // The room beyond one line goes above and below it, so a single line sits in the middle.
        style={{ paddingBlock: `${0.625 + (minLines - 1) * 0.6875}rem` }}
        value={value}
        placeholder={placeholder}
        autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value)}
        onPaste={pasted.onPaste}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            if (!empty && !sending) {
              onSend();
            }
          }
        }}
        rows={1}
      />
      <div className="flex flex-wrap items-center gap-1 px-2 pb-2">
        {controls}
        <div className="ml-auto flex items-center gap-1">
          {info}
          {onStop && empty ? (
            <Button size="icon-sm" aria-label="Stop" title="Stop" onClick={onStop}>
              <SquareIcon className="fill-current" />
            </Button>
          ) : (
            <Button size="icon-sm" aria-label="Send" title="Send (Enter)" onClick={onSend} disabled={empty || sending}>
              <SendIcon />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
