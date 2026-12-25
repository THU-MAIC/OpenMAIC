import { useId, type ComponentPropsWithoutRef, type ReactNode } from 'react';

/** Keep the action's name and its temporary blocker distinct in every assistant layout. */
export function StageActionButton({
  label,
  restingLabel,
  reason,
  showReason = true,
  children,
  trailingIcon,
  ...props
}: ComponentPropsWithoutRef<'button'> & {
  label: string;
  restingLabel?: string;
  reason?: string;
  showReason?: boolean;
  trailingIcon?: ReactNode;
}) {
  const reasonId = useId();
  return (
    <button
      type="button"
      {...props}
      aria-label={label}
      aria-describedby={reason ? reasonId : undefined}
    >
      {children}
      <span className="grid min-w-0 gap-0.5 whitespace-normal break-words text-center leading-tight">
        {restingLabel ? (
          <>
            <span className="pbl-stage-resting-label">{restingLabel}</span>
            <span className="pbl-stage-full-label">{label}</span>
          </>
        ) : (
          label
        )}
        {reason && (
          <span id={reasonId} className={showReason ? 'text-[11px] font-normal' : 'sr-only'}>
            {reason}
          </span>
        )}
      </span>
      {trailingIcon}
    </button>
  );
}
