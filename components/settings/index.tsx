'use client';

import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { X, Settings, Boxes, Sparkles } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useAgentRuntimeAvailable } from '@/lib/hooks/use-agent-runtime-available';
import { settingsShape } from '@/lib/model-settings/shape';
import { useModelSettingsView } from '@/lib/model-settings/use-model-settings';
import { cn } from '@/lib/utils';
import { GeneralSettings } from './general-settings';
import { SkillSettings } from './skill-settings';
import {
  ModelServicesPanel,
  SERVICE_TAB_LABELS,
  SERVICE_TABS,
  type ServiceTab,
} from './model-services';
import { ServerSettingsGate } from './server-settings';
import { SettingsDialogContext, type SettingsDialogHost } from './settings-dialog-context';
import type { SettingsSection } from '@/lib/types/settings';

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialSection?: SettingsSection;
}

/** The three pages: the workspace's models first, then the user's own. */
type PaneId = 'model-services' | 'general' | 'skills';

interface NavItem {
  id: PaneId;
  icon: typeof Settings;
  label: string;
}

const NAV: NavItem[] = [
  { id: 'model-services', icon: Boxes, label: 'settings.modelServices.nav' },
  { id: 'general', icon: Settings, label: 'settings.general' },
  { id: 'skills', icon: Sparkles, label: 'settings.skills.nav' },
];

/** Where a section an opener asked for lands: its page, and the capability to start on. */
function paneFor(section: SettingsSection | undefined): {
  pane: PaneId | undefined;
  tab?: ServiceTab;
} {
  switch (section) {
    case undefined:
      return { pane: undefined };
    case 'general':
    case 'sandbox':
      return { pane: 'general' };
    case 'skills':
      return { pane: 'skills' };
    case 'providers':
    case 'image':
    case 'video':
    case 'tts':
    case 'asr':
    case 'pdf':
    case 'web-fetch':
    case 'web-search':
      return { pane: 'model-services', tab: section };
    default:
      // 'model-services', and the retired 'token-plan' and 'course-models'.
      return { pane: 'model-services' };
  }
}

/**
 * The settings dialog. Models and services shows the workspace's model
 * configuration (on the server, written as it is made) and opens first;
 * General holds the user's preferences, the usage and where course code runs;
 * Skills is the agent runtime's, offered only once the server has it. A
 * deployment whose model settings a user may not change lands on General.
 */
