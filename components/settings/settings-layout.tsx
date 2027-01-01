'use client';

// How every settings page is laid out: a title (with the page's one action beside
// it), then cards of rows on hairlines. A detail view has the bar with the way back.
// The pages measure their own width, so they work in the dialog and in a
// container without its frame.
//
// There is no secondary text: a name says what a row is, and what it cannot
// say belongs in the control's accessible name or its tooltip. A sentence
// stands on the page only when something went wrong, when the reader has to
// decide, or when a field cannot be filled in without it (`note`), and then in
// the text's own colour.

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, CircleAlert, ExternalLink, type LucideIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

import { SubView, SubViewTitle } from './sub-view';

export function SettingsPage({
  title,
  icon,
  badge,
  action,
  back,
  children,
}: {
  title: string;
  icon?: ReactNode;
  /** Right after the title: a state worth seeing first. */
  badge?: ReactNode;
  /** Beside the title. */
  action?: ReactNode;
  /** A detail view: how to return, and the control that opened it (focused again on return). */
  back?: { label: string; onBack: () => void; rowId?: string };
  children: ReactNode;
}) {
  const page = useRef<HTMLDivElement>(null);
  const isDetail = !!back;
  useEffect(() => {
    if (isDetail) page.current?.scrollIntoView?.({ block: 'start' });
  }, [isDetail]);

  if (back) {
    return (
      <div ref={page} className="settings-forward">
        <SubView
          back={{
            label: back.label,
            showLabel: true,
            onBack: () => {
              back.onBack();
              const { rowId } = back;
              if (rowId) requestAnimationFrame(() => document.getElementById(rowId)?.focus());
            },
          }}
          crumbs={[]}
          aside={action}
        >
          <SubViewTitle icon={icon} tags={badge}>
            {title}
          </SubViewTitle>
          {children}
        </SubView>
      </div>
    );
  }
  return (
    <div className="settings-skin @container mx-auto w-full max-w-[800px]">
      {/* The dialog keeps its close button in the corner: `--settings-corner` is the room for it. */}
      <header className="settings-header sticky top-0 z-10 px-5 pb-3 pt-4 @xl:px-7">
        <div className="flex min-h-9 flex-wrap items-center gap-x-3.5 gap-y-3 pe-[var(--settings-corner,0px)] @3xl:pe-0">
          {icon}
          <h2 className="settings-page-title min-w-0 break-words">{title}</h2>
          {badge}
          {action}
        </div>
      </header>
      <div className="space-y-5 px-5 pb-8 @xl:px-7">{children}</div>
    </div>
  );
}

/** Rows under a title of their own. `list` when the rows are items of one kind. */
export function SettingsGroup({
  title,
  aside,
  note,
  list,
  children,
  'data-testid': testId,
}: {
  title?: string;
  /** Opposite the title: a small control. */
  aside?: ReactNode;
  /** Above the rows: what the reader has to know before filling them in. */
  note?: ReactNode;
  list?: boolean;
  children?: ReactNode;
  'data-testid'?: string;
}) {
  const titleId = useId();
  const Rows = list ? 'ul' : 'div';
  return (
    <section aria-labelledby={title ? titleId : undefined} data-testid={testId}>
      {(title || aside) && (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          {title && (
            <h3 id={titleId} className="settings-label">
              {title}
            </h3>
          )}
          {aside && <div className="flex items-center gap-2">{aside}</div>}
        </div>
      )}
      {note && <SettingsNote className="mb-3">{note}</SettingsNote>}
      <Rows className="settings-card divide-y px-3.5 empty:hidden">{children}</Rows>
    </section>
  );
}

/** A sentence the reader needs, in the text's own colour; orange when it asks for something. */
export function SettingsNote({
  warn,
  className,
  children,
  ...props
}: {
  warn?: boolean;
  className?: string;
  children: ReactNode;
} & { [attribute: `data-${string}`]: string | undefined }) {
  return (
    <div
      {...props}
      className={cn(
        'break-words text-sm font-medium leading-6',
        warn && 'rounded-xl bg-(--settings-warn) px-4 py-3 text-(--settings-warn-ink)',
        className,
      )}
    >
      {children}
    </div>
  );
}

interface RowProps {
  icon?: ReactNode;
  label: ReactNode;
  /** The id of the row's control, which the label then names. */
  htmlFor?: string;
  /** Under the label: only what the control cannot be used without. */
  note?: ReactNode;
  /** The value or the control on the right. */
  children?: ReactNode;
}

