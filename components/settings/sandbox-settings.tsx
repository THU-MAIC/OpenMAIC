'use client';
import { useEffect, useState, type ComponentProps } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { useI18n } from '@/lib/hooks/use-i18n';
import { readSandboxSettings, saveSandboxSettings } from '@/components/sandbox/client';
import type { SandboxSettingsFields, SandboxSettingsView } from '@/lib/sandbox/settings';
import { CredentialStorageHint } from './server-settings';
import { sandboxServiceName } from './model-services';
import { ServiceLogo } from './service-logo';
import { SettingsNote, SettingsOutcome, SettingsPage, SettingsRow } from './settings-layout';

const limits = ['lifetimeMs', 'maxActivePerOwner', 'maxActive'] as const;

/**
 * Where course code runs: one service for everyone on this server. A view of
 * models and services, which shows its state (`onChange`) in a row.
 */
export function SandboxSettings({
  back,
  onChange,
}: {
  back?: ComponentProps<typeof SettingsPage>['back'];
  onChange?: (view: SandboxSettingsView) => void;
}) {
  const { t } = useI18n();
  const tr = (key: string) => t(`sandbox.settings.${key}`);
  const [view, setView] = useState<SandboxSettingsView | null>(null);
  const [fields, setFields] = useState<SandboxSettingsFields | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(false);
  const accept = (next: SandboxSettingsView) => {
    setView(next);
    setFields(next.fields);
    setApiKey('');
    onChange?.(next);
  };
  useEffect(() => {
    let active = true;
    readSandboxSettings().then(
      (next) => {
        if (!active) return;
        setView(next);
        setFields(next.fields);
      },
      (e) => {
        if (active) setError(e instanceof Error ? e.message : t('sandbox.requestFailed'));
      },
    );
    return () => {
      active = false;
    };
  }, [t]);
  const refresh = async () => {
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      accept(await readSandboxSettings());
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('failed'));
    } finally {
      setBusy(false);
    }
  };
  const save = async (reset = false) => {
    if (!view || !fields) return;
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      accept(
        await saveSandboxSettings({
          revision: view.revision,
          ...(reset
            ? { reset: true }
            : { fields, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }),
        }),
      );
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('failed'));
    } finally {
      setBusy(false);
    }
  };
  const changed = !!view && (JSON.stringify(fields) !== JSON.stringify(view.fields) || !!apiKey);
  // The saved key belongs to the service it was entered for.
  const rekey =
    !!view?.keySet &&
    !!fields &&
    !apiKey &&
    (['apiUrl', 'domain', 'connectionId'] as const).some((key) => fields[key] !== view.fields[key]);
  const locked = busy || !!view?.locked || !!view?.activeEnvironments;
  const edit = (change: Partial<SandboxSettingsFields>) => {
    if (fields) setFields({ ...fields, ...change });
    setSaved(false);
  };
  const textRow = (
    key: 'apiUrl' | 'domain' | 'template' | 'connectionId' | 'desktopTemplate',
    values: SandboxSettingsFields,
  ) => (
    <SettingsRow key={key} label={tr(key)} htmlFor={`sandbox-${key}`} field>
      <Input
        id={`sandbox-${key}`}
        value={values[key]}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => edit({ [key]: e.target.value })}
      />
    </SettingsRow>
  );

  const service = sandboxServiceName(view?.fields ?? { apiUrl: '', domain: '' });

  return (
    <SettingsPage
      title={tr('title')}
      back={back}
      icon={<ServiceLogo text={service === 'E2B' ? service : undefined} size={40} />}
    >
      <div className="space-y-5" data-testid="sandbox-settings">
        {error && <SettingsOutcome failed>{error}</SettingsOutcome>}
        {!view || !fields ? (
          error ? (
            <Button variant="outline" onClick={() => void refresh()} disabled={busy}>
              {tr('retry')}
            </Button>
          ) : (
            <p className="flex items-center gap-2 text-base font-medium" role="status">
              <Loader2 className="size-5 animate-spin motion-reduce:animate-none" />
              {tr('loading')}
            </p>
          )
        ) : (
          <>
            {view.locked && (
              <SettingsNote warn>
                <span role="status">{tr('locked')}</span>
              </SettingsNote>
            )}
            {view.activeEnvironments > 0 && (
              <SettingsNote warn>
                <span role="alert">
                  {t('sandbox.settings.activeWarning', { count: view.activeEnvironments })}
                </span>
              </SettingsNote>
            )}
            {view.fields.enabled && !view.configured && (
              <SettingsNote warn>{tr('incomplete')}</SettingsNote>
            )}
            <div className="settings-panel pt-1!">
              <fieldset disabled={locked} className="divide-y disabled:opacity-70">
                <SettingsRow
                  label={<span title={tr('description')}>{tr('enabled')}</span>}
                  htmlFor="sandbox-enabled"
                  className="min-h-[68px]"
                >
                  <Switch
                    id="sandbox-enabled"
                    checked={fields.enabled}
                    onCheckedChange={(enabled) => edit({ enabled })}
                  />
                </SettingsRow>
                {textRow('apiUrl', fields)}
                {textRow('domain', fields)}
                {textRow('template', fields)}
                <SettingsRow
                  field
                  label={tr('key')}
                  htmlFor="sandbox-key"
                  note={
                    (view.keyUnreadable || rekey) && (
                      <span className="text-(--settings-warn-ink)">
                        {tr(view.keyUnreadable ? 'keyUnreadable' : 'keyHint')}
                      </span>
                    )
                  }
                >
                  <span className="relative block w-full">
                    <Input
                      id="sandbox-key"
                      data-secured=""
                      type="password"
                      autoComplete="new-password"
                      value={apiKey}
                      placeholder={tr(view.keySet ? 'keyStored' : 'keyMissing')}
                      onChange={(e) => {
                        setApiKey(e.target.value);
                        setSaved(false);
                      }}
                    />
                    <CredentialStorageHint />
                  </span>
                </SettingsRow>
                {more && (
                  <>
                    {textRow('connectionId', fields)}
                    {textRow('desktopTemplate', fields)}
                    {limits.map((key) => (
                      <SettingsRow
                        key={key}
                        label={<span title={tr('limitsHint')}>{tr(key)}</span>}
                        htmlFor={`sandbox-${key}`}
                        field
                      >
                        <Input
                          id={`sandbox-${key}`}
                          type="number"
                          min={key === 'lifetimeMs' ? 60 : 1}
                          max={key === 'lifetimeMs' ? 3600 : key === 'maxActive' ? 100 : 20}
                          value={key === 'lifetimeMs' ? fields[key] / 1000 : fields[key]}
                          onChange={(e) =>
                            edit({
                              [key]: Number(e.target.value) * (key === 'lifetimeMs' ? 1000 : 1),
                            })
                          }
                        />
                      </SettingsRow>
                    ))}
                  </>
                )}
                {/* Set on the server only: named while something is missing there. */}
                {!view.previewConfigured && (
                  <SettingsRow label={tr('preview')}>
                    <span className="text-(--settings-warn-ink)">{tr('notConfigured')}</span>
                  </SettingsRow>
                )}
                {!view.checkpointConfigured && (
                  <SettingsRow label={tr('checkpoint')}>
                    <span className="text-(--settings-warn-ink)">{tr('notConfigured')}</span>
                  </SettingsRow>
                )}
              </fieldset>
              <div className="settings-panel-foot mt-0! flex flex-row-reverse flex-wrap items-center justify-start gap-2">
                <Button size="sm" onClick={() => void save()} disabled={locked || !changed}>
                  {tr(busy ? 'saving' : 'save')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  aria-expanded={more}
                  onClick={() => setMore(!more)}
                >
                  {tr(more ? 'less' : 'advanced')}
                </Button>
                {more && view.hasOverrides && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void save(true)}
                    disabled={locked}
                  >
                    {tr('reset')}
                  </Button>
                )}
                {more && (
                  <Button
                    size="sm"
                    variant="outline"
                    title={tr(view.source)}
                    onClick={() => void refresh()}
                    disabled={busy}
                  >
                    {tr('refresh')}
                  </Button>
                )}
                {saved && (
                  <div className="me-auto w-auto">
                    <SettingsOutcome>{tr('saved')}</SettingsOutcome>
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </SettingsPage>
  );
}
