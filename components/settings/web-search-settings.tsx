'use client';

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useI18n } from '@/lib/hooks/use-i18n';
import {
  CLAUDE_WEB_SEARCH_DEFAULT_MODEL,
  CLAUDE_WEB_SEARCH_MODELS,
} from '@/lib/web-search/constants';
import { modelChange, modelRef } from '@/lib/model-settings/edit';
import { reportApply, rootUse, type ServicePanelProps } from './server-settings';
import { SettingsGroup, SettingsRow } from './settings-layout';

/** Which Claude model searches, while Claude is the workspace's web search. */
export function WebSearchSettings({ view, apply, entry }: ServicePanelProps) {
  const { t } = useI18n();
  const use = rootUse(view, 'webSearch', entry.id);
  if (!use.inUse) return null;
  return (
    <SettingsGroup>
      <SettingsRow label={t('settings.claudeSearchModel')} field>
        <Select
          value={use.modelId || CLAUDE_WEB_SEARCH_DEFAULT_MODEL}
          disabled={!use.slot || use.slot.locked}
          onValueChange={async (value) => {
            if (!use.slot) return;
            reportApply(await apply(modelChange(use.slot, modelRef(entry.id, value)), view), t);
          }}
        >
          <SelectTrigger className="w-full" aria-label={t('settings.claudeSearchModel')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="settings-skin">
            {CLAUDE_WEB_SEARCH_MODELS.map((model) => (
              <SelectItem key={model.id} value={model.id}>
                {model.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
    </SettingsGroup>
  );
}
