'use client';

import { useState } from 'react';
import { Box } from 'lucide-react';

import { cn } from '@/lib/utils';

/** Marks drawn on a tile of their own colour: they fill the tile. */
const FULL_BLEED = new Set(['/logos/olive.svg', '/logos/kimi.png', '/logos/tokendance.svg']);

/**
 * A service's mark on a white tile, in the dark theme too: the marks are drawn
 * for a light ground. Without a mark it is the first letters of `text`, or a
 * generic box.
 */
export function ServiceLogo({
  src,
  text,
  size = 36,
  className,
}: {
  src?: string;
  text?: string;
  size?: number;
  className?: string;
}) {
  const [broken, setBroken] = useState<string>();
  const image = src && src !== broken ? src : undefined;
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className={cn(
        'grid shrink-0 select-none place-items-center overflow-hidden rounded-md bg-white text-slate-900 ring-1 ring-inset ring-border',
        className,
      )}
    >
      {image ? (
        <img
          src={image}
          alt=""
          draggable={false}
          onError={() => setBroken(image)}
          className={cn(
            'object-contain',
            FULL_BLEED.has(image) ? 'size-full' : 'size-[62%] max-w-none',
          )}
        />
      ) : text ? (
        <span className="text-sm font-bold leading-none tracking-tight">{text}</span>
      ) : (
        <Box style={{ width: size * 0.55, height: size * 0.55 }} />
      )}
    </span>
  );
}
