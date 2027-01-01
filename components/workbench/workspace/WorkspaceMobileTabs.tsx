'use client';

/**
 * The phone's bottom bar over the home pages: Home, whatever the host put
 * between them (`WorkbenchShellNavItem.phoneTab`), and My. Shown on those pages
 * only; a conversation, a course and the knowledge base keep the full height.
 */

import { House, UserRound } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import {
  useWorkbenchShellExtensions,
  type WorkbenchShellExtensions,
  type WorkbenchShellIcon,
} from '@/lib/workbench/shell-extensions';
import { WORKSPACE_COURSES_VIEW, WORKSPACE_MY_VIEW } from '@/lib/workbench/workspace-panes';

const HOME_TAB = 'home';

/**
 * The tab the page on screen belongs to, or null when it is not one of the
 * tabs' pages and the bar stays away. My courses is reached from My.
 */
export function activeMobileTab(
  home: boolean,
  view: string | null,
  extensions: WorkbenchShellExtensions,
): string | null {
  if (home) return HOME_TAB;
  if (view === WORKSPACE_MY_VIEW || view === WORKSPACE_COURSES_VIEW) return WORKSPACE_MY_VIEW;
  const tab = extensions.navItems?.find((item) => item.id === view);
  return tab?.phoneTab && tab.render ? tab.id : null;
}

export function WorkspaceMobileTabs({
  active,
  onSelectHome,
  onOpenView,
}: {
  readonly active: string;
  readonly onSelectHome: () => void;
  readonly onOpenView: (view: string) => void;
}) {
  const { t } = useI18n();
  const { navItems } = useWorkbenchShellExtensions();
  return (
    <nav
      data-testid="pro-mobile-tabs"
      aria-label={t('workspace.mobile.tabs')}
      className="ws-mobile-tabs md:hidden"
    >
      <Tab
        id={HOME_TAB}
        label={t('workspace.mobile.homeTab')}
        icon={House}
        active={active === HOME_TAB}
        onSelect={onSelectHome}
      />
      {(navItems ?? [])
        .filter((item) => item.phoneTab)
        .map((item) => (
          <Tab
            key={item.id}
            id={item.id}
            label={item.label}
            icon={item.icon}
            active={active === item.id}
            href={item.render ? undefined : item.href}
            external={item.external}
            onSelect={item.render ? () => onOpenView(item.id) : item.onSelect}
          />
        ))}
      <Tab
        id={WORKSPACE_MY_VIEW}
        label={t('workspace.mobile.myTab')}
        icon={UserRound}
        active={active === WORKSPACE_MY_VIEW}
        onSelect={() => onOpenView(WORKSPACE_MY_VIEW)}
      />
    </nav>
  );
}

function Tab({
  id,
  label,
  icon: Icon,
  active,
  href,
  external,
  onSelect,
}: {
  readonly id: string;
  readonly label: string;
  readonly icon: WorkbenchShellIcon;
  readonly active: boolean;
  readonly href?: string;
  readonly external?: boolean;
  readonly onSelect?: () => void;
}) {
  const body = (
    <>
      <Icon className="size-[21px]" aria-hidden />
      <span className="max-w-full truncate">{label}</span>
    </>
  );
  if (href) {
    return (
      <a
        href={href}
        data-testid={`pro-mobile-tab-${id}`}
        className="ws-mobile-tab"
        {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      >
        {body}
      </a>
    );
  }
  return (
    <button
      type="button"
      data-testid={`pro-mobile-tab-${id}`}
      aria-current={active ? 'page' : undefined}
      onClick={onSelect}
      className="ws-mobile-tab"
    >
      {body}
    </button>
  );
}