export function SettingsDialog({ open, onOpenChange, initialSection }: SettingsDialogProps) {
  const { t } = useI18n();

  // Skills are served by the agent runtime (`/api/agent/skills` 404s without
  // it), so the section is offered only once the server says the runtime is
  // available. Until then — and on a deployment without it — the item is
  // hidden, and a request to open it lands on the landing page instead.
  const skillsAvailable = useAgentRuntimeAvailable();
  const modelView = useModelSettingsView();
  // Where a workspace that changes nothing lands: Models and services is read-only then.
  const landing: PaneId =
    modelView && settingsShape(modelView) === 'admin' ? 'general' : 'model-services';

  const [requested, setRequested] = useState<PaneId | undefined>(undefined);
  const [requestedTab, setRequestedTab] = useState<ServiceTab | undefined>(undefined);

  const listed = (id: PaneId) => id !== 'skills' || skillsAvailable;
  const candidates: (PaneId | undefined)[] = [requested, landing, 'general'];
  const active: PaneId = candidates.find((id): id is PaneId => !!id && listed(id)) ?? 'general';

  // Navigate when the dialog opens: to the section asked for, else to the landing page.
  useEffect(() => {
    if (!open) return;
    const target = paneFor(initialSection);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Sync the open section from the opener
    setRequested(target.pane);
    setRequestedTab(target.tab);
  }, [open, initialSection]);

  // Escape goes to the open sub-view or panel first, and closes the settings after that.
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const escapes = useRef<(() => void)[]>([]);
  const host = useMemo<SettingsDialogHost>(
    () => ({
      container,
      onEscape: (handler) => {
        escapes.current.push(handler);
        return () => {
          escapes.current = escapes.current.filter((entry) => entry !== handler);
        };
      },
    }),
    [container],
  );

  // Resizable sidebar width
  const [sidebarWidth, setSidebarWidth] = useState(176);
  const [isResizing, setIsResizing] = useState(false);
  const resizeRef = useRef<{
    startX: number;
    startWidth: number;
  } | null>(null);

  const handleResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      resizeRef.current = { startX: e.clientX, startWidth: sidebarWidth };
      setIsResizing(true);
    },
    [sidebarWidth],
  );

  useEffect(() => {
    if (!isResizing) return;

    const handleMouseMove = (e: MouseEvent) => {
      if (!resizeRef.current) return;
      const { startX, startWidth } = resizeRef.current;
      const delta = e.clientX - startX;
      const newWidth = Math.max(160, Math.min(320, startWidth + delta));
      setSidebarWidth(newWidth);
    };

    const handleMouseUp = () => {
      resizeRef.current = null;
      setIsResizing(false);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
  }, [isResizing]);

  const navButton = ({ id, icon: Icon, label }: NavItem) => (
    <button
      key={id}
      type="button"
      data-testid={`settings-nav-${id}`}
      aria-current={active === id ? 'page' : undefined}
      onClick={() => {
        setRequested(id);
        setRequestedTab(undefined);
      }}
      className={cn(
        'settings-focus settings-nav-link flex min-h-9 shrink-0 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-start text-[length:var(--ui-nav-size)] font-medium leading-5 outline-none max-sm:whitespace-nowrap sm:w-full',
        active === id && 'font-semibold',
      )}
    >
      <Icon className="size-4 shrink-0 opacity-80" strokeWidth={1.75} aria-hidden="true" />
      <span className="min-w-0 break-words">{t(label)}</span>
    </button>
  );

  return (
    <SettingsDialogContext.Provider value={host}>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          ref={setContainer}
          className="home-settings-dialog settings-skin block outline-none h-[min(584px,calc(100dvh-3rem))] max-w-[min(880px,calc(100vw-3rem))] gap-0 rounded-[14px] p-0 shadow-[0_30px_60px_-18px_rgba(17,17,26,0.28),0_10px_20px_-10px_rgba(17,17,26,0.12)] ring-1 ring-(--settings-line) max-sm:h-[100dvh] max-sm:max-w-none max-sm:rounded-none"
          overlayClassName="bg-black/25"
          showCloseButton={false}
          // Focus the dialog itself: the first page of the list is not the one shown.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
          onEscapeKeyDown={(event) => {
            const handler = escapes.current.at(-1);
            if (!handler) return;
            event.preventDefault();
            handler();
          }}
        >
          <DialogTitle className="sr-only">{t('settings.title')}</DialogTitle>
          <DialogDescription className="sr-only">{t('settings.description')}</DialogDescription>
          {/* Below `sm` the nav becomes a strip above the panel. */}
          <div className="flex h-full flex-col overflow-hidden rounded-[inherit] sm:flex-row">
            {/* The strip leaves the corner to the close button. */}
            <div className="settings-nav relative shrink-0 max-sm:pr-14 sm:flex">
              <nav
                aria-label={t('settings.title')}
                className="flex gap-1 overflow-x-auto p-2.5 sm:w-[var(--settings-nav-width)] sm:max-w-[30vw] sm:flex-col sm:overflow-y-auto sm:px-2.5 sm:py-4"
                style={{ '--settings-nav-width': `${sidebarWidth}px` } as React.CSSProperties}
              >
                {NAV.filter(({ id }) => listed(id)).map(navButton)}
              </nav>
              {/* Drag the edge to resize. */}
              <div
                onMouseDown={(e) => handleResizeStart(e)}
                className="absolute inset-y-0 -right-1 z-20 hidden w-2 cursor-col-resize sm:block"
              />
            </div>

            {/* The page. A new one starts at its top. */}
            <div
              key={`${active}:${requestedTab ?? ''}`}
              data-settings-scroll=""
              className="min-h-0 min-w-0 flex-1 overflow-y-auto sm:[scrollbar-gutter:stable] sm:[--settings-corner:1.25rem]"
            >
              {active === 'general' && <GeneralSettings />}
              {active === 'skills' && <SkillSettings />}
              {active === 'model-services' && (
                <ServerSettingsGate title={t('settings.modelServices.nav')}>
                  {(view, apply) => (
                    <ModelServicesPanel view={view} apply={apply} initialTab={requestedTab} />
                  )}
                </ServerSettingsGate>
              )}
            </div>
            <button
              type="button"
              className="settings-focus absolute end-3 top-3 z-20 grid size-8 place-items-center rounded-lg text-(--settings-mute) outline-none transition-colors hover:bg-(--settings-line) hover:text-foreground"
              aria-label={t('common.close')}
              onClick={() => onOpenChange(false)}
            >
              <X className="size-[17px]" aria-hidden="true" />
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </SettingsDialogContext.Provider>
  );
}

export { SERVICE_TAB_LABELS, SERVICE_TABS, type ServiceTab };
