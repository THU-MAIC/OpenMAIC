'use client';

// The "Token Plan" section. On the left, the region's plans: the connected
// ones in priority order, each with what is left of its quota (or its
// balance) and a warning when its tier lacks a capability, then the ones not
// connected. On the right, the selected plan: its account (key, priority,
// vendor console), its quota as meters with reset times, what it gives the
// workspace as one card per capability, and its models and default routing
// folded away. A plan is a provider of the workspace's model settings on the
// server: saving its key adds that provider (or replaces its key) and applies
// the plan's recommended configuration to the slots. When that would replace
// models the workspace picked, the user is asked first: the plan's setup, or
// keep theirs and fill only the empty slots. Disconnecting removes the
// provider. A plan with an account is connected by signing in instead of with
// a key; the server then saves its credential the same way. The ChatGPT plan
// uses the personal installation's account and saves its discovered models
// without assigning any slots.

import { useState, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  ChevronDown,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Layers,
  Loader2,
  MoreHorizontal,
  Sparkles,
  Unlink,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { errorText } from '@/lib/i18n/error-text';
import { useI18n } from '@/lib/hooks/use-i18n';
import { cn } from '@/lib/utils';
import { useChatGPTPlanStatus } from '@/lib/chatgpt-plan/client';
import { CHATGPT_PLAN_PROVIDER_ID } from '@/lib/chatgpt-plan/shared';
import {
  TOKEN_PLAN_PRESETS,
  MODALITY_ORDER,
  tokenPlanInRegion,
  type TokenPlanPreset,
  type TokenPlanModality,
  type TokenPlanRegion,
} from '@/lib/config/token-plan-presets';
import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import {
  modelSettingsClient,
  type ApplyChange,
  type ModelSettingsView,
  type PresetView,
  type ProviderView,
} from '@/lib/model-settings/client';
import { modelName, providerLabel, splitRef } from '@/lib/model-settings/edit';
import { planProvider, type ServiceEntry } from '@/lib/model-settings/services';
import { accountPlanEntry, settingsShape, tokenPlanListed } from '@/lib/model-settings/shape';
import {
  connectConflicts,
  connectTokenPlan,
  type PlanApplyMode,
  type PlanConflict,
} from '@/lib/model-settings/token-plan';
import { usePlanSignIn } from '@/lib/plan-accounts/client';
import {
  applyErrorText,
  CredentialStorageHint,
  reportApply,
  ServerOnlyNotice,
  type ProviderFields,
} from './server-settings';
import { MS, slotName } from './models/slot-meta';
import { CARD_CAPABILITIES, PlanCapabilities, planModels } from './plan-capabilities';
import { isBalanceOnly, PlanQuotaCard, QuotaSummary, usePlanQuotas } from './plan-quota';
import { ChatGPTPlanAccount } from './chatgpt-plan-account';
import { PlanAccountSignIn } from './plan-account-sign-in';
import { AccountPlanQuota } from './plan-purchase';
import { REGISTRY_INFO } from './service-display';
import { formatContextWindow } from './utils';

const PA = 'settings.planAccount';
const REGIONS: readonly TokenPlanRegion[] = ['domestic', 'international'];
type ListedPlan = TokenPlanPreset | Pick<TokenPlanPreset, 'id' | 'name' | 'icon'>;
const hasKeyPreset = (plan: ListedPlan): plan is TokenPlanPreset => 'modalities' in plan;
const CHAT_CAPABILITIES = CARD_CAPABILITIES.filter(({ capability }) => capability === 'chat');

/** Display-name mapping: the volcengine-ark preset is shown as "Seed". */
function presetDisplayName(preset: ListedPlan): string {
  if (preset.id === 'minimax') return 'MiniMax';
  if (preset.id === 'volcengine-ark') return 'Seed';
  return preset.name;
}

/** Balance-management link: `{vendor site}/credits`, preserving the query. */
function portalCreditsUrl(base: string): string {
  try {
    const url = new URL(base);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/credits`;
    return url.toString();
  } catch {
    return base;
  }
}

/** Models & default routing rows: capability (· stage) → the plan's default model. */
interface ModelPlanItem {
  capability: TokenPlanModality;
  stageId?: string;
  model?: string;
}

const MODEL_PLAN_STAGE_LABEL_KEYS: Record<string, string> = {
  'scene-content:slide': 'settings.tokenPlan.stageSlide',
  'scene-content:interactive': 'settings.tokenPlan.stageInteractive',
};

const MODEL_PLAN_CAPABILITY_LABEL_KEYS: Record<TokenPlanModality, string> = {
  llm: 'settings.tokenPlan.capLlm',
  image: 'settings.tokenPlan.capImage',
  video: 'settings.tokenPlan.capVideo',
  tts: 'settings.tokenPlan.capTts',
  asr: 'settings.tokenPlan.capAsr',
  document: 'settings.tokenPlan.capDocument',
  webSearch: 'settings.tokenPlan.capWebSearch',
  webFetch: 'settings.tokenPlan.capWebFetch',
};

/** The slot capability a modality's provider serves. */
const MODALITY_CAPABILITY = {
  llm: 'chat',
  image: 'image',
  video: 'video',
  tts: 'tts',
  asr: 'asr',
  document: 'document',
  webSearch: 'webSearch',
  webFetch: 'webFetch',
} as const satisfies Record<TokenPlanModality, string>;

function modelPlanItems(
  preset: TokenPlanPreset,
  offered: (m: TokenPlanModality) => boolean,
): ModelPlanItem[] {
  const items: ModelPlanItem[] = [];
  const llm = offered('llm') ? preset.modalities.llm : undefined;
  if (llm) {
    items.push({ capability: 'llm', model: llm.defaultModelId ?? llm.defaultModels?.[0] });
    for (const [stageId, model] of Object.entries(llm.stageRoutes ?? {})) {
      items.push({ capability: 'llm', stageId, model });
    }
  }
  for (const capability of ['image', 'video', 'tts', 'asr'] as const) {
    const target = offered(capability) ? preset.modalities[capability] : undefined;
    if (target) {
      items.push({
        capability,
        model: target.defaultModelId ?? target.defaultModels?.[0],
      });
    }
  }
  // Modalities with no model concept (e.g. web search) do not disclose a model.
  for (const capability of ['document', 'webSearch', 'webFetch'] as const) {
    if (preset.modalities[capability] && offered(capability)) items.push({ capability });
  }
  return items;
}

/** Service logo container: TokenDance uses a filled black background, others white with size-6. */
function PresetLogo({ preset, size = 'md' }: { preset: ListedPlan; size?: 'md' | 'lg' }) {
  const box = size === 'lg' ? 'size-10' : 'size-8';
  if (!preset.icon) return <span className={cn(box, 'shrink-0 rounded-lg bg-muted')} />;
  return (
    <span
      className={cn(
        box,
        'flex shrink-0 items-center justify-center overflow-hidden rounded-lg border',
        preset.id === 'tokendance' ? 'border-transparent bg-black' : 'bg-background',
      )}
    >
      <img
        src={preset.icon}
        alt=""
        className={cn(
          'object-contain',
          preset.id === 'tokendance' ? 'size-full' : 'size-6',
          preset.id === CHATGPT_PLAN_PROVIDER_ID && 'dark:invert',
        )}
      />
    </span>
  );
}

const pill = 'inline-flex items-center rounded-full border px-1.5 py-0.5 text-[11px] font-medium';

function statusKey(connected: boolean | undefined, expired: boolean | undefined): string {
  return expired
    ? 'settings.planAccount.expired'
    : connected
      ? 'settings.tokenPlan.statusConnected'
      : 'settings.tokenPlan.statusNotConnected';
}

function PlanHeader({
  plan,
  connected,
  expired,
  region,
  preview,
  description,
  children,
}: {
  plan: ListedPlan;
  connected: boolean | undefined;
  /** Connected, but its account has to be signed in to again. */
  expired?: boolean;
  region: string;
  preview?: boolean;
  description?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const name = presetDisplayName(plan);
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-4 @xl:flex-nowrap">
      <div className="flex min-w-0 items-start gap-2.5">
        <PresetLogo preset={plan} size="lg" />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1">
            <h4 className="break-words text-base font-semibold leading-6">{name}</h4>
            {plan.name !== name && (
              <span className="text-xs text-muted-foreground">{plan.name}</span>
            )}
            {connected !== undefined && (
              <span
                className={cn(
                  pill,
                  expired
                    ? 'gap-1 border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300'
                    : connected
                      ? 'gap-1 border-green-200 bg-green-50 text-green-700 dark:border-green-900 dark:bg-green-950/40 dark:text-green-300'
                      : 'border-transparent bg-muted text-muted-foreground',
                )}
              >
                {connected && (
                  <span
                    className={cn(
                      'size-1.5 rounded-full',
                      expired ? 'bg-amber-600' : 'bg-green-600',
                    )}
                    aria-hidden="true"
                  />
                )}
                {t(statusKey(connected, expired))}
              </span>
            )}
            <span className={cn(pill, 'border-transparent bg-muted text-muted-foreground')}>
              {region}
            </span>
            {preview && (
              <span className={cn(pill, 'text-muted-foreground')}>
                {t('settings.modelServices.preview')}
              </span>
            )}
          </div>
          {description && (
            <div className="flex flex-wrap items-center gap-x-2 text-xs leading-5 text-muted-foreground">
              {description}
            </div>
          )}
        </div>
      </div>
      {children}
    </div>
  );
}

function PlanConnectionCard({
  name,
  credentialHint,
  children,
}: {
  name?: string;
  credentialHint?: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section className="space-y-3 rounded-xl border bg-muted/20 p-4">
      {name && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h5 className="text-sm font-medium">{t('settings.tokenPlan.connectTitle', { name })}</h5>
          {credentialHint && <CredentialStorageHint />}
        </div>
      )}
      {children}
    </section>
  );
}

function PlanModels({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <details className="group rounded-xl border bg-muted/40">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-xl px-4 py-2.5 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className="flex items-center gap-2">
          <Layers className="size-4 text-muted-foreground" aria-hidden="true" />
          {title}
          <span className="text-xs font-normal text-muted-foreground">
            · {t('settings.tokenPlan.modelsCount', { n: count })}
          </span>
        </span>
        <ChevronDown className="size-4 shrink-0 transition-transform motion-reduce:transition-none group-open:rotate-180" />
      </summary>
      {children}
    </details>
  );
}

function ChatGPTPlanDetail({
  view,
  apply,
  entry,
  plan,
  connected,
  serviceName,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  entry: ServiceEntry;
  plan: ListedPlan;
  connected: boolean | undefined;
  serviceName: (id: string, withRank?: boolean) => string;
}) {
  const { t } = useI18n();
  const provider = connected ? entry.provider : undefined;
  const models = provider?.capabilities.chat?.models ?? [];
  // Signing in discovers the account catalogue. Choosing a slot is a separate action.
  const saveModels = async (fields: ProviderFields) =>
    reportApply(
      await apply(
        { kind: 'provider', id: entry.id, preset: CHATGPT_PLAN_PROVIDER_ID, ...fields },
        view,
      ),
      t,
    );

  return (
    <>
      <PlanHeader
        plan={plan}
        connected={connected}
        region={t('settings.providerLinks.international')}
        preview
      />
      <PlanConnectionCard name={connected === false ? plan.name : undefined}>
        <ChatGPTPlanAccount save={entry.state === 'deployment' ? undefined : saveModels} />
      </PlanConnectionCard>
      <PlanCapabilities
        view={view}
        provider={provider}
        name={plan.name}
        cards={CHAT_CAPABILITIES}
        serviceName={serviceName}
      />
      {models.length > 0 && (
        <PlanModels title={t('settings.models')} count={models.length}>
          <ul className="divide-y border-t px-4 py-3">
            {models.map((model) => (
              <li
                key={model.id}
                className="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-medium">{model.name}</span>
                  {model.id !== model.name && (
                    <span className="ml-2 break-all font-mono text-muted-foreground">
                      {model.id}
                    </span>
                  )}
                </div>
                <span className="flex shrink-0 items-center gap-2 text-muted-foreground">
                  {model.capabilities?.vision && (
                    <span title={t('settings.capabilities.vision')}>
                      <Sparkles className="size-3" aria-label={t('settings.capabilities.vision')} />
                    </span>
                  )}
                  {model.contextWindow && (
                    <span title={t('settings.contextWindowTokens')}>
                      {formatContextWindow(model.contextWindow)}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </PlanModels>
      )}
    </>
  );
}

export function TokenPlanSettings({
  view,
  apply,
  regionSlot,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  /** Where the dialog's header hosts the region switch; without one the panel shows it. */
  regionSlot?: HTMLElement | null;
}) {
  const { t, locale } = useI18n();
  const tp = 'settings.tokenPlan';

  const accountEntry = accountPlanEntry(view);
  const { status } = useChatGPTPlanStatus(!!accountEntry);
  const accountConnected = status?.available ? status.state === 'connected' : undefined;
  const accountPlan = {
    id: CHATGPT_PLAN_PROVIDER_ID,
    name: REGISTRY_INFO.chat.name(CHATGPT_PLAN_PROVIDER_ID, t),
    icon: REGISTRY_INFO.chat.icon(CHATGPT_PLAN_PROVIDER_ID),
  };

  /** The plan's preset as the server offers it to the workspace (absent: the workspace cannot add it). */
  const presetOf = (preset: TokenPlanPreset) =>
    view.presets.find((entry) => entry.id === tokenPlanPresetId(preset.id));
  /** The plan's provider in the settings: connected when there is one. */
  const providerOf = (preset: TokenPlanPreset) => planProvider(view, tokenPlanPresetId(preset.id));

  // A region's plans connecting can still change something with, and the
  // ones already connected (to manage or disconnect); see tokenPlanListed.
  // Connected plans come first, in priority order (the preset order).
  const keyPlans =
    settingsShape(view) === 'admin'
      ? []
      : TOKEN_PLAN_PRESETS.filter((plan) => {
          const preset = presetOf(plan);
          return !!preset && tokenPlanListed(view, preset);
        });
  const plansIn = (side: TokenPlanRegion) => {
    const listed = keyPlans.filter((plan) => tokenPlanInRegion(plan, side));
    const connected: ListedPlan[] = listed.filter((plan) => !!providerOf(plan));
    const available: ListedPlan[] = listed.filter((plan) => !providerOf(plan));
    if (side === 'international' && accountEntry && status?.available !== false) {
      (accountConnected ? connected : available).push(accountPlan);
    }
    return { connected, available };
  };
  const internationalOnly =
    !!accountEntry && !keyPlans.some((plan) => tokenPlanInRegion(plan, 'domestic'));
  const [region, setRegion] = useState<TokenPlanRegion>(
    locale === 'zh-CN' && !internationalOnly ? 'domestic' : 'international',
  );
  const { connected, available } = plansIn(region);
  const showPriorityOrder = connected.length > 0 && connected.every(hasKeyPreset);
  const plans = [...connected, ...available];
  const [selectedId, setSelectedId] = useState<string>(plans[0]?.id ?? '');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [editingKey, setEditingKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  /** A connect waiting for the user to choose how to treat the slots it would replace. */
  const [pending, setPending] = useState<{
    plan: TokenPlanPreset;
    /** Absent for a plan connected by signing in. */
    key?: string;
    conflicts: PlanConflict[];
  } | null>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());

  const selected = plans.find((p) => p.id === selectedId) ?? plans[0] ?? null;

  // The quota of each connected plan with a key of the workspace's own (the
  // deployment's are not the workspace's to ask about).
  const quotaIds = connected
    .filter(hasKeyPreset)
    .map(providerOf)
    .filter(
      (provider): provider is ProviderView =>
        provider?.source === 'workspace' && !!provider.key?.set,
    )
    .map((provider) => provider.id);
  const quotas = usePlanQuotas(quotaIds);

  const signIn = usePlanSignIn((planId, outcome, code) => {
    const plan = TOKEN_PLAN_PRESETS.find((entry) => entry.id === planId);
    if (!plan) return;
    if (outcome === 'cancelled' || outcome === 'denied') {
      toast.info(t(`${PA}.cancelled`));
      return;
    }
    if (outcome !== 'connected') {
      toast.error(errorText(t, code, `${PA}.retry`));
      return;
    }
    toast.success(t(`${PA}.connected`, { name: presetDisplayName(plan) }));
    const before = providerOf(plan)?.id;
    void modelSettingsClient.load({ fresh: true });
    if (before) quotas.refresh(before, true);
  });

  /** A plan connected by signing in whose credential no longer works. */
  const accountExpired = (preset: ListedPlan): boolean => {
    const provider = hasKeyPreset(preset) && preset.account ? providerOf(preset) : undefined;
    return (
      provider?.source === 'workspace' &&
      (!!provider.key?.unreadable || quotas.entries[provider.id]?.quota?.status === 'expired')
    );
  };

  /** A connected plan's priority among the region's connected plans. */
  const rankOf = (plan: TokenPlanPreset) => connected.indexOf(plan) + 1;

  /** How a card names a service: a connected plan (with its rank, unless not wanted), else its provider. */
  const serviceName = (providerId: string, withRank = true): string => {
    const provider = view.providers.find((entry) => entry.id === providerId);
    const plan = provider
      ? TOKEN_PLAN_PRESETS.find((entry) => tokenPlanPresetId(entry.id) === provider.preset)
      : undefined;
    if (!plan) return providerLabel(view, providerId, t);
    const rank = withRank && connected.includes(plan) ? ` (#${rankOf(plan)})` : '';
    // Another connection of the plan shown: say whose it is.
    const whose =
      selected && plan.id === selected.id && provider
        ? ` · ${t(provider.source === 'deployment' ? `${tp}.deploymentConnection` : `${tp}.workspaceConnection`)}`
        : '';
    return `${presetDisplayName(plan)}${rank}${whose}`;
  };

  /** The capabilities a connected plan's account lacks. */
  const missingCards = (provider: ProviderView | undefined) =>
    CARD_CAPABILITIES.filter(({ capability }) =>
      provider?.unsupportedCapabilities?.includes(capability),
    );

  const selectPreset = (preset: ListedPlan) => {
    setSelectedId(preset.id);
    setApiKey('');
    setEditingKey(false);
    setDisconnectOpen(false);
  };

  // Switching sides selects that side's first plan.
  const selectRegion = (side: TokenPlanRegion) => {
    if (side === region) return;
    setRegion(side);
    const { connected: first, available: rest } = plansIn(side);
    const next = first[0] ?? rest[0];
    if (next) selectPreset(next);
  };

  // Disconnect = remove the plan's provider; the stages that used it follow
  // the ones above them again.
  const disconnect = async (preset: TokenPlanPreset) => {
    const provider = providerOf(preset);
    setDisconnectOpen(false);
    setApiKey('');
    setEditingKey(false);
    if (!provider || provider.source !== 'workspace') return;
    if (reportApply(await apply({ kind: 'remove-provider', id: provider.id }, view), t)) {
      toast.success(t('settings.tokenPlan.saved'));
    }
  };

  // Connect (or save a new key): add the plan's provider, or replace its key,
  // then apply the plan's recommended configuration to the slots.
  const connect = async (plan: TokenPlanPreset, key: string, mode: PlanApplyMode) => {
    const preset = presetOf(plan);
    if (!preset) return;
    setSaving(true);
    try {
      const result = await connectTokenPlan(apply, view, preset, key, mode);
      if (result.status === 'failed') {
        toast.error(applyErrorText(result, t));
        return;
      }
      if (result.status === 'partial' && result.message) {
        toast.warning(applyErrorText({ reason: result.reason ?? '', code: result.code }, t));
      }
      // The key was saved: the quota shown must be the new key's.
      if (quotaIds.includes(result.providerId)) quotas.refresh(result.providerId, true);
      setApiKey('');
      setEditingKey(false);
      toast.success(t('settings.tokenPlan.saved'));
    } finally {
      setSaving(false);
    }
  };

  // Save = connect. When the plan's recommendation would replace models the
  // workspace picked, ask first; otherwise apply it straight away.
  const handleApply = async (selected: TokenPlanPreset, key?: string) => {
    const trimmedKey = key?.trim();
    if (!trimmedKey && !selected.account) return;
    const preset = presetOf(selected);
    if (!preset) return;
    const conflicts = connectConflicts(view, preset);
    if (conflicts.length) {
      setPending({ plan: selected, key: trimmedKey, conflicts });
      return;
    }
    await proceed(selected, trimmedKey, 'overwrite');
  };

  const proceed = (plan: TokenPlanPreset, key: string | undefined, mode: PlanApplyMode) =>
    key ? connect(plan, key, mode) : signIn.start(plan.id, mode);

  const choose = (mode: PlanApplyMode) => {
    const chosen = pending;
    setPending(null);
    if (chosen) void proceed(chosen.plan, chosen.key, mode);
  };

  /** How a slot's assignment reads in the confirmation: its model (and provider), or off. */
  const assignmentLabel = (
    conflict: PlanConflict,
    ref: string | null,
    preset: PresetView | undefined,
  ): string => {
    if (ref === null) return t(`${MS}.card.off`);
    const capability = conflict.slot.capability;
    const { providerId, modelId } = splitRef(ref);
    const known = view.providers.some((provider) => provider.id === providerId);
    const provider = known ? providerLabel(view, providerId, t) : (preset?.name ?? providerId);
    if (!modelId) return provider;
    const model = known
      ? modelName(view, capability, providerId, modelId)
      : (preset?.capabilities[capability]?.models.find((entry) => entry.id === modelId)?.name ??
        modelId);
    return `${model} · ${provider}`;
  };

  const planRow = (preset: ListedPlan, index: number) => {
    const provider = hasKeyPreset(preset) ? providerOf(preset) : undefined;
    const isConnected = hasKeyPreset(preset) ? !!provider : accountConnected;
    const active = selected?.id === preset.id;
    const missing = missingCards(provider);
    const expired = accountExpired(preset);
    const join = (labels: string[]) => labels.join(t(`${tp}.listSeparator`));
    return (
      <button
        type="button"
        role="tab"
        key={preset.id}
        aria-selected={active}
        tabIndex={active ? 0 : -1}
        ref={(node) => {
          if (node) tabRefs.current.set(preset.id, node);
          else tabRefs.current.delete(preset.id);
        }}
        onClick={() => selectPreset(preset)}
        onKeyDown={(event) => {
          const delta =
            event.key === 'ArrowRight' || event.key === 'ArrowDown'
              ? 1
              : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                ? -1
                : 0;
          if (!delta && event.key !== 'Home' && event.key !== 'End') return;
          event.preventDefault();
          const next =
            plans[
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? plans.length - 1
                  : (index + delta + plans.length) % plans.length
            ];
          selectPreset(next);
          tabRefs.current.get(next.id)?.focus();
        }}
        className={cn(
          'flex w-full min-w-0 items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring',
          active ? 'border-border bg-background shadow-sm' : 'border-transparent hover:bg-muted/60',
        )}
      >
        <PresetLogo preset={preset} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium leading-5">
            {presetDisplayName(preset)}
          </span>
          {/* The tier lacking a capability is said in the status line, by its short name. */}
          {isConnected !== undefined && (
            <span
              className="flex min-w-0 items-center gap-1.5 text-[11px] leading-5 text-muted-foreground"
              title={
                missing.length > 0
                  ? t(`${tp}.missingCapability`, {
                      name: join(missing.map(({ label }) => t(label))),
                    })
                  : undefined
              }
            >
              <span
                className={cn(
                  'size-1.5 shrink-0 rounded-full',
                  !isConnected
                    ? 'bg-muted-foreground/40'
                    : missing.length > 0 || expired
                      ? 'bg-amber-600'
                      : 'bg-green-600',
                )}
                aria-hidden="true"
              />
              <span className="truncate">
                {t(statusKey(isConnected, expired))}
                {missing.length > 0 &&
                  ` · ${t(`${tp}.missingCapabilityShort`, { name: join(missing.map(({ short }) => t(short))) })}`}
              </span>
            </span>
          )}
        </span>
        <span className="flex shrink-0 flex-col items-end text-xs leading-5">
          {provider ? (
            <>
              <span className="rounded bg-muted px-1.5 text-[11px] leading-4 text-muted-foreground">
                #{index + 1}
              </span>
              <span className="font-medium">
                {provider.source === 'workspace' && provider.key?.set ? (
                  <QuotaSummary entry={quotas.entries[provider.id]} />
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </span>
            </>
          ) : (
            isConnected === false && (
              <span className="text-muted-foreground">{t(`${tp}.setUp`)}</span>
            )
          )}
        </span>
      </button>
    );
  };

  const keyForm = (plan: TokenPlanPreset, updating: boolean) => (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        void handleApply(plan, apiKey);
      }}
    >
      {/* Field and its commit share one row; the button never owns a line. */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 basis-40">
          <Input
            type={showKey ? 'text' : 'password'}
            autoComplete="new-password"
            spellCheck={false}
            aria-label={t(`${tp}.apiKey`)}
            placeholder={plan.apiKeyPlaceholder ?? 'sk-...'}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            className="h-9 bg-background pr-8"
          />
          <button
            type="button"
            onClick={() => setShowKey(!showKey)}
            aria-label={t(`${tp}.apiKey`)}
            className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
          >
            {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        </div>
        <Button type="submit" size="sm" className="shrink-0" disabled={!apiKey.trim() || saving}>
          {t(updating ? `${tp}.updateKey` : `${tp}.saveKey`)}
        </Button>
      </div>
      <p className="text-xs leading-5 text-muted-foreground">{t(`${tp}.applyModelsNote`)}</p>
    </form>
  );

  /** Sign in to a plan's account; `reconnect` says why it has to be done again. */
  const accountForm = (plan: TokenPlanPreset, reconnect?: string) => {
    const name = presetDisplayName(plan);
    if (signIn.pending?.plan === plan.id) {
      return (
        <PlanAccountSignIn
          name={name}
          pending={signIn.pending}
          busy={signIn.busy}
          onCancel={() => void signIn.cancel()}
        />
      );
    }
    return (
      <div className="space-y-3">
        {reconnect && <p className="text-sm">{reconnect}</p>}
        <Button
          type="button"
          size="sm"
          disabled={signIn.busy || !!signIn.pending}
          // Signing in again changes the credential, not the models in use.
          onClick={() => void (reconnect ? signIn.start(plan.id, 'keep') : handleApply(plan))}
        >
          {signIn.busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
          {reconnect ? t(`${PA}.reconnect`) : t(`${tp}.connectTitle`, { name })}
        </Button>
        {!reconnect && (
          <p className="text-xs leading-5 text-muted-foreground">{t(`${tp}.applyModelsNote`)}</p>
        )}
      </div>
    );
  };

  const linkButton =
    'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border bg-background px-3 text-xs font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring';

  const detail = (plan: TokenPlanPreset) => {
    const provider = providerOf(plan);
    // Only the workspace's own plan can have its key updated or be disconnected.
    const own = provider?.source === 'workspace';
    const canConnect = !provider && !!presetOf(plan);
    const name = presetDisplayName(plan);
    const expired = accountExpired(plan);
    const showMask = own && !plan.account && !!provider?.key?.mask;
    const offered = (m: TokenPlanModality) =>
      !provider || !!provider.capabilities[MODALITY_CAPABILITY[m]];
    const modalities = MODALITY_ORDER.filter((m) => plan.modalities[m] && offered(m));
    const modelCount = modalities.reduce((sum, m) => sum + planModels(plan, m).length, 0);
    const quota = provider ? quotas.entries[provider.id]?.quota : undefined;
    const regionLabel = [
      plan.region ? t(`settings.providerLinks.${plan.region}`) : t(`${tp}.regionGlobal`),
      // The vendor reports a balance and no quota windows: billed as used.
      ...(isBalanceOnly(quota) ? [t(`${tp}.payAsYouGo`)] : []),
    ].join(' · ');
    const accountUrl =
      plan.id === 'tokendance' && plan.websiteUrl
        ? portalCreditsUrl(plan.websiteUrl)
        : plan.websiteUrl;
    const hasMenu = own || !!plan.subscribeUrls;
    return (
      <>
        {/* Account: identity, status and region; key, priority; vendor console and actions. */}
        <PlanHeader
          plan={plan}
          connected={!!provider}
          expired={expired}
          region={regionLabel}
          description={
            <>
              {provider?.source === 'deployment' && (
                <span>{t('settings.serverConfig.planServer')}</span>
              )}
              {showMask && (
                <span>
                  {t(`${tp}.keyLabel`)}{' '}
                  <span className="rounded bg-muted px-1 font-mono">{provider?.key?.mask}</span>
                </span>
              )}
              {showMask && <span aria-hidden="true">·</span>}
              {provider && <span>{t(`${tp}.priority`, { n: rankOf(plan) })}</span>}
              {!provider && (
                <span>{t(plan.account ? `${PA}.hint` : `${tp}.connectHint`, { name })}</span>
              )}
            </>
          }
        >
          <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
            {own && !plan.account && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={() => {
                  setEditingKey(!editingKey);
                  setApiKey('');
                }}
              >
                <KeyRound className="size-3.5" />
                {t(editingKey ? `${tp}.cancelKeyUpdate` : `${tp}.updateKey`)}
              </Button>
            )}
            {plan.websiteUrl && (
              <a
                href={plan.websiteUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={linkButton}
              >
                {t(
                  plan.consoleKind === 'portal'
                    ? `${tp}.portalLink`
                    : plan.consoleKind === 'platform'
                      ? `${tp}.platformLink`
                      : plan.consoleKind === 'subscription'
                        ? `${tp}.subscriptionLink`
                        : `${tp}.consoleLink`,
                  { name },
                )}
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            )}
            {hasMenu && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    aria-label={t(`${tp}.more`)}
                  >
                    <MoreHorizontal className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {/* A plan with subscription pages per site (Kimi): both stay reachable. */}
                  {plan.subscribeUrls &&
                    (
                      [
                        ['domestic', plan.subscribeUrls.domestic],
                        ['international', plan.subscribeUrls.international],
                      ] as const
                    ).map(([side, url]) => (
                      <DropdownMenuItem key={side} asChild>
                        <a href={url} target="_blank" rel="noopener noreferrer">
                          <ExternalLink className="size-4" />
                          {t(`${tp}.subscribeOn`, { site: t(`settings.providerLinks.${side}`) })}
                        </a>
                      </DropdownMenuItem>
                    ))}
                  {own && (
                    <DropdownMenuItem onSelect={() => setDisconnectOpen(true)}>
                      <Unlink className="size-4" />
                      {t(`${tp}.disconnect`)}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </PlanHeader>

        {own && editingKey && <PlanConnectionCard>{keyForm(plan, true)}</PlanConnectionCard>}

        {!provider && !canConnect && <ServerOnlyNotice noUserKeys={!view.allowUserKeys} />}
        {canConnect && (
          <PlanConnectionCard name={name} credentialHint>
            {plan.account ? accountForm(plan) : keyForm(plan, false)}
          </PlanConnectionCard>
        )}
        {expired && (
          <PlanConnectionCard>
            {accountForm(plan, t(`${PA}.expiredHint`, { name }))}
          </PlanConnectionCard>
        )}

        {provider &&
          own &&
          provider.key?.set &&
          !expired &&
          (plan.account ? (
            <AccountPlanQuota
              key={provider.id}
              provider={provider.id}
              name={name}
              entry={quotas.entries[provider.id]}
              onRefresh={() => void quotas.refresh(provider.id)}
              accountUrl={accountUrl}
              reconnect={accountForm(plan, t('settings.planPurchase.reconnect'))}
            />
          ) : (
            <PlanQuotaCard
              name={name}
              entry={quotas.entries[provider.id]}
              onRefresh={() => void quotas.refresh(provider.id)}
              accountUrl={accountUrl}
            />
          ))}

        {/* Without a subscription none of it works yet. */}
        {quota?.status !== 'no-subscription' && (
          <PlanCapabilities
            view={view}
            plan={plan}
            provider={provider}
            name={name}
            serviceName={serviceName}
          />
        )}

        {/* Models & default routing: the plan's default per capability and
            stage, and the models it offers; changed on the generation bar and
            in Course Model Config. */}
        <PlanModels title={t(`${tp}.modelsRouting`)} count={modelCount}>
          <div className="space-y-4 border-t px-4 py-3">
            <dl className="space-y-1.5 text-xs leading-5">
              {modelPlanItems(plan, offered).map((item) => (
                <div
                  key={`${item.capability}:${item.stageId ?? ''}`}
                  className="flex justify-between gap-4"
                >
                  <dt className="text-muted-foreground">
                    {t(MODEL_PLAN_CAPABILITY_LABEL_KEYS[item.capability])}
                    {item.stageId
                      ? ` · ${
                          MODEL_PLAN_STAGE_LABEL_KEYS[item.stageId]
                            ? t(MODEL_PLAN_STAGE_LABEL_KEYS[item.stageId])
                            : item.stageId
                        }`
                      : ''}
                  </dt>
                  <dd className="break-all text-right font-mono">
                    {item.model ?? t(`${tp}.planUnavailable`)}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="grid gap-3 sm:grid-cols-2">
              {modalities
                .filter((m) => planModels(plan, m).length > 0)
                .map((m) => (
                  <div key={m} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium">{t(MODEL_PLAN_CAPABILITY_LABEL_KEYS[m])}</span>
                      <span className="text-muted-foreground">
                        {t(`${tp}.modelsCount`, { n: planModels(plan, m).length })}
                      </span>
                    </div>
                    <ul className="space-y-0.5">
                      {planModels(plan, m).map((id) => (
                        <li key={id} className="truncate font-mono text-xs text-muted-foreground">
                          {id}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
            </div>
            <div className="space-y-1 text-[11px] leading-relaxed text-muted-foreground">
              <p>{t(`${tp}.offeredNote`)}</p>
              <p>{t(`${tp}.planNoteEntitlement`)}</p>
              <p>{t(`${tp}.planNoteEditable`)}</p>
            </div>
          </div>
        </PlanModels>
      </>
    );
  };

  // Each side lists the plans its accounts can use.
  const regionSwitch = (
    <div className="flex items-center justify-end gap-2">
      <span
        id="token-plan-region-label"
        className="flex items-center gap-1 text-xs text-muted-foreground max-sm:sr-only"
      >
        <Globe className="size-3.5" aria-hidden="true" />
        <span className="max-lg:sr-only">{t(`${tp}.region`)}</span>
      </span>
      <div
        className="flex gap-0.5 rounded-lg bg-muted/60 p-0.5"
        role="group"
        aria-labelledby="token-plan-region-label"
      >
        {REGIONS.map((side) => (
          <button
            key={side}
            type="button"
            aria-pressed={region === side}
            onClick={() => selectRegion(side)}
            className={cn(
              'rounded-md px-3 py-1 text-xs font-medium outline-none transition-all focus-visible:ring-2 focus-visible:ring-ring',
              region === side
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground/80',
            )}
          >
            {t(`settings.providerLinks.${side}`)}
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <div className="flex flex-col gap-4">
      {/* The region switch sits in the dialog's header when it hosts one. */}
      {regionSlot ? createPortal(regionSwitch, regionSlot) : regionSwitch}

      <div className="grid gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
        {/* Plans: connected in priority order, then the ones to set up. */}
        <div
          className="flex min-w-0 flex-col gap-4 rounded-xl bg-muted/30 p-1"
          role="tablist"
          aria-label={t(`${tp}.selectPlan`)}
          aria-orientation="vertical"
        >
          {connected.length > 0 && (
            <div className="space-y-1">
              <div className="flex items-center justify-between px-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                <span>{t(`${tp}.connectedCount`, { n: connected.length })}</span>
                {showPriorityOrder && (
                  <span className="normal-case tracking-normal">{t(`${tp}.priorityOrder`)}</span>
                )}
              </div>
              {connected.map((plan) => planRow(plan, plans.indexOf(plan)))}
            </div>
          )}
          {available.length > 0 && (
            <div className="space-y-1">
              <div className="px-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(`${tp}.availableCount`, { n: available.length })}
              </div>
              {available.map((plan) => planRow(plan, plans.indexOf(plan)))}
            </div>
          )}
          <div className="mt-auto border-t px-2 pt-3 text-xs leading-snug text-muted-foreground">
            <p>
              {t(
                region === 'domestic'
                  ? `${tp}.regionHintDomestic`
                  : `${tp}.regionHintInternational`,
              )}
              {showPriorityOrder && ` ${t(`${tp}.priorityNote`)}`}
            </p>
          </div>
        </div>

        {selected && (
          <div className="@container min-w-0 space-y-4" role="tabpanel">
            {hasKeyPreset(selected)
              ? detail(selected)
              : accountEntry && (
                  <ChatGPTPlanDetail
                    view={view}
                    apply={apply}
                    entry={accountEntry}
                    plan={selected}
                    connected={accountConnected}
                    serviceName={serviceName}
                  />
                )}
          </div>
        )}
      </div>

      {/* Connecting would replace models the workspace picked: ask first. */}
      {pending && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) setPending(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t(`${tp}.applyTitle`)}</AlertDialogTitle>
              <AlertDialogDescription>
                {t(`${tp}.applyBody`, { name: presetDisplayName(pending.plan) })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <ul className="max-h-60 space-y-1.5 overflow-y-auto text-xs leading-5">
              {pending.conflicts.map((conflict) => {
                const preset = presetOf(pending.plan);
                const current =
                  conflict.current === null
                    ? null
                    : typeof conflict.current === 'string'
                      ? conflict.current
                      : conflict.current.model;
                return (
                  <li key={conflict.slot.slot} className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium">{slotName(t, conflict.slot.slot)}</span>
                    <span className="min-w-0 break-all text-muted-foreground">
                      {assignmentLabel(conflict, current, preset)}
                      {conflict.from === 'default' && ` (${t(`${MS}.source.default`)})`}
                      {' → '}
                      <span className="text-foreground">
                        {assignmentLabel(conflict, conflict.recommended, preset)}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>
            <AlertDialogFooter>
              <AlertDialogAction variant="outline" onClick={() => choose('keep')}>
                {t(`${tp}.applyKeep`)}
              </AlertDialogAction>
              <AlertDialogAction onClick={() => choose('overwrite')}>
                {t(`${tp}.applyRecommended`)}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}

      {/* 解除连接确认 */}
      {selected && hasKeyPreset(selected) && (
        <AlertDialog open={disconnectOpen} onOpenChange={setDisconnectOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t(`${tp}.disconnectTitle`)}</AlertDialogTitle>
              <AlertDialogDescription>{t(`${tp}.disconnectBody`)}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
              <AlertDialogAction onClick={() => void disconnect(selected)}>
                {t(`${tp}.disconnect`)}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
