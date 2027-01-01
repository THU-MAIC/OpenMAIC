'use client';

// Connecting a plan that has no card under quick access, from a capability's view.

import { ExternalLink } from 'lucide-react';

import type { ApplyChange, ModelSettingsView } from '@/lib/model-settings/client';
import { tokenPlanPresetId } from '@/lib/config/preset-ids';
import { TOKEN_PLAN_PRESETS } from '@/lib/config/token-plan-presets';
import { useI18n } from '@/lib/hooks/use-i18n';

import type { CapabilityGroup } from './capability-groups';
import { PlanKeyForm } from './plan-key-form';
import { ServiceLogo } from './service-logo';
import { SubView, SubViewTitle } from './sub-view';

export function PlanView({
  view,
  apply,
  group,
  presetId,
  onBack,
}: {
  view: ModelSettingsView;
  apply: ApplyChange;
  group: CapabilityGroup;
  presetId: string;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const preset = view.presets.find((entry) => entry.id === presetId);
  const plan = TOKEN_PLAN_PRESETS.find((entry) => tokenPlanPresetId(entry.id) === presetId);
  if (!preset) return null;
  const name = plan?.name ?? preset.name;
  return (
    <SubView
      back={{
        label: t('settings.serviceView.back', {
          name: t('settings.serviceView.heading', { name: t(group.nameKey) }),
        }),
        onBack,
        showLabel: true,
      }}
      crumbs={[]}
    >
      <SubViewTitle
        icon={<ServiceLogo src={plan?.icon} size={40} className="rounded-[10px]" />}
        aside={
          plan?.websiteUrl && (
            <a
              href={plan.websiteUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="settings-focus inline-flex items-center gap-1 rounded-md text-[13px] font-medium text-(--settings-accent-ink) outline-none hover:underline"
            >
              {t('settings.providerLinks.getApiKey')}
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          )
        }
      >
        {name}
      </SubViewTitle>
      <div className="settings-panel">
        <PlanKeyForm
          view={view}
          apply={apply}
          preset={preset}
          name={name}
          onDone={onBack}
          onCancel={onBack}
        />
      </div>
    </SubView>
  );
}
