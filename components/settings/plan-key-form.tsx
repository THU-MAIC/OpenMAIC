'use client';

// Connects a plan with its key, for the capabilities switched on; and for a
// connected one, replaces the key or changes what it is used for. Shown under the
// quick access cards, and in a capability's view for the plans without a card.

import { useId, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { SlotCapability } from '@/lib/config/model-slots';
import { useI18n } from '@/lib/hooks/use-i18n';
import {
  findSlot,
  type ApplyChange,
  type ModelSettingsView,
  type PresetView,
  type ProviderView,
} from '@/lib/model-settings/client';
import { slotEditable } from '@/lib/model-settings/shape';
import { connectTokenPlan, updateTokenPlan } from '@/lib/model-settings/token-plan';

import {
  CAPABILITY_GROUPS,
  type CapabilityGroup,
  type CapabilityGroupId,
} from './capability-groups';
import { applyErrorText } from './models/slot-meta';
import { CredentialStorageHint, RevealKeyButton } from './server-settings';
import { groupTarget } from './service-summary';

const QA = 'settings.quickAccess';

/** The capabilities of a plan that can be set here. */
function groupsOf(view: ModelSettingsView, preset: PresetView): CapabilityGroup[] {
  return CAPABILITY_GROUPS.filter((group) =>
    group.parts.some(
      (part) => preset.capabilities[part.capability] && slotEditable(findSlot(view, part.slot)),
    ),
  );
}

const capabilitiesOf = (groups: readonly CapabilityGroup[], ids: ReadonlySet<CapabilityGroupId>) =>
  new Set<SlotCapability>(
    groups
      .filter((group) => ids.has(group.id))
      .flatMap((group) => group.parts.map((part) => part.capability)),
  );

export function PlanKeyForm({
  view,
  apply,
  preset,
  provider,
  name,
  onDone,
  onCancel,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  preset: PresetView;
  /** The workspace's connection of the plan, once it has one. */
  provider?: ProviderView;
  name: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const errorId = useId();
  const groups = groupsOf(view, preset);
  const servedNow = new Set(
    groups
      .filter((group) =>
        group.parts.some((part) => {
          const effective = findSlot(view, part.slot)?.effective;
          return effective?.status === 'assigned' && effective.providerId === provider?.id;
        }),
      )
      .map((group) => group.id),
  );
  // A new plan is on for what has nothing chosen yet, so that connecting it
  // changes no model in use unless the user turns that capability on here.
  const [selected, setSelected] = useState<ReadonlySet<CapabilityGroupId>>(() => {
    if (provider) return servedNow;
    const open = groups.filter((group) => !groupTarget(view, group, t));
    return new Set((open.length ? open : groups).map((group) => group.id));
  });
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [missing, setMissing] = useState(false);

  const stored = !!provider?.key?.set && !provider.key.unreadable;

  const submit = async () => {
    const key = apiKey.trim();
    if (!key && !stored) return setMissing(true);
    setSaving(true);
    try {
      if (provider) {
        const added = new Set([...selected].filter((id) => !servedNow.has(id)));
        const removed = new Set([...servedNow].filter((id) => !selected.has(id)));
        const result = await updateTokenPlan(apply, view, preset, provider, {
          ...(key ? { apiKey: key } : {}),
          added: capabilitiesOf(groups, added),
          removed: capabilitiesOf(groups, removed),
        });
        if (!result.ok) return void toast.error(applyErrorText(result, t));
      } else {
        const result = await connectTokenPlan(
          apply,
          view,
          preset,
          key,
          'overwrite',
          capabilitiesOf(groups, selected),
        );
        if (result.status === 'failed') return void toast.error(applyErrorText(result, t));
        if (result.status === 'partial' && result.message) {
          toast.warning(applyErrorText({ reason: result.reason ?? '', code: result.code }, t));
        }
      }
      toast.success(t(`${QA}.saved`, { name }));
      onDone();
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="space-y-3"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div
        role="group"
        aria-labelledby={`${errorId}-use`}
        className="flex flex-wrap items-center gap-x-3 gap-y-2"
      >
        <p id={`${errorId}-use`} className="text-[13px] font-medium text-(--settings-soft)">
          {t(`${QA}.enable`)}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {groups.map((group) => {
            const on = selected.has(group.id);
            const Icon = group.icon;
            return (
              <button
                key={group.id}
                type="button"
                aria-pressed={on}
                data-testid={`plan-capability-${group.id}`}
                onClick={() => {
                  const next = new Set(selected);
                  if (on) next.delete(group.id);
                  else next.add(group.id);
                  setSelected(next);
                }}
                className="settings-focus settings-toggle"
              >
                <Icon className="size-3.5" strokeWidth={1.9} aria-hidden="true" />
                {t(group.nameKey)}
              </button>
            );
          })}
        </div>
      </div>
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1 basis-56">
            <Input
              id={`${errorId}-key`}
              name={`plan-api-key-${preset.id}`}
              type={showKey ? 'text' : 'password'}
              autoComplete="new-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              aria-label="API Key"
              aria-invalid={missing || undefined}
              aria-describedby={missing ? errorId : undefined}
              placeholder={
                stored
                  ? t(`${QA}.keySaved`, { mask: provider?.key?.mask ?? '' })
                  : t(`${QA}.keyPlaceholder`, { name })
              }
              value={apiKey}
              onChange={(event) => {
                setApiKey(event.target.value);
                setMissing(false);
              }}
              data-reveal=""
              data-secured=""
            />
            <CredentialStorageHint />
            <RevealKeyButton shown={showKey} onToggle={() => setShowKey(!showKey)} />
          </div>
          <Button type="submit" size="sm" disabled={saving || (!provider && selected.size === 0)}>
            {saving && <Loader2 className="animate-spin motion-reduce:animate-none" />}
            {t(provider ? 'settings.serviceForm.save' : `${QA}.connect`)}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        </div>
        {missing && (
          <p id={errorId} role="alert" className="mt-1.5 text-xs text-(--settings-danger)">
            {t(`${QA}.keyRequired`)}
          </p>
        )}
      </div>
    </form>
  );
}
