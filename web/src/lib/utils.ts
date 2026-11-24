import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/** How people refer to a work item in its tracker: AB#123, PROJ-123, #123, ENG-12. */
export function itemRef(item: { id: number; key?: string }): string {
  return item.key ?? `#${item.id}`;
}
