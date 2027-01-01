'use client';

// A view inside Models and services: a bar with the way back that stays while the
// page scrolls, and the page under it. It opens in place, never over another one.

import { useEffect, useRef, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';

export interface Crumb {
  label: string;
  /** Unset for the view that is open. */
  onClick?: () => void;
}

export function SubView({
  back,
  crumbs,
  aside,
  children,
}: {
  back: { label: string; onBack: () => void; showLabel?: boolean };
  crumbs: readonly Crumb[];
  /** Opposite the crumbs. */
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="settings-skin @container w-full">
      {/* The bar spans the canvas; what is in it keeps the page's width. */}
      <header className="settings-header settings-bar sticky top-0 z-10">
        <div className="mx-auto flex min-h-13 max-w-[800px] flex-wrap items-center gap-x-3 gap-y-2 py-2.5 pe-[calc(var(--settings-corner,0px)+1.25rem)] ps-5 @xl:pe-[calc(var(--settings-corner,0px)+1.75rem)] @xl:ps-7 @3xl:pe-7">
          <button
            type="button"
            aria-label={back.label}
            title={back.label}
            onClick={back.onBack}
            className="settings-focus -ms-2 inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-[13px] font-medium text-(--settings-soft) outline-none transition-colors hover:bg-(--settings-line) hover:text-foreground"
          >
            <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden="true" />
            {back.showLabel && back.label}
          </button>
          {!back.showLabel && (
            <nav className="flex min-w-0 items-center gap-1.5 text-[13px]">
              {crumbs.map(({ label, onClick }, index) => (
                <span key={index} className="flex min-w-0 items-center gap-1.5">
                  {index > 0 && <span className="text-(--settings-faint)">/</span>}
                  {onClick ? (
                    <button
                      type="button"
                      onClick={onClick}
                      className="settings-focus truncate rounded text-(--settings-mute) outline-none transition-colors hover:text-foreground"
                    >
                      {label}
                    </button>
                  ) : (
                    <span aria-current="page" className="truncate font-semibold">
                      {label}
                    </span>
                  )}
                </span>
              ))}
            </nav>
          )}
          {aside && <div className="ms-auto min-w-0">{aside}</div>}
        </div>
      </header>
      <div className="mx-auto max-w-[800px] space-y-5 px-5 pb-8 pt-4 @xl:px-7">{children}</div>
    </div>
  );
}

/** The title of a view, which takes the focus when the view opens. */
export function SubViewTitle({
  icon,
  tags,
  aside,
  children,
}: {
  icon?: ReactNode;
  tags?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  return (
    <div className="flex min-w-0 items-center gap-3">
      {icon}
      <h2
        ref={heading}
        tabIndex={-1}
        className="settings-page-title min-w-0 break-words outline-none"
      >
        {children}
      </h2>
      {tags}
      {aside && <div className="ms-auto shrink-0">{aside}</div>}
    </div>
  );
}

/** A small word beside a name. */
export function SettingsTag({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-(--settings-tint) px-1.5 text-[11px] font-medium text-(--settings-mute)">
      {children}
    </span>
  );
}
