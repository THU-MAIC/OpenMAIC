import type { ComponentProps } from 'react';
import { Slot } from 'radix-ui';
import { cn } from '@/lib/utils';
import styles from './card.module.css';

/** Presentational phone surfaces; consumers own data, navigation and labels. */
export function MobileCard({
  className,
  asChild = false,
  ...props
}: ComponentProps<'div'> & { asChild?: boolean }) {
  const Component = asChild ? Slot.Root : 'div';
  return <Component data-slot="mobile-card" className={cn(styles.card, className)} {...props} />;
}

export function MobileSettingsGroup({ className, ...props }: ComponentProps<'div'>) {
  return <MobileCard role="group" className={cn(styles.group, className)} {...props} />;
}

export function MobileSettingsRow({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="mobile-settings-row" className={cn(styles.row, className)} {...props} />;
}

export function MobileSettingsLabel({ className, ...props }: ComponentProps<'span'>) {
  return <span className={cn(styles.label, className)} {...props} />;
}

export function MobileSettingsAction({
  className,
  asChild = false,
  ...props
}: ComponentProps<'button'> & { asChild?: boolean }) {
  const Component = asChild ? Slot.Root : 'button';
  return (
    <Component
      type={asChild ? undefined : 'button'}
      data-slot="mobile-settings-row"
      className={cn(styles.row, className)}
      {...props}
    />
  );
}
