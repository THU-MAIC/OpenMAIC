import { cn } from '@/lib/utils';

const LINE = 'bg-slate-200 dark:bg-slate-700';

/**
 * The outline of a slide (a title bar, a few text lines and an image block)
 * filling a 16:9 box. Decoration only, so it is hidden from assistive tools.
 */
export function SlideOutline({
  className,
  titleClassName,
  ...props
}: React.ComponentProps<'div'> & { readonly titleClassName?: string }) {
  return (
    <div
      aria-hidden
      {...props}
      className={cn('absolute inset-0 flex flex-col gap-[6%] p-[7%]', className)}
    >
      <div className={cn('h-[11%] w-1/2 rounded-md', LINE, titleClassName)} />
      <div className="flex flex-1 gap-[5%]">
        <div className="flex flex-1 flex-col gap-[10%] pt-[2%]">
          <div className={cn('h-[11%] w-full rounded', LINE)} />
          <div className={cn('h-[11%] w-5/6 rounded', LINE)} />
          <div className={cn('h-[11%] w-2/3 rounded', LINE)} />
        </div>
        <div className={cn('w-[38%] rounded-lg', LINE)} />
      </div>
    </div>
  );
}

/**
 * Placeholder for a course thumbnail that has not loaded yet: a slide outline
 * pulsing inside the card's 16:9 box. A flat pulse over the box's own
 * background was too faint to read as loading, so a card waiting for its
 * thumbnail looked like an empty grey tile.
 */
export function ThumbnailSkeleton() {
  return <SlideOutline data-thumbnail-state="loading" className="animate-pulse" />;
}
