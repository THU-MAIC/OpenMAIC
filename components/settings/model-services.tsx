'use client';

// Models and services: quick access on top, then one row per capability with the
// provider and model that serve it. Everything else (a capability's providers, a
// provider's form) opens in place of this page, with the way back at its top.

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

import { useI18n } from '@/lib/hooks/use-i18n';
import type { ApplyChange, ModelSettingsView } from '@/lib/model-settings/client';
import type { SandboxSettingsView } from '@/lib/sandbox/settings';
import type { SettingsSection } from '@/lib/types/settings';

import {
  CAPABILITY_GROUPS,
  groupOf,
  type CapabilityGroupId,
  type CapabilityPart,
} from './capability-groups';
import { CapabilityView } from './capability-view';
import { RowPicker } from './models/row-picker';
import { OLIVE_ID, useOlivePlan } from './olive-plan';
import { PlanView } from './plan-view';
import { ProviderForm } from './provider-form';
import { hasQuickCard, QuickAccess } from './quick-access';
import { groupTarget } from './service-summary';
import { useSettingsEscape } from './settings-dialog-context';
import { SettingsGlyph, SettingsPage } from './settings-layout';
import { SettingsTag } from './sub-view';
import { UnimportedSettingsNotice } from './unimported-settings-notice';

/** The capability values the settings dialog still accepts as opener sections. */
export type ServiceTab = Extract<
  SettingsSection,
  'providers' | 'image' | 'video' | 'tts' | 'asr' | 'pdf' | 'web-search' | 'web-fetch'
>;

export const SERVICE_TABS = [
  'providers',
  'image',
  'video',
  'tts',
  'asr',
  'pdf',
  'web-fetch',
  'web-search',
] as const satisfies readonly ServiceTab[];

export const SERVICE_TAB_LABELS: Record<ServiceTab, string> = {
  providers: 'settings.providers',
  image: 'settings.imageSettings',
  video: 'settings.videoSettings',
  tts: 'settings.ttsSettings',
  asr: 'settings.asrSettings',
  pdf: 'settings.documentParsingSettings',
  'web-fetch': 'settings.webFetchSettings',
  'web-search': 'settings.webSearchSettings',
};

/** The capability, and the half of it, a section an opener asked for lands on. */
const TAB_SLOT: Record<ServiceTab, string> = {
  providers: 'llm',
  image: 'image',
  video: 'video',
  tts: 'tts',
  asr: 'asr',
  pdf: 'document',
  'web-fetch': 'webFetch',
  'web-search': 'webSearch',
};

/** E2B by name; a compatible service of one's own by its domain. */
export function sandboxServiceName({
  apiUrl,
  domain,
}: Pick<SandboxSettingsView['fields'], 'apiUrl' | 'domain'>): string {
  const own = domain || apiUrl;
  return !own || /(^|[./])e2b\.(app|dev)/.test(own) ? 'E2B' : own;
}

/** What is open: the page itself, or one of the views under a capability. */
type Nav =
  | { view: 'main' }
  | { view: 'capability'; group: CapabilityGroupId; slot: string }
  /** `entryId` null: an endpoint of the workspace's own. */
  | { view: 'form'; group: CapabilityGroupId; slot: string; entryId: string | null }
  | { view: 'plan'; group: CapabilityGroupId; slot: string; presetId: string };

const DEPTH: Record<Nav['view'], number> = { main: 0, capability: 1, form: 2, plan: 2 };

const landing = (tab: ServiceTab | undefined): Nav => {
  const slot = tab && TAB_SLOT[tab];
  const group = CAPABILITY_GROUPS.find(({ parts }) => parts.some((part) => part.slot === slot));
  return group && slot ? { view: 'capability', group: group.id, slot } : { view: 'main' };
};

