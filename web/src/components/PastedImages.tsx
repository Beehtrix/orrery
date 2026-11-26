import { XIcon } from 'lucide-react';
import { type ClipboardEvent, useState } from 'react';

export interface PastedImage {
  mimeType: string;
  /** Base64 without the data: prefix. */
  data: string;
  url: string;
}

const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_IMAGES = 5;
const MAX_BYTES = 5 * 1024 * 1024;

function read(file: Blob): Promise<PastedImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve({ mimeType: file.type, data: url.slice(url.indexOf(',') + 1), url });
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the image'));
    reader.readAsDataURL(file);
  });
}

/** Images pasted into a message box, sent with the message. */
export function usePastedImages() {
  const [images, setImages] = useState<PastedImage[]>([]);
  const [error, setError] = useState<string>();

  const onPaste = (e: ClipboardEvent): void => {
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
    if (!files.length) {
      return;
    }
    e.preventDefault();
    setError(undefined);
    const accepted = files.filter((f) => TYPES.includes(f.type) && f.size <= MAX_BYTES);
    if (accepted.length < files.length) {
      setError('Images must be PNG, JPEG, GIF or WebP and at most 5 MB.');
    }
    void Promise.all(accepted.map(read))
      .then((read) =>
        setImages((prev) => {
          if (prev.length + read.length > MAX_IMAGES) {
            setError(`At most ${MAX_IMAGES} images per message.`);
          }
          return [...prev, ...read].slice(0, MAX_IMAGES);
        }),
      )
      .catch((err: Error) => setError(err.message));
  };

  return {
    images,
    error,
    onPaste,
    remove: (i: number) => setImages((prev) => prev.filter((_, j) => j !== i)),
    clear: () => {
      setImages([]);
      setError(undefined);
    },
    /** Payload for the API. */
    payload: () => (images.length ? images.map(({ mimeType, data }) => ({ mimeType, data })) : undefined),
    /** Puts back images that were already sent, from their URLs. */
    load: (urls: string[]) => {
      setError(undefined);
      void Promise.all(
        urls.slice(0, MAX_IMAGES).map(async (u) => {
          const res = await fetch(u);
          if (!res.ok) {
            throw new Error('Could not load an image of the message');
          }
          return read(await res.blob());
        }),
      )
        .then(setImages)
        .catch((err: Error) => setError(err.message));
    },
  };
}

export type PastedImages = ReturnType<typeof usePastedImages>;

export function PastedImageStrip({ images, onRemove }: { images: PastedImage[]; onRemove: (i: number) => void }) {
  if (!images.length) {
    return null;
  }
  return (
    <div className="flex flex-wrap gap-2">
      {images.map((img, i) => (
        <div key={i} className="group relative">
          <img src={img.url} alt={`pasted image ${i + 1}`} className="h-16 max-w-32 rounded border object-cover" />
          <button
            type="button"
            aria-label="remove image"
            className="absolute -right-1.5 -top-1.5 rounded-full border bg-background p-0.5 text-muted-foreground hover:text-destructive"
            onClick={() => onRemove(i)}
          >
            <XIcon className="size-3" />
          </button>
        </div>
      ))}
    </div>
  );
}
