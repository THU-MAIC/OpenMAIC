'use client';

/**
 * The "Manage storage" link every quota message ends with: the way from a
 * failure to the one place space is freed, the knowledge base's storage panel
 * (#2634).
 *
 * Inside the workspace the shell opens its knowledge base on the request, so
 * the editor or the conversation around the message is not reloaded. Anywhere
 * else it is a plain link to the workspace. Without the workbench there is no
 * knowledge base and no panel, so there is no link either.
 */
import { useI18n } from '@/lib/hooks/use-i18n';
import { isWorkbenchEnabled } from '@/lib/config/feature-flags';
import { cn } from '@/lib/utils/cn';
import { knowledgeBaseHref, requestKnowledgeBase } from '@/lib/workbench/knowledge-base-request';

export function ManageStorageLink({ className }: { readonly className?: string }) {
  const { t } = useI18n();
  if (!isWorkbenchEnabled()) return null;
  return (
    <a
      href={knowledgeBaseHref()}
      data-testid="manage-storage-link"
      onClick={(event) => {
        if (!event.currentTarget.closest('.ws-root')) return;
        event.preventDefault();
        requestKnowledgeBase();
      }}
      className={cn('underline underline-offset-2', className)}
    >
      {t('workspace.knowledgeBase.usage.manageStorage')}
    </a>
  );
}
