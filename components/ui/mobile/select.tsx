'use client';

import { useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import styles from './select.module.css';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from '@/components/ui/dropdown-menu';

export function MobileSelect({
  label,
  value,
  options,
  onValueChange,
  testId,
  disabled = false,
  className,
  contentClassName,
}: {
  label: string;
  value: string;
  options: readonly { value: string; label: string; disabled?: boolean }[];
  onValueChange: (value: string) => void;
  testId?: string;
  disabled?: boolean;
  className?: string;
  contentClassName?: string;
}) {
  const pointerInteraction = useRef(false);
  const [suppressFocusRing, setSuppressFocusRing] = useState(false);
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(styles.trigger, className)}
          disabled={disabled}
          aria-label={label}
          data-testid={testId}
          data-pointer-focus={suppressFocusRing}
          onPointerDown={() => {
            pointerInteraction.current = true;
            setSuppressFocusRing(true);
          }}
          onKeyDown={() => {
            pointerInteraction.current = false;
            setSuppressFocusRing(false);
          }}
          onBlur={() => setSuppressFocusRing(false)}
        >
          <span>{options.find((option) => option.value === value)?.label}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuPortal>
        <div
          aria-hidden="true"
          data-mobile-select-backdrop
          data-state={open ? 'open' : 'closed'}
          className={styles.backdrop}
          onPointerDown={(event) => {
            event.preventDefault();
            pointerInteraction.current = true;
            setOpen(false);
          }}
        />
      </DropdownMenuPortal>
      <DropdownMenuContent
        data-mobile-select="true"
        align="end"
        sideOffset={6}
        collisionPadding={12}
        className={cn(styles.menu, contentClassName)}
        onPointerDownCapture={() => {
          pointerInteraction.current = true;
        }}
        onPointerDownOutside={() => {
          pointerInteraction.current = true;
        }}
        onKeyDownCapture={() => {
          pointerInteraction.current = false;
        }}
        onCloseAutoFocus={() => setSuppressFocusRing(pointerInteraction.current)}
      >
        <DropdownMenuRadioGroup value={value} onValueChange={onValueChange} aria-label={label}>
          {options.map((option) => (
            <DropdownMenuRadioItem
              key={option.value}
              value={option.value}
              className={styles.option}
              disabled={option.disabled}
            >
              <span>{option.label}</span>
              {option.value === value && (
                <Check size={17} className="ms-auto shrink-0" aria-hidden="true" />
              )}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
