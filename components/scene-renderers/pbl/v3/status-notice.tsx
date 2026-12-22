import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export function StatusNotice({
  id,
  title,
  icon: Icon,
  tone = 'neutral',
  action,
  children,
}: {
  id?: string;
  title: string;
  icon: LucideIcon;
  tone?: 'danger' | 'warning' | 'info' | 'neutral';
  action?: { label: string; onClick: () => void; disabled?: boolean };
  children?: ReactNode;
}) {
  return (
    <div className="pbl-notice-row" data-tone={tone}>
      <span className="pbl-notice-icon" aria-hidden="true">
        <Icon size={15} strokeWidth={1.75} />
      </span>
      <div className="min-w-0">
        <div className="pbl-notice-heading">
          <p id={children ? undefined : id}>{title}</p>
          {action && (
            <button
              type="button"
              disabled={action.disabled}
              aria-describedby={id}
              onClick={action.onClick}
            >
              {action.label}
            </button>
          )}
        </div>
        {children && (
          <div id={id} className="pbl-notice-description">
            {children}
          </div>
        )}
      </div>
    </div>
  );
}
