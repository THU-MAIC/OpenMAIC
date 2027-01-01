'use client';

// What the settings pages share with the dialog around them: the element their
// popovers open in (so a list scrolls and is placed inside the dialog instead of
// over its edge), and who answers Escape before the dialog closes.

import { createContext, useContext, useEffect, useRef, type ComponentProps } from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';

import { cn } from '@/lib/utils';

type EscapeHandler = () => void;

export interface SettingsDialogHost {
  /** The dialog's own element; null outside a dialog. */
  container: HTMLElement | null;
  /** Registers who Escape goes to while it is the latest one; returns how to stop. */
  onEscape: (handler: EscapeHandler) => () => void;
}

export const SettingsDialogContext = createContext<SettingsDialogHost>({
  container: null,
  onEscape: () => () => {},
});

/** While `active`, Escape runs `handler` instead of closing the settings. */
export function useSettingsEscape(active: boolean, handler: EscapeHandler) {
  const { onEscape } = useContext(SettingsDialogContext);
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  });
  useEffect(() => {
    if (!active) return;
    return onEscape(() => latest.current());
  }, [active, onEscape]);
}

/** A popover of a settings page: inside the dialog, and never past its edge. */
export function SettingsPopoverContent({
  className,
  ...props
}: ComponentProps<typeof PopoverPrimitive.Content>) {
  const { container } = useContext(SettingsDialogContext);
  return (
    <PopoverPrimitive.Portal container={container ?? undefined}>
      <PopoverPrimitive.Content
        align="end"
        sideOffset={6}
        collisionPadding={12}
        collisionBoundary={container ?? undefined}
        className={cn('settings-skin settings-popover', className)}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
}
