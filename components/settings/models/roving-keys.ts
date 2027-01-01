import type { KeyboardEvent } from 'react';

/**
 * Arrow keys, Home and End over the `[data-picker-row]` buttons of a list: the list
 * is one stop of the Tab key, and Enter or Space chooses the focused row.
 */
export function rovingKeys(event: KeyboardEvent<HTMLElement>) {
  const target = event.target as HTMLElement;
  if (!target.matches('[data-picker-row]')) return;
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    target.click();
    return;
  }
  const rows = [
    ...event.currentTarget.querySelectorAll<HTMLElement>('[data-picker-row]:not(:disabled)'),
  ];
  const at = rows.indexOf(target);
  const next = {
    ArrowDown: rows[Math.min(at + 1, rows.length - 1)],
    ArrowUp: rows[Math.max(at - 1, 0)],
    Home: rows[0],
    End: rows[rows.length - 1],
  }[event.key];
  if (!next) return;
  event.preventDefault();
  next.focus();
}
