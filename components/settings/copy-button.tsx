'use client';

// Copies a short text, and says so on the button itself.

import { useEffect, useState, type ComponentProps } from 'react';
import { Check, Copy } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/hooks/use-i18n';

/**
 * A page served over plain HTTP has no clipboard API; a selected field can still be
 * copied. It goes beside `near`: outside a dialog it could not take the focus.
 */
export async function copyText(text: string, near: HTMLElement): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Refused: try the other way.
  }
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.setAttribute('aria-hidden', 'true');
  field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0';
  (near.parentElement ?? document.body).appendChild(field);
  try {
    field.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    near.focus({ preventScroll: true });
  }
}

export function CopyButton({
  text,
  label,
  iconOnly,
  ...props
}: {
  text: string;
  /** What is copied, as an action. */
  label: string;
  iconOnly?: boolean;
} & Omit<ComponentProps<typeof Button>, 'onClick' | 'children'>) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const Icon = copied ? Check : Copy;
  const said = copied ? t('settings.unimported.keyCopied') : label;
  return (
    <Button
      type="button"
      variant="outline"
      size={iconOnly ? 'icon-sm' : 'sm'}
      aria-label={iconOnly ? said : undefined}
      title={iconOnly ? label : undefined}
      {...props}
      onClick={async (event) => {
        if (await copyText(text, event.currentTarget)) setCopied(true);
        else toast.error(t('settings.unimported.copyFailed'));
      }}
    >
      <Icon className={copied ? 'text-(--settings-ok)' : undefined} aria-hidden="true" />
      {!iconOnly && <span aria-live="polite">{said}</span>}
    </Button>
  );
}