/** One item: what it is on the left, its value or control on the right. */
export function SettingsRow({
  list,
  field,
  className,
  icon,
  label,
  htmlFor,
  note,
  children,
}: RowProps & {
  /** Inside a group with `list`. */
  list?: boolean;
  /**
   * The control is a field: a column of its own, below the label when the page is narrow.
   * `wide` lines up with the fields of a provider's form.
   */
  field?: boolean | 'wide';
  className?: string;
}) {
  const Row = list ? 'li' : 'div';
  const Label = htmlFor ? 'label' : 'span';
  return (
    <Row
      className={cn(
        'flex min-h-12 w-full items-center gap-x-4 gap-y-2.5 py-2 text-[13.5px] font-normal text-foreground',
        field && 'min-h-[60px] flex-col items-stretch @xl:flex-row @xl:items-center',
        className,
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-3">
        {icon}
        <span className="min-w-0 flex-1">
          <Label htmlFor={htmlFor} className="block break-words leading-6">
            {label}
          </Label>
          {note && <SettingsNote>{note}</SettingsNote>}
        </span>
      </span>
      {children !== undefined && children !== null && (
        <span
          className={cn(
            'flex items-center justify-end gap-2',
            field
              ? cn(
                  'w-full @xl:shrink-0',
                  field === 'wide' ? '@xl:w-[calc(100%-156px)]' : '@xl:w-[380px]',
                )
              : 'max-w-[65%] shrink-0 text-right text-sm',
          )}
        >
          {children}
        </span>
      )}
    </Row>
  );
}

/** Opens a page of another site. */
export function SettingsLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button asChild variant="outline" className="h-auto! min-h-8 whitespace-normal py-1.5">
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
        <ExternalLink className="size-4" aria-hidden="true" />
      </a>
    </Button>
  );
}

/** Names a control that shows only a mark: on hover, on focus, and to a screen reader. */
export function SettingsTooltip({
  label,
  children,
}: {
  label: ReactNode;
  children: React.ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="max-w-72 text-sm leading-5">{label}</TooltipContent>
    </Tooltip>
  );
}

/** An icon on a tile of its own colour, in front of a row. */
export function SettingsGlyph({
  icon: Icon,
  hue,
}: {
  icon: LucideIcon;
  hue: 'violet' | 'blue' | 'rose' | 'amber' | 'teal' | 'green';
}) {
  return (
    <span className="settings-glyph size-[30px]!" data-hue={hue} aria-hidden="true">
      <Icon className="size-4" strokeWidth={1.8} />
    </span>
  );
}

/** A choice between two or three sides of the same thing. */
export function SettingsSegments<Value extends string>({
  label,
  value,
  options,
  disabled,
  size,
  onChange,
}: {
  label: string;
  /** `sm` inside a popover. */
  size?: 'sm';
  value: Value;
  options: readonly { value: Value; label: string }[];
  disabled?: boolean;
  onChange: (value: Value) => void;
}) {
  return (
    <div className="settings-segments" data-size={size} role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          disabled={disabled}
          onClick={() => option.value !== value && onChange(option.value)}
          className="settings-focus"
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** What a test or a load came to: a check when it worked, red when it did not. */
export function SettingsOutcome({
  failed,
  children,
  'data-testid': testId,
}: {
  failed?: boolean;
  children: ReactNode;
  'data-testid'?: string;
}) {
  return (
    <div
      role={failed ? 'alert' : 'status'}
      data-testid={testId}
      className={cn(
        'flex w-full min-w-0 items-start gap-2 text-left text-sm font-medium leading-6',
        failed && 'text-destructive',
      )}
    >
      {failed ? (
        <CircleAlert className="mt-1 size-4 shrink-0" aria-hidden="true" />
      ) : (
        <Check className="mt-1 size-4 shrink-0" aria-hidden="true" />
      )}
      <div className="min-w-0 flex-1 break-words">{children}</div>
    </div>
  );
}

/**
 * A step that cannot be taken back, without a dialog: the first press asks, the
 * second does it. Moving away or waiting takes the question back.
 */
export function ConfirmButton({
  label,
  confirmLabel,
  onConfirm,
  disabled,
  children,
  className,
}: {
  label: string;
  confirmLabel: string;
  onConfirm: () => void;
  disabled?: boolean;
  /** Before the label: an icon. */
  children?: ReactNode;
  className?: string;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <Button
      type="button"
      size="sm"
      variant="destructive"
      disabled={disabled}
      data-armed={armed ? '' : undefined}
      className={className}
      onBlur={() => setArmed(false)}
      onClick={() => {
        if (!armed) return setArmed(true);
        setArmed(false);
        onConfirm();
      }}
    >
      {children}
      <span aria-live="polite">{armed ? confirmLabel : label}</span>
    </Button>
  );
}
