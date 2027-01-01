'use client';

import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { UsageDashboard } from './usage-dashboard';
import { ChevronRight, Languages, ListChecks, SquareTerminal, SunMoon } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useSettingsStore } from '@/lib/store/settings';
import { useTheme } from '@/lib/hooks/use-theme';
import { supportedLocales, type Locale } from '@/lib/i18n';
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select';
import {
  SettingsGlyph,
  SettingsSegments,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
} from './settings-layout';
import { readSandboxSettings } from '@/components/sandbox/client';
import type { SandboxSettingsView } from '@/lib/sandbox/settings';
import { SandboxSettings } from './sandbox-settings';
import { sandboxServiceName } from './model-services';
import { useSettingsEscape } from './settings-dialog-context';

/** The row that opens where course code runs; focused again on return. */
const SANDBOX_ROW_ID = 'settings-runtime-sandbox';

function sandboxState(sandbox: SandboxSettingsView, t: (key: string) => string): string {
  if (!sandbox.fields.enabled) return t('settings.modelServices.off');
  return sandbox.configured
    ? sandboxServiceName(sandbox.fields)
    : t('settings.modelServices.unset');
}

export function GeneralSettings() {
  const { t, locale, setLocale } = useI18n();
  const { theme, setTheme } = useTheme();
  const autoConfirm = useSettingsStore((s) => s.autoConfirmRecommendedAnswer);
  const setAutoConfirm = useSettingsStore((s) => s.setAutoConfirmRecommendedAnswer);

  // Where course code runs: read like the page that sets it, shown as one row.
  const [sandbox, setSandbox] = useState<SandboxSettingsView | null>(null);
  const [sandboxOpen, setSandboxOpen] = useState(false);
  useEffect(() => {
    let current = true;
    readSandboxSettings().then(
      (view) => {
        if (current) setSandbox(view);
      },
      () => {
        if (current) setSandbox(null);
      },
    );
    return () => {
      current = false;
    };
  }, []);

  useSettingsEscape(sandboxOpen, () => {
    setSandboxOpen(false);
    requestAnimationFrame(() => document.getElementById(SANDBOX_ROW_ID)?.focus());
  });

  if (sandboxOpen && sandbox) {
    return (
      <SandboxSettings
        onChange={setSandbox}
        back={{
          label: t('settings.serviceView.back', { name: t('settings.general') }),
          onBack: () => setSandboxOpen(false),
          rowId: SANDBOX_ROW_ID,
        }}
      />
    );
  }

  return (
    <SettingsPage title={t('settings.general')}>
      <SettingsGroup title={t('settings.grouped.appearance')}>
        <SettingsRow
          icon={<SettingsGlyph icon={SunMoon} hue="amber" />}
          label={t('settings.theme')}
        >
          <SettingsSegments
            label={t('settings.theme')}
            value={theme}
            options={(['light', 'dark', 'system'] as const).map((value) => ({
              value,
              label: t(`settings.themeOptions.${value}`),
            }))}
            onChange={setTheme}
          />
        </SettingsRow>
        <SettingsRow
          icon={<SettingsGlyph icon={Languages} hue="blue" />}
          label={t('settings.language')}
        >
          <Select value={locale} onValueChange={(code) => setLocale(code as Locale)}>
            <SelectTrigger aria-label={t('settings.language')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="settings-skin">
              {supportedLocales.map(({ code, label }) => (
                <SelectItem key={code} value={code}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
        {/* The workbench agent's questions: auto-confirm a recommended option. */}
        <SettingsRow
          icon={<SettingsGlyph icon={ListChecks} hue="violet" />}
          label={
            <span title={t('settings.autoConfirmRecommendedDesc')}>
              {t('settings.autoConfirmRecommended')}
            </span>
          }
          htmlFor="settings-auto-confirm"
        >
          <Switch
            id="settings-auto-confirm"
            data-testid="settings-auto-confirm"
            aria-describedby="settings-auto-confirm-hint"
            checked={autoConfirm}
            onCheckedChange={setAutoConfirm}
          />
          <span id="settings-auto-confirm-hint" className="sr-only">
            {t('settings.autoConfirmRecommendedDesc')}
          </span>
        </SettingsRow>
      </SettingsGroup>
      {sandbox && (
        <SettingsGroup title={t('settings.grouped.runtime')}>
          <SettingsRow
            icon={<SettingsGlyph icon={SquareTerminal} hue="teal" />}
            label={t('sandbox.settings.title')}
          >
            <Button
              id={SANDBOX_ROW_ID}
              variant="outline"
              size="sm"
              onClick={() => setSandboxOpen(true)}
            >
              {sandboxState(sandbox, t)}
              <ChevronRight className="rtl:rotate-180" aria-hidden="true" />
            </Button>
          </SettingsRow>
        </SettingsGroup>
      )}
      <SettingsGroup title={t('settings.grouped.storage')}>
        <UsageDashboard />
      </SettingsGroup>
    </SettingsPage>
  );
}
