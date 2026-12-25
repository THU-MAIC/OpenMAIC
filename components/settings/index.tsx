'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { X, Settings, Boxes, CreditCard, GraduationCap, Sparkles, BarChart3 } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useAgentRuntimeAvailable } from '@/lib/hooks/use-agent-runtime-available';
import { settingsSections } from '@/lib/model-settings/shape';
import { useModelSettingsView } from '@/lib/model-settings/use-model-settings';
import { cn } from '@/lib/utils';
import { sandboxRequest } from '@/components/sandbox/client';
import { SandboxSettings } from './sandbox-settings';
import { GeneralSettings } from './general-settings';
import { SkillSettings } from './skill-settings';
import { TokenPlanSettings } from './token-plan-settings';
import { CourseModelMap } from './models';
import {
  ModelServicesPanel,
  SERVICE_TABS,
  SERVICE_TAB_DESCRIPTIONS,
  TAB_CAPABILITY,
  type ServiceTab,
} from './model-services';
import { ServerSettingsGate } from './server-settings';
import type { SettingsSection } from '@/lib/types/settings';

export { SERVICE_TAB_LABELS, type ServiceTab } from './model-services';

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialSection?: SettingsSection;
}

const NAV: { id: SettingsSection; icon: typeof Settings; label: string }[] = [
  { id: 'token-plan', icon: CreditCard, label: 'settings.tokenPlan.nav' },
  { id: 'model-services', icon: Boxes, label: 'settings.modelServices.nav' },
  { id: 'course-models', icon: GraduationCap, label: 'settings.courseModels.nav' },
  { id: 'skills', icon: Sparkles, label: 'settings.skills.nav' },
  { id: 'sandbox', icon: Boxes, label: 'sandbox.settings.title' },
  { id: 'general', icon: Settings, label: 'settings.systemSettings' },
];

/**
 * The settings dialog. Token Plan, Model Services and Course Model show the
 * workspace's model configuration: it lives on the server, and every change
 * is written there as it is made. Token Plan and Model Services are listed
 * only where they can change something (see `settingsSections`); Course
 * Model always is. Skills and General are the user's own.
 */
