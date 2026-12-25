'use client';

import { useEffect, useRef, useState } from 'react';
import { RotateCw } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils';
import { SlideOutline } from './thumbnail-skeleton';

/** Two small course cards, the front one marked with an exclamation mark. */
function UnavailableCourses() {
  const card =
    'absolute aspect-video w-28 rounded-[12px] border border-slate-900/8 dark:border-white/10';
  return (
    <div aria-hidden="true" dir="ltr" className="relative h-21 w-33 shrink-0">
      <div className={cn(card, 'left-4 top-0.5 rotate-7 bg-white/65 dark:bg-slate-800/60')} />
      <div
        className={cn(
          card,
          'left-2 top-3.5 -rotate-3 bg-white shadow-[0_1px_2px_rgb(15_23_42/0.04),0_10px_24px_-10px_rgb(76_29_149/0.22)]',
          'dark:bg-slate-800 dark:shadow-[0_10px_24px_-10px_rgb(0_0_0/0.6)]',
        )}
      >
        {/* Drawn at twice the size, so the corners and lines shrink with the card. */}
        <SlideOutline
          className="size-[200%] origin-top-left scale-50 p-[18%]"
          titleClassName="bg-violet-200 dark:bg-violet-400/50"
        />
      </div>
      <span className="absolute bottom-0 right-1 grid size-6 place-items-center rounded-full border border-rose-500/20 bg-white text-rose-500 shadow-[0_3px_8px_-2px_rgb(244_63_94/0.28)] dark:border-rose-400/30 dark:bg-slate-900 dark:text-rose-400">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={3}
          className="size-3"
        >
          <path strokeLinecap="round" d="M12 5v8M12 19h.01" />
        </svg>
      </span>
    </div>
  );
}

/**
 * Stands where the course list would be when it could not be read, so that a
 * library out of reach does not look like an empty one. It stays until a read
 * works: this button's, or one the page makes by itself (`useLibraryRecovery`).
 */
export function LibraryUnavailable({
  onRetry,
  className,
}: {
  readonly onRetry: () => Promise<unknown>;
  /** Where the page puts the notice; how it looks is the same everywhere. */
  readonly className?: string;
}) {
  const { t } = useI18n();
  const [retrying, setRetrying] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const retry = async () => {
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      if (mounted.current) setRetrying(false);
    }
  };

  return (
    <div
      role="status"
      data-testid="library-unavailable"
      className={cn('flex flex-col items-center px-4 text-center', className)}
    >
      <UnavailableCourses />
      <p className="mt-5 text-balance text-[15px] font-semibold text-slate-700 dark:text-slate-200">
        {t('classroom.libraryUnavailable')}
      </p>
      <button
        type="button"
        data-testid="library-unavailable-retry"
        onClick={() => void retry()}
        disabled={retrying}
        className={cn(
          'mt-4 inline-flex h-9 cursor-pointer items-center gap-[7px] rounded-full border px-4.5 text-[13.5px] transition-colors',
          'max-md:h-11 max-md:px-6 pointer-coarse:h-11 pointer-coarse:px-6',
          'border-primary/20 bg-primary/8 text-primary hover:border-primary/35 hover:bg-primary/12',
          'dark:border-violet-400/25 dark:bg-violet-400/12 dark:text-violet-300 dark:hover:border-violet-400/45 dark:hover:bg-violet-400/20',
          'outline-primary focus-visible:outline-2 focus-visible:outline-offset-2 dark:outline-violet-400',
          'disabled:pointer-events-none disabled:border-transparent disabled:bg-primary/5 dark:disabled:border-transparent dark:disabled:bg-violet-400/8',
        )}
      >
        <RotateCw
          className={cn('size-3.5', retrying && 'animate-spin motion-reduce:animate-none')}
          aria-hidden="true"
        />
        {t('common.retry')}
      </button>
    </div>
  );
}
