'use client';
import { useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * The overview card arrives under the role's greeting: it flies in from below, then sways
 * gently until the learner first reaches for it, the way a letter held out is caught. The first
 * pointer, touch, or keyboard focus stops the sway where it was, and it never starts again.
 * The motion is entirely CSS; reduced motion leaves the card still.
 */
export function OverviewArrival({
  children,
  className,
  pauseSway = false,
  testId,
}: {
  children: ReactNode;
  className?: string;
  /** Keep the Start target still while the guide points at it. */
  pauseSway?: boolean;
  testId?: string;
}) {
  const [caught, setCaught] = useState(false);
  const catchIt = () => setCaught(true);
  return (
    <div
      data-testid={testId}
      data-sway-paused={caught || pauseSway || undefined}
      className={cn('pbl-arrival min-h-0', className)}
      onPointerEnter={catchIt}
      onPointerDownCapture={catchIt}
      onFocusCapture={catchIt}
    >
      <div className="pbl-arrival-card min-h-0">{children}</div>
    </div>
  );
}