export function SettingsDialog({ open, onOpenChange, initialSection }: SettingsDialogProps) {
  const { t } = useI18n();

  // Navigation
  const [requestedSection, setActiveSection] = useState<SettingsSection>('token-plan');
  // Skills are served by the agent runtime (`/api/agent/skills` 404s without
  // it), so the section is offered only once the server says the runtime is
  // available. Until then — and on a deployment without it — the item is
  // hidden, and a request to open it lands on the first section instead.
  const skillsAvailable = useAgentRuntimeAvailable();
  const [sandboxSettingsAvailable, setSandboxSettingsAvailable] = useState(false);
  useEffect(() => {
    if (!open) return;
    let current = true;
    // The same server-side deployment/admin gate protects both discovery and writes.
    sandboxRequest('/api/sandbox/settings').then(
      () => {
        if (current) setSandboxSettingsAvailable(true);
      },
      () => {
        if (current) setSandboxSettingsAvailable(false);
      },
    );
    return () => {
      current = false;
    };
  }, [open]);
  // Until the model settings are read, every section is listed; each one
  // shows its own loading state.
  const modelView = useModelSettingsView();
  const sections = modelView ? settingsSections(modelView) : null;
  const serviceTabs = sections
    ? SERVICE_TABS.filter((tab) => sections.modelServices.includes(TAB_CAPABILITY[tab]))
    : SERVICE_TABS;
  const listed = (id: SettingsSection) =>
    id === 'sandbox'
      ? sandboxSettingsAvailable
      : id === 'skills'
        ? skillsAvailable
        : id === 'token-plan'
          ? !sections || sections.tokenPlan
          : id === 'model-services'
            ? serviceTabs.length > 0
            : true;
  const nav = NAV.filter(({ id }) => listed(id));
  // A section that is not listed (asked for, or the default) lands on the first one.
  const activeSection = listed(requestedSection) ? requestedSection : nav[0].id;
  // 「模型服务」分区内的服务 tab（沿用旧一级分区值）
  const [requestedTab, setServiceTab] = useState<ServiceTab>('providers');
  const serviceTab = serviceTabs.includes(requestedTab) ? requestedTab : serviceTabs[0];

  // Navigate to initialSection when dialog opens
  useEffect(() => {
    if (open && initialSection) {
      if (SERVICE_TABS.includes(initialSection as ServiceTab)) {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- Sync service tab from legacy section value
        setServiceTab(initialSection as ServiceTab);
        setActiveSection('model-services');
      } else {
        setActiveSection(initialSection);
      }
    }
  }, [open, initialSection]);

  // The Token Plan section puts its region switch in the header.
  const [regionSlot, setRegionSlot] = useState<HTMLDivElement | null>(null);

  // Resizable sidebar width
  const [sidebarWidth, setSidebarWidth] = useState(192);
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
      const newWidth = Math.max(120, Math.min(360, startWidth + delta));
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

  // Get header content based on section
  const getHeaderContent = () => {
    switch (activeSection) {
      case 'model-services':
        return (
          <div>
            <h2 className="text-lg font-semibold">{t('settings.modelServices.nav')}</h2>
            <p className="text-xs text-muted-foreground">
              {t(SERVICE_TAB_DESCRIPTIONS[serviceTab])}
            </p>
          </div>
        );
      case 'course-models':
        return <h2 className="text-lg font-semibold">{t('settings.courseModels.nav')}</h2>;
      case 'sandbox':
        return <h2 className="text-lg font-semibold">{t('sandbox.settings.title')}</h2>;
      case 'general':
        return <h2 className="text-lg font-semibold">{t('settings.systemSettings')}</h2>;
      case 'skills':
        return (
          <>
            <Sparkles className="h-6 w-6 text-muted-foreground" />
            <h2 className="text-lg font-semibold">{t('settings.skills.title')}</h2>
          </>
        );
      case 'token-plan':
        return (
          <div className="flex min-w-0 items-baseline gap-3">
            <h2 className="shrink-0 text-lg font-semibold">{t('settings.tokenPlan.nav')}</h2>
            {/* Beside the region switch on a narrow dialog there is no room for it. */}
            <p className="hidden min-w-0 truncate text-xs text-muted-foreground lg:block">
              {t('settings.tokenPlan.subtitle')}
            </p>
          </div>
        );
      default:
        return null;
    }
  };

  const fillsHeight = activeSection === 'model-services' || activeSection === 'course-models';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="home-settings-dialog h-[85vh] p-0 gap-0 block max-sm:h-[100dvh] max-sm:max-w-none max-sm:rounded-none"
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">{t('settings.title')}</DialogTitle>
        <DialogDescription className="sr-only">{t('settings.description')}</DialogDescription>
        {/* Below `sm` the nav becomes a strip above the panel. */}
        <div className="flex h-full flex-col overflow-hidden sm:flex-row">
          {/* Left Sidebar - Navigation */}
          <div
            className="flex flex-shrink-0 gap-1 overflow-x-auto border-b bg-muted/30 p-2 sm:block sm:w-[var(--settings-nav-width)] sm:space-y-1 sm:overflow-visible sm:border-b-0 sm:p-3"
            style={{ '--settings-nav-width': `${sidebarWidth}px` } as React.CSSProperties}
          >
            {nav.map(({ id, icon: Icon, label }) => (
              <button
                key={id}
                data-testid={`settings-nav-${id}`}
                onClick={() => setActiveSection(id)}
                className={cn(
                  'flex shrink-0 items-center gap-3 whitespace-nowrap px-3 py-2 text-sm rounded-lg transition-colors text-left min-w-0 sm:w-full sm:whitespace-normal',
                  activeSection === id
                    ? 'bg-primary/10 text-primary font-medium'
                    : 'hover:bg-muted',
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{t(label)}</span>
              </button>
            ))}
          </div>

          {/* Sidebar resize handle */}
          <div
            onMouseDown={(e) => handleResizeStart(e)}
            className="hidden flex-shrink-0 w-[5px] cursor-col-resize group sm:flex justify-center"
          >
            <div className="w-px h-full bg-border group-hover:bg-primary/50 transition-colors" />
          </div>

          {/* Right - Configuration Panel */}
          <div className="flex-1 flex flex-col overflow-hidden min-w-0">
            {/* Header */}
            <div
              className={cn(
                'flex items-center justify-between gap-3 border-b p-4 sm:p-5',
                activeSection === 'token-plan' && 'max-sm:flex-wrap',
              )}
            >
              <div className="flex items-center gap-3">{getHeaderContent()}</div>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {activeSection === 'token-plan' && <div ref={setRegionSlot} />}
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('common.close')}
                  onClick={() => onOpenChange(false)}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </div>

            {/* Content */}
            <div
              className={cn(
                // Token Plan packs two columns: a little less padding.
                activeSection === 'token-plan' ? 'p-3 sm:p-4' : 'p-3 sm:p-5',
                fillsHeight ? 'flex min-h-0 flex-1 flex-col pt-3' : 'flex-1 overflow-y-auto',
              )}
            >
              {activeSection === 'general' && <GeneralSettings />}
              {activeSection === 'sandbox' && <SandboxSettings />}

              {activeSection === 'skills' && <SkillSettings />}

              {activeSection === 'token-plan' && (
                <ServerSettingsGate>
                  {(view, apply) => (
                    <TokenPlanSettings view={view} apply={apply} regionSlot={regionSlot} />
                  )}
                </ServerSettingsGate>
              )}

              {activeSection === 'course-models' && (
                <ServerSettingsGate>
                  {(view, apply) => (
                    <CourseModelMap
                      view={view}
                      apply={apply}
                      onManageProviders={(section) => {
                        if (section === 'model-services') setServiceTab('providers');
                        setActiveSection(section);
                      }}
                    />
                  )}
                </ServerSettingsGate>
              )}

              {activeSection === 'model-services' && (
                <ServerSettingsGate>
                  {(view, apply) => (
                    <ModelServicesPanel
                      view={view}
                      apply={apply}
                      tabs={serviceTabs}
                      tab={serviceTab}
                      onTabChange={setServiceTab}
                    />
                  )}
                </ServerSettingsGate>
              )}
            </div>

            {/* Footer: every change is saved as it is made; only close here. The
                Token Plan section links this deployment's usage (in System). */}
            <div className="flex items-center justify-end gap-3 px-5 py-3 border-t bg-muted/30">
              {activeSection === 'token-plan' && listed('general') && (
                <p className="mr-auto flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                  <BarChart3 className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('settings.tokenPlan.deploymentUsage')}</span>
                  <span aria-hidden="true">·</span>
                  <span>{t('settings.tokenPlan.deploymentUsageNote')}</span>
                  <button
                    type="button"
                    onClick={() => setActiveSection('general')}
                    className="rounded-sm font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {t('settings.tokenPlan.viewStats')} →
                  </button>
                </p>
              )}
              <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                {t('settings.close')}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
