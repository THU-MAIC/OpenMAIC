'use client';

/**
 * The phone's My tab: who is signed in (or the local learner profile), my
 * courses, the preferences, and the host's account entries. The same sources
 * as the account menu (`WorkspaceAccount`), laid out as a page.
 */

import { BookOpen, ChevronRight, Languages, LogIn, LogOut, Palette, Settings } from 'lucide-react';
import { UserProfileCard } from '@/components/user-profile';
import {
  MobileCard,
  MobileSettingsAction,
  MobileSettingsGroup,
  MobileSettingsLabel,
  MobileSettingsRow,
} from '@/components/ui/mobile/card';
import { MobileSelect } from '@/components/ui/mobile/select';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useTheme } from '@/lib/hooks/use-theme';
import { supportedLocales } from '@/lib/i18n';
import {
  useIsHidden,
  useWorkbenchShellExtensions,
  type WorkbenchShellMenuItem,
} from '@/lib/workbench/shell-extensions';
import { AccountAvatar, useAccountIdentity } from './WorkspaceAccount';

export function WorkspaceMobileMy({
  onOpenCourses,
  onOpenSettings,
}: {
  readonly onOpenCourses: () => void;
  readonly onOpenSettings: () => void;
}) {
  const { t, locale, setLocale } = useI18n();
  const { theme, setTheme } = useTheme();
  const { identity, accountSummary, accountMenuItems } = useWorkbenchShellExtensions();
  const settingsHidden = useIsHidden('settings');
  const account = useAccountIdentity();
  const signIn = account.signedIn ? undefined : identity?.signIn;
  const onSignOut = account.signedIn ? identity?.onSignOut : undefined;

  return (
    <main
      data-testid="workspace-mobile-my"
      aria-label={t('workspace.mobile.myTab')}
      className="ws-canvas ws-mobile-my relative min-w-0 flex-1 overflow-y-auto"
    >
      {signIn ? (
        <div className="mb-5 flex flex-col items-end gap-2">
          <button
            type="button"
            data-testid="workspace-mobile-my-sign-in"
            onClick={signIn.onSelect}
            className="inline-flex min-h-11 items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm text-primary-foreground"
          >
            <LogIn className="size-4" aria-hidden="true" />
            {signIn.label ?? t('workspace.account.signIn')}
          </button>
          {signIn.hint ? <div className="ws-account-hint">{signIn.hint}</div> : null}
        </div>
      ) : null}

      {account.editable ? (
        <>
          <UserProfileCard className="mb-4 rounded-[20px] border-border bg-background/85 shadow-none dark:bg-background/85" />
          {account.signedIn && account.detail ? (
            <MobileCard
              data-testid="workspace-mobile-my-detail"
              className="truncate text-sm text-muted-foreground"
            >
              {account.detail}
            </MobileCard>
          ) : null}
        </>
      ) : account.signedIn ? (
        <MobileCard className="flex items-center gap-3">
          <AccountAvatar src={account.avatar} name={account.name} size={44} />
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium">{account.name}</div>
            {account.detail ? (
              <div className="truncate text-sm text-muted-foreground">{account.detail}</div>
            ) : null}
          </div>
        </MobileCard>
      ) : null}
      {accountSummary ? (
        <MobileCard data-testid="workspace-mobile-my-summary">{accountSummary}</MobileCard>
      ) : null}

      <MobileCard asChild>
        <button
          type="button"
          data-testid="workspace-mobile-my-courses"
          onClick={onOpenCourses}
          className="ws-mobile-my-entry"
        >
          <BookOpen className="size-5 text-primary" aria-hidden="true" />
          <span>{t('workspace.nav.myCourses')}</span>
          <RowChevron />
        </button>
      </MobileCard>

      <MobileSettingsGroup aria-label={t('settings.title')}>
        <MobileSettingsRow>
          <MobileSettingsLabel>
            <Languages className="size-4" aria-hidden="true" />
            {t('workspace.account.language')}
          </MobileSettingsLabel>
          <MobileSelect
            testId="workspace-mobile-my-language"
            label={t('workspace.account.language')}
            value={locale}
            onValueChange={(value) => setLocale(value as typeof locale)}
            options={supportedLocales.map((item) => ({ value: item.code, label: item.label }))}
          />
        </MobileSettingsRow>
        <MobileSettingsRow>
          <MobileSettingsLabel>
            <Palette className="size-4" aria-hidden="true" />
            {t('settings.theme')}
          </MobileSettingsLabel>
          <MobileSelect
            testId="workspace-mobile-my-theme"
            label={t('settings.theme')}
            value={theme}
            onValueChange={(value) => setTheme(value as typeof theme)}
            options={(['light', 'dark', 'system'] as const).map((value) => ({
              value,
              label: t(`settings.themeOptions.${value}`),
            }))}
          />
        </MobileSettingsRow>
        {settingsHidden ? null : (
          <MobileSettingsAction data-testid="workspace-mobile-my-settings" onClick={onOpenSettings}>
            <Settings className="size-4" aria-hidden="true" />
            {t('settings.title')}
            <RowChevron />
          </MobileSettingsAction>
        )}
      </MobileSettingsGroup>

      {accountMenuItems?.length ? (
        <MobileSettingsGroup aria-label={t('workspace.account.menu')}>
          {accountMenuItems.map((item) => (
            <HostRow key={item.id} item={item} />
          ))}
        </MobileSettingsGroup>
      ) : null}

      {onSignOut ? (
        <button
          type="button"
          data-testid="workspace-mobile-my-sign-out"
          onClick={onSignOut}
          className="ws-mobile-my-sign-out"
        >
          <LogOut className="size-4" aria-hidden="true" />
          {t('workspace.account.signOut')}
        </button>
      ) : null}
    </main>
  );
}

function HostRow({ item }: { readonly item: WorkbenchShellMenuItem }) {
  const Icon = item.icon;
  const body = (
    <>
      {Icon ? <Icon className="size-4" aria-hidden /> : null}
      {item.label}
      {item.trailing ? (
        <span className="ms-auto text-xs text-muted-foreground">{item.trailing}</span>
      ) : (
        <RowChevron />
      )}
    </>
  );
  const testId = `workspace-mobile-my-item-${item.id}`;
  if (!item.href) {
    return (
      <MobileSettingsAction data-testid={testId} onClick={() => item.onSelect?.()}>
        {body}
      </MobileSettingsAction>
    );
  }
  return (
    <MobileSettingsAction asChild>
      <a
        href={item.href}
        data-testid={testId}
        {...(item.external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      >
        {body}
      </a>
    </MobileSettingsAction>
  );
}

function RowChevron() {
  return (
    <ChevronRight
      className="ms-auto size-4 text-muted-foreground rtl:rotate-180"
      aria-hidden="true"
    />
  );
}
