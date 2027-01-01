'use client';

// Quick access: the connections that set up several capabilities at once, as a
// grid of cards that fills its rows. Olive leads it, wider and faintly tinted. A
// card carries its mark, its name and which of the six capabilities it serves; a
// connected one says so. Pressing one opens a panel under the cards: a sign-in, or
// a key and what to use it for. Once connected the same card keeps its menu.

import { useState, type ReactNode } from 'react';
import { ExternalLink, MoreHorizontal, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { useChatGPTPlanStatus } from '@/lib/chatgpt-plan/client';
import { CHATGPT_PLAN_PROVIDER_ID } from '@/lib/chatgpt-plan/shared';
import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import { TOKEN_PLAN_PRESETS, tokenPlanInRegion } from '@/lib/config/token-plan-presets';
import { useI18n } from '@/lib/hooks/use-i18n';
import type {
  ApplyChange,
  ModelSettingsView,
  PresetView,
  ProviderView,
} from '@/lib/model-settings/client';
import { personalAccountPlan } from '@/lib/model-settings/server-accounts';
import { planProvider, type ServiceEntry } from '@/lib/model-settings/services';
import { canAddService, tokenPlanListed } from '@/lib/model-settings/shape';
import { cn } from '@/lib/utils';

import { CAPABILITY_GROUPS } from './capability-groups';
import { ChatGPTPlanAccount } from './chatgpt-plan-account';
import { OliveExpired, OliveMenu, OliveSignInPanel, OLIVE_ID, type OlivePlan } from './olive-plan';
import { planFigure } from './plan-card';
import { PlanKeyForm } from './plan-key-form';
import { usePlanQuotas } from './plan-quota';
import { removeServiceProvider, reportApply, type ProviderFields } from './server-settings';
import { ServiceLogo } from './service-logo';
import { SettingsPopoverContent, useSettingsEscape } from './settings-dialog-context';
import { ConfirmButton } from './settings-layout';

const QA = 'settings.quickAccess';

/** The plans with a card, in the order of the cards; ChatGPT's comes last. */
const CARD_PLANS = [
  'olive',
  'volcengine-ark',
  'minimax',
  'minimax-intl',
  'kimi',
  'kimi-intl',
  'deepseek',
];

/** Whether a plan is connected from a card here. */
export const hasQuickCard = (presetId: string) =>
  presetId === CHATGPT_PLAN_PROVIDER_ID ||
  CARD_PLANS.some((planId) => tokenPlanPresetId(planId) === presetId);

export interface QuickPlan {
  /** The preset's id. */
  id: string;
  kind: 'olive' | 'key' | 'chatgpt';
  name: string;
  icon?: string;
  preset?: PresetView;
  provider?: ProviderView;
  websiteUrl?: string;
  /** ChatGPT's service entry. */
  entry?: ServiceEntry;
}

/**
 * The cards to show. A plan sold in one region is shown to the readers of that
 * region; one that is connected, or was just asked for by name, always is.
 */
export function quickPlans(
  view: ModelSettingsView,
  locale: string,
  t: (key: string) => string,
  asked?: string | null,
): QuickPlan[] {
  const region = locale.toLowerCase().startsWith('zh') ? 'domestic' : 'international';
  const plans = CARD_PLANS.flatMap((planId): QuickPlan[] => {
    const plan = TOKEN_PLAN_PRESETS.find((entry) => entry.id === planId);
    if (!plan) return [];
    const id = tokenPlanPresetId(plan.id);
    const preset = view.presets.find((entry) => entry.id === id);
    const provider = planProvider(view, id);
    if (!provider && !(preset && tokenPlanListed(view, preset))) return [];
    if (!provider && asked !== id && !tokenPlanInRegion(plan, region)) return [];
    return [
      {
        id,
        kind: plan.id === OLIVE_ID ? 'olive' : 'key',
        name: plan.id === 'volcengine-ark' ? t(`${QA}.ark`) : plan.name,
        icon: plan.icon,
        preset,
        provider,
        websiteUrl: plan.websiteUrl,
      },
    ];
  });
  const chatgpt = personalAccountPlan(view, canAddService(view, 'chat'));
  if (chatgpt) {
    plans.push({
      id: CHATGPT_PLAN_PROVIDER_ID,
      kind: 'chatgpt',
      name: t('settings.providerNames.chatgpt-plan'),
      icon: '/logos/openai.svg',
      preset: chatgpt.preset,
      provider: chatgpt.provider,
      entry: chatgpt,
    });
  }
  return plans;
}

/** Whether a key plan can serve: the server's own, or the workspace's with a readable key. */
const keyConnected = (provider: ProviderView | undefined) =>
  !!provider &&
  (provider.source === 'deployment' || (!!provider.key?.set && !provider.key.unreadable));

/** The six capabilities under a card's name, dark where the plan serves them. */
function CapabilityIcons({ plan }: { plan: QuickPlan }) {
  const { t } = useI18n();
  const offered =
    plan.kind === 'chatgpt'
      ? { chat: true }
      : (plan.provider?.capabilities ?? plan.preset?.capabilities ?? {});
  return (
    <span className="flex gap-1">
      {CAPABILITY_GROUPS.map(({ id, nameKey, icon: Icon, parts }) => {
        const on = parts.some((part) => (offered as Record<string, unknown>)[part.capability]);
        const name = t(nameKey);
        const title = on ? name : t(`${QA}.notOffered`, { name });
        return (
          <span
            key={id}
            title={title}
            data-offered={on ? '' : undefined}
            className={cn(
              'pointer-events-auto grid size-3 place-items-center',
              on ? 'text-(--settings-soft)' : 'text-(--settings-faint)/45',
            )}
          >
            <Icon className="size-3" strokeWidth={1.9} aria-hidden="true" />
            <span className="sr-only">{title}</span>
          </span>
        );
      })}
    </span>
  );
}

function QuickCard({
  plan,
  open,
  connected,
  status,
  problem,
  action,
  lead,
  menu,
  onPress,
}: {
  plan: QuickPlan;
  open: boolean;
  connected: boolean;
  /** Once connected: the credits left, or the key's mask. */
  status?: ReactNode;
  /** Why a connection that was made does not work now. */
  problem?: string;
  /** What pressing the leading card does, while it is not connected. */
  action?: string;
  /** The width of the leading card; the others take one column. */
  lead?: string;
  /** What the menu holds; without one the card opens its panel. */
  menu?: (close: () => void) => ReactNode;
  onPress: () => void;
}) {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const label = t(plan.kind === 'key' ? `${QA}.connected` : 'settings.tokenPlan.statusConnected');
  return (
    <li
      data-testid={`quick-card-${plan.id}`}
      data-connected={connected ? '' : undefined}
      className={cn(
        'settings-tile relative flex min-h-16 min-w-0 items-center gap-3 rounded-xl border py-2.5 ps-3',
        lead ? `settings-tile-lead gap-3.5 ps-3.5 ${lead}` : 'bg-(--settings-card)',
        menu ? 'pe-9' : lead ? 'pe-3.5' : 'pe-3',
        open &&
          'border-(--settings-accent)! shadow-[0_0_0_3px_color-mix(in_srgb,var(--settings-accent)_14%,transparent)]!',
      )}
    >
      <button
        type="button"
        id={`quick-card-${plan.id}`}
        aria-label={[plan.name, connected ? label : action].filter(Boolean).join(', ')}
        aria-expanded={menu ? menuOpen : open}
        onClick={() => (menu ? setMenuOpen(true) : onPress())}
        className="settings-focus absolute inset-0 rounded-[inherit] outline-none"
      />
      <span className="pointer-events-none relative shrink-0">
        <ServiceLogo src={plan.icon} size={lead ? 38 : 34} className="rounded-[9px]" />
        {connected && (
          <i className="absolute -bottom-0.5 -end-0.5 size-2.5 rounded-full bg-(--settings-ok) ring-2 ring-(--settings-card)" />
        )}
      </span>
      <div className="pointer-events-none relative min-w-0 flex-1">
        <p
          className={cn('truncate font-semibold leading-[18px]', lead ? 'text-sm' : 'text-[13px]')}
          title={plan.name}
        >
          {plan.name}
        </p>
        <div className="mt-1 flex h-4 items-center">
          {problem ? (
            <p
              className="min-w-0 truncate text-[11.5px] leading-4 text-(--settings-warn-ink)"
              title={problem}
            >
              {problem}
            </p>
          ) : connected && !lead ? (
            <p
              className="min-w-0 truncate text-[11.5px] leading-4 tabular-nums text-(--settings-mute)"
              title={typeof status === 'string' ? `${label} · ${status}` : label}
            >
              {status ?? label}
            </p>
          ) : (
            <CapabilityIcons plan={plan} />
          )}
        </div>
      </div>
      {lead &&
        (connected ? (
          <p className="pointer-events-none relative shrink-0 text-[13px] font-medium tabular-nums text-(--settings-soft)">
            {status ?? label}
          </p>
        ) : (
          // The whole card is the button; this is the part of it that says so.
          <span
            aria-hidden="true"
            className="pointer-events-none relative inline-flex h-8 shrink-0 items-center rounded-lg bg-(--settings-ink) px-3.5 text-[13px] font-medium text-(--settings-on-ink)"
          >
            {action}
          </span>
        ))}
      {menu && (
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={t(`${QA}.more`, { name: plan.name })}
              className="settings-focus absolute end-2 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-md text-(--settings-mute) outline-none transition-colors hover:bg-(--settings-hover) hover:text-foreground"
            >
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </button>
          </PopoverTrigger>
          <SettingsPopoverContent>{menu(() => setMenuOpen(false))}</SettingsPopoverContent>
        </Popover>
      )}
    </li>
  );
}

/** The menu of a connected key plan: what is left, its key, its site and removing it. */
function KeyPlanMenu({
  plan,
  figure,
  onEdit,
  onRemove,
}: {
  plan: QuickPlan;
  figure?: { value: string; caption?: string };
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const own = plan.provider?.source === 'workspace';
  const item =
    'settings-focus flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-start text-[13px] font-medium outline-none transition-colors hover:bg-(--settings-hover)';
  return (
    <div className="w-[264px]">
      {figure && (
        <div className="border-b px-4 py-3">
          <p className="break-words text-lg font-semibold leading-6 tabular-nums">{figure.value}</p>
          {figure.caption && <p className="text-xs text-(--settings-mute)">{figure.caption}</p>}
        </div>
      )}
      <div className="p-1.5">
        {own && (
          <button type="button" className={item} onClick={onEdit}>
            {t(`${QA}.edit`)}
          </button>
        )}
        {plan.websiteUrl && (
          <a className={item} href={plan.websiteUrl} target="_blank" rel="noopener noreferrer">
            <span className="min-w-0 flex-1">{t(`${QA}.site`, { name: plan.name })}</span>
            <ExternalLink className="size-3.5 text-(--settings-mute)" aria-hidden="true" />
          </a>
        )}
        {own ? (
          <ConfirmButton
            className="h-9 w-full justify-start"
            label={t(`${QA}.remove`)}
            confirmLabel={t(`${QA}.confirmRemove`)}
            onConfirm={onRemove}
          />
        ) : (
          <p className="px-2.5 py-1.5 text-xs text-(--settings-mute)">
            {t('settings.modelServices.byAdministrator')}
          </p>
        )}
      </div>
    </div>
  );
}

export function QuickAccess({
  view,
  apply,
  olive,
  open,
  onOpenChange,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  olive: OlivePlan;
  /** The plan whose panel is open, by preset id. */
  open: string | null;
  onOpenChange: (id: string | null) => void;
}) {
  const { t, locale } = useI18n();
  const plans = quickPlans(view, locale, t, open);
  const chatgpt = plans.find((plan) => plan.kind === 'chatgpt');
  const account = useChatGPTPlanStatus(!!chatgpt).status;
  const accountConnected = account?.available === true && account.state === 'connected';
  const quotas = usePlanQuotas(
    plans.flatMap(({ kind, provider }) =>
      kind === 'key' && provider?.source === 'workspace' && keyConnected(provider)
        ? [provider.id]
        : [],
    ),
  );
  const current = plans.find((plan) => plan.id === open);

  const close = () => {
    if (current?.kind === 'olive') olive.cancel();
    onOpenChange(null);
    if (current) {
      requestAnimationFrame(() => document.getElementById(`quick-card-${current.id}`)?.focus());
    }
  };
  useSettingsEscape(!!current, close);

  if (!plans.length) return null;

  const press = (plan: QuickPlan) => {
    if (open === plan.id) return close();
    if (current?.kind === 'olive') olive.cancel();
    onOpenChange(plan.id);
    if (plan.kind === 'olive' && !olive.expired) olive.connect();
  };

  // Olive takes the columns the other cards leave over, so the rows come out full.
  const lead = plans.some((plan) => plan.kind === 'olive');
  const others = plans.length - (lead ? 1 : 0);
  const threes = lead ? others !== 2 : others % 3 === 0;
  const leadSpan = cn('col-span-2', (others === 0 || others === 3) && '@lg:col-span-3');

  const card = (plan: QuickPlan) => {
    const shared = { plan, open: open === plan.id, onPress: () => press(plan) };
    if (plan.kind === 'olive') {
      const answer = olive.quota?.quota;
      const figure = planFigure(answer, t, locale);
      const credits = answer?.status === 'credits';
      return (
        <QuickCard
          key={plan.id}
          {...shared}
          connected={olive.connected}
          problem={olive.expired ? t('settings.planAccount.expired') : undefined}
          status={
            credits
              ? t(`${QA}.credits`, { n: figure.value })
              : answer?.status === 'no-subscription'
                ? figure.value
                : undefined
          }
          lead={leadSpan}
          action={t('settings.olive.signIn')}
          menu={
            olive.connected
              ? (closeMenu) => <OliveMenu olive={olive} onClose={closeMenu} />
              : undefined
          }
        />
      );
    }
    if (plan.kind === 'chatgpt') {
      return (
        <QuickCard
          key={plan.id}
          {...shared}
          connected={accountConnected}
          status={accountConnected ? account.email : undefined}
        />
      );
    }
    const connected = keyConnected(plan.provider);
    const quota = plan.provider && quotas.entries[plan.provider.id]?.quota;
    const known =
      quota && quota.status !== 'unavailable' ? planFigure(quota, t, locale) : undefined;
    return (
      <QuickCard
        key={plan.id}
        {...shared}
        connected={connected}
        problem={
          plan.provider?.key?.unreadable ? t('settings.serverConfig.keyUnreadable') : undefined
        }
        status={plan.provider?.key?.mask}
        menu={
          connected
            ? (closeMenu) => (
                <KeyPlanMenu
                  plan={plan}
                  figure={known}
                  onEdit={() => {
                    closeMenu();
                    onOpenChange(plan.id);
                  }}
                  onRemove={() => {
                    closeMenu();
                    if (open === plan.id) onOpenChange(null);
                    if (plan.provider) void removeServiceProvider(view, apply, plan.provider.id, t);
                  }}
                />
              )
            : undefined
        }
      />
    );
  };

  return (
    <section aria-labelledby="settings-quick-access">
      <h3 id="settings-quick-access" className="settings-label mb-2">
        {t(`${QA}.title`)}
      </h3>
      <ul className={cn('grid grid-cols-2 gap-2.5', threes && '@lg:grid-cols-3')}>
        {plans.map(card)}
      </ul>
      {current && (
        <QuickPanel
          key={current.id}
          view={view}
          apply={apply}
          plan={current}
          olive={olive}
          onClose={close}
        />
      )}
    </section>
  );
}

function QuickPanel({
  view,
  apply,
  plan,
  olive,
  onClose,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  plan: QuickPlan;
  olive: OlivePlan;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const saveModels = async (fields: ProviderFields) => {
    if (!plan.entry) return false;
    return reportApply(
      await apply(
        { kind: 'provider', id: plan.entry.id, preset: CHATGPT_PLAN_PROVIDER_ID, ...fields },
        view,
      ),
      t,
    );
  };
  return (
    <div
      role="group"
      aria-label={plan.name}
      data-testid="quick-panel"
      className="settings-unfold settings-panel mt-2.5"
    >
      <div className="mb-3 flex items-center gap-2">
        <ServiceLogo src={plan.icon} size={24} className="rounded-md" />
        <h4 className="min-w-0 flex-1 truncate text-sm font-semibold" title={plan.name}>
          {plan.name}
        </h4>
        {plan.kind === 'key' && plan.websiteUrl && (
          <a
            href={plan.websiteUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="settings-focus inline-flex shrink-0 items-center gap-1 rounded-md px-1 text-xs font-medium text-(--settings-accent-ink) outline-none hover:underline"
          >
            {t('settings.providerLinks.getApiKey')}
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        )}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={t('common.close')}
          onClick={onClose}
          className="text-(--settings-mute)"
        >
          <X className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      {plan.kind === 'olive' &&
        (olive.expired && !olive.signIn.pending && !olive.signIn.busy && !olive.signIn.failure ? (
          <OliveExpired olive={olive} onDisconnected={onClose} />
        ) : (
          <OliveSignInPanel olive={olive} />
        ))}
      {plan.kind === 'chatgpt' && (
        <ChatGPTPlanAccount save={plan.entry?.state === 'deployment' ? undefined : saveModels} />
      )}
      {plan.kind === 'key' && plan.preset && (
        <PlanKeyForm
          view={view}
          apply={apply}
          preset={plan.preset}
          provider={plan.provider?.source === 'workspace' ? plan.provider : undefined}
          name={plan.name}
          onDone={onClose}
          onCancel={onClose}
        />
      )}
    </div>
  );
}