export function ModelServicesPanel({
  view,
  apply,
  initialTab,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  /** A section an opener asked for: starts on that capability. */
  initialTab?: ServiceTab;
}) {
  const { t } = useI18n();
  const [nav, setNav] = useState<Nav>(() => landing(initialTab));
  const [motion, setMotion] = useState('');
  const [plan, setPlan] = useState<string | null>(null);
  const olive = useOlivePlan(view, apply, nav.view === 'main' && plan === OLIVE_ID, () =>
    setPlan(null),
  );

  // Going back returns to where the page was, and to the control that led away.
  const root = useRef<HTMLDivElement>(null);
  const places = useRef<{ scroll: number; focus: string | undefined }[]>([]);
  const scroller = () => root.current?.closest<HTMLElement>('[data-settings-scroll]');
  const restore = useRef<{ scroll: number; focus?: string } | null>(null);
  useLayoutEffect(() => {
    const place = restore.current;
    if (!place) return;
    restore.current = null;
    const el = scroller();
    if (el) el.scrollTop = place.scroll;
    if (place.focus) document.getElementById(place.focus)?.focus({ preventScroll: true });
  }, [nav]);

  const go = (next: Nav, from?: string) => {
    const change = DEPTH[next.view] - DEPTH[nav.view];
    if (change > 0) {
      for (let depth = DEPTH[nav.view]; depth < DEPTH[next.view]; depth++) {
        places.current[depth] = {
          scroll: scroller()?.scrollTop ?? 0,
          focus: from ?? (document.activeElement?.id || undefined),
        };
      }
      restore.current = { scroll: 0 };
    } else if (change < 0) {
      restore.current = places.current[DEPTH[next.view]] ?? { scroll: 0 };
      places.current.length = DEPTH[next.view];
    } else {
      restore.current = { scroll: 0 };
    }
    setMotion(change > 0 ? 'settings-forward' : change < 0 ? 'settings-backward' : '');
    setNav(next);
  };
  const toMain = () => go({ view: 'main' });
  const leave = () => {
    if (nav.view === 'form' || nav.view === 'plan') {
      go({ view: 'capability', group: nav.group, slot: nav.slot });
    } else {
      toMain();
    }
  };
  useSettingsEscape(nav.view === 'capability' || nav.view === 'plan', leave);

  const group = nav.view === 'main' ? undefined : groupOf(nav.group);
  const part: CapabilityPart | undefined =
    nav.view === 'main'
      ? undefined
      : (group?.parts.find((entry) => entry.slot === nav.slot) ?? group?.parts[0]);

  const openPlan = (presetId: string) => {
    if (nav.view === 'main') return;
    if (!hasQuickCard(presetId)) return go({ ...nav, view: 'plan', presetId });
    toMain();
    restore.current = { scroll: 0, focus: `quick-card-${presetId}` };
    setPlan(presetId);
    // Its card starts signing in when pressed; asking for it by name is the same.
    if (presetId === olive.preset?.id && !olive.expired && !olive.connected) olive.connect();
  };

  const frame = (key: string, content: ReactNode) => (
    <div ref={root} key={key} className={motion}>
      {content}
    </div>
  );

  if (nav.view === 'form' && group && part) {
    return frame(
      `form:${part.slot}:${nav.entryId}`,
      <ProviderForm
        view={view}
        apply={apply}
        group={group}
        part={part}
        entryId={nav.entryId}
        onBack={leave}
        onMain={toMain}
      />,
    );
  }
  if (nav.view === 'plan' && group) {
    return frame(
      `plan:${nav.presetId}`,
      <PlanView view={view} apply={apply} group={group} presetId={nav.presetId} onBack={leave} />,
    );
  }
  if (nav.view === 'capability' && group && part) {
    return frame(
      `capability:${part.slot}`,
      <CapabilityView
        view={view}
        apply={apply}
        group={group}
        part={part}
        onPart={(next) => go({ ...nav, slot: next.slot })}
        onSwitch={(id) => go({ view: 'capability', group: id, slot: groupOf(id).parts[0].slot })}
        onBack={toMain}
        onOpen={(entryId) => go({ ...nav, view: 'form', entryId })}
        onCustom={() => go({ ...nav, view: 'form', entryId: null })}
        onPlan={openPlan}
      />,
    );
  }

  return frame(
    'main',
    <SettingsPage title={t('settings.modelServices.nav')}>
      <UnimportedSettingsNotice view={view} />
      <QuickAccess view={view} apply={apply} olive={olive} open={plan} onOpenChange={setPlan} />
      <section aria-labelledby="settings-services">
        <h3 id="settings-services" className="settings-label mb-2">
          {t('settings.serviceRows.title')}
        </h3>
        <ul className="grid grid-cols-1 gap-2.5 @lg:grid-cols-2">
          {CAPABILITY_GROUPS.map((entry) => {
            const target = groupTarget(view, entry, t);
            const name = t(entry.nameKey);
            return (
              <li
                key={entry.id}
                data-testid={`settings-capability-${entry.id}`}
                className="settings-card flex min-h-13 min-w-0 items-center gap-2.5 py-2 pe-2.5 ps-3"
              >
                <SettingsGlyph icon={entry.icon} hue={entry.hue} />
                <span className="flex shrink-0 items-center gap-2 text-[13.5px] font-medium">
                  {name}
                  {entry.id === 'chat' && !target && (
                    <SettingsTag>{t('settings.serviceRows.required')}</SettingsTag>
                  )}
                </span>
                <span className="flex min-w-0 flex-1 justify-end">
                  {target ? (
                    <RowPicker
                      view={view}
                      apply={apply}
                      group={entry}
                      onManage={(chosen) =>
                        go(
                          { view: 'capability', group: entry.id, slot: chosen.slot },
                          `settings-pick-${entry.id}`,
                        )
                      }
                    />
                  ) : (
                    <button
                      type="button"
                      id={`settings-pick-${entry.id}`}
                      aria-label={`${t('settings.serviceRows.configure')} ${name}`}
                      onClick={() =>
                        go({ view: 'capability', group: entry.id, slot: entry.parts[0].slot })
                      }
                      className="settings-focus inline-flex h-8 items-center gap-0.5 rounded-lg px-2 text-[13px] font-medium text-(--settings-soft) outline-none transition-colors hover:bg-(--settings-hover) hover:text-foreground"
                    >
                      {t('settings.serviceRows.configure')}
                      <ChevronRight
                        className="size-3.5 text-(--settings-mute) rtl:rotate-180"
                        aria-hidden="true"
                      />
                    </button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      </section>
    </SettingsPage>,
  );
}
