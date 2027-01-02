'use client';

/**
 * The Skills page: the skills installed for the current account by name, the
 * owner's own first, then the ones that ship with the product by what they are
 * for, from the owner's registry (`lib/workbench/agent-skills.ts`).
 *
 * A name opens the skill's page: its command, its full text (`getSkill`, or for a
 * built-in skill the SKILL.md of its zip), the zip the server builds
 * (`downloadSkill`) and, for the owner's own, deleting it. Exported zips or
 * bare SKILL.md files can be uploaded.
 */
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from 'react';
import { ChevronRight, Download, FileText, Loader2, Plus, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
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
import { RuntimeApiError } from '@/runtime/contract/generated/sdk';
import { useI18n } from '@/lib/hooks/use-i18n';
import {
  agentSkillsErrorText,
  skillDescription,
  skillTitle,
  useAgentSkills,
  type AgentSkillInfo,
} from '@/lib/workbench/agent-skills';
import {
  deleteSkill,
  fetchBuiltinSkillContent,
  fetchSkillContent,
  skillDownloadUrl,
  uploadSkill,
} from '@/lib/workbench/agent-skills-client';

import { cn } from '@/lib/utils';

import { CopyButton } from './copy-button';
import { useSettingsEscape } from './settings-dialog-context';
import { SettingsOutcome, SettingsPage } from './settings-layout';
import { CATEGORIES, skillCategory, skillMark } from './skill-marks';
import { SettingsTag, SubView } from './sub-view';

const SkillText = lazy(() => import('./skill-text'));

const rowId = (skill: AgentSkillInfo) => `settings-skill-${skill.id}`;

function SkillGlyph({ skill, large }: { skill: AgentSkillInfo; large?: boolean }) {
  const { icon: Icon, hue } = skillMark(skill);
  return (
    <span
      className={cn(
        'settings-glyph',
        large ? 'size-12! rounded-[13px]!' : 'size-9! rounded-[10px]!',
      )}
      data-hue={hue}
      aria-hidden="true"
    >
      <Icon className={large ? 'size-6' : 'size-[18px]'} strokeWidth={1.75} />
    </span>
  );
}

function SkillGroup({
  label,
  skills,
  testId,
  onOpen,
}: {
  label: string;
  skills: AgentSkillInfo[];
  testId: string;
  onOpen: (skill: AgentSkillInfo) => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  if (!skills.length) return null;
  return (
    <section aria-labelledby={titleId} data-testid={testId}>
      <h3 id={titleId} className="settings-label mb-2.5">
        {label}
      </h3>
      <div className="grid gap-3 @xl:grid-cols-2">
        {skills.map((skill) => (
          <button
            key={skill.id}
            type="button"
            id={rowId(skill)}
            data-testid={`skill-settings-row-${skill.name}`}
            title={skillDescription(skill, t)}
            onClick={() => onOpen(skill)}
            className="settings-card settings-tile settings-focus group flex min-w-0 items-start gap-3 p-3.5 text-start outline-none"
          >
            <SkillGlyph skill={skill} />
            <span className="flex min-w-0 flex-1 flex-col self-stretch">
              <span className="flex items-start gap-1.5 text-[13.5px] font-semibold leading-5 text-foreground">
                <span className="min-w-0 flex-1 break-words">
                  {skillTitle(skill, t) ?? skill.name}
                </span>
                <ChevronRight
                  className="mt-0.5 size-4 shrink-0 text-(--settings-faint) transition-[color,transform] duration-200 group-hover:translate-x-0.5 group-hover:text-(--settings-accent) motion-reduce:transition-none rtl:rotate-180"
                  aria-hidden="true"
                />
              </span>
              <span className="mt-0.5 line-clamp-2 text-xs leading-[1.55] text-(--settings-mute)">
                {skillDescription(skill, t)}
              </span>
              <span className="mt-auto flex pt-2.5">
                <span className="settings-command font-mono min-w-0 truncate px-1.5 text-[11px] leading-5">
                  /{skill.name}
                </span>
              </span>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

interface SkillContentState {
  loading: boolean;
  failed: boolean;
  content: string | null;
}

/** The full text of one skill. */
function useSkillContent({
  id,
  source,
}: AgentSkillInfo): SkillContentState & { retry: () => void } {
  const [state, setState] = useState<SkillContentState>({
    loading: true,
    failed: false,
    content: null,
  });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // Reset synchronously so another skill's body never shows under this one's name.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState({ loading: true, failed: false, content: null });
    (source === 'user' ? fetchSkillContent : fetchBuiltinSkillContent)(id)
      .then((content) => {
        if (!cancelled) setState({ loading: false, failed: false, content });
      })
      .catch(() => {
        if (!cancelled) setState({ loading: false, failed: true, content: null });
      });
    return () => {
      cancelled = true;
    };
  }, [id, source, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...state, retry };
}

function SkillDetail({
  skill,
  onBack,
  onDelete,
}: {
  skill: AgentSkillInfo;
  onBack: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const own = skill.source === 'user';
  const { loading, failed, content, retry } = useSkillContent(skill);
  const title = skillTitle(skill, t) ?? skill.name;
  const command = `/${skill.name}`;
  const heading = useRef<HTMLHeadingElement>(null);
  const page = useRef<HTMLDivElement>(null);
  // What opened the skill is gone with the list: read on from its title.
  useEffect(() => {
    page.current?.scrollIntoView?.({ block: 'start' });
    heading.current?.focus({ preventScroll: true });
  }, []);
  const leave = () => {
    onBack();
    requestAnimationFrame(() => document.getElementById(rowId(skill))?.focus());
  };
  useSettingsEscape(true, leave);

  return (
    <div ref={page} className="settings-forward">
      <SubView
        back={{
          label: t('settings.serviceView.back', { name: t('settings.skills.nav') }),
          onBack: leave,
          showLabel: true,
        }}
        crumbs={[]}
        aside={
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" asChild>
              {/* Same origin: `download` names the file, and the server's
                  Content-Disposition keeps it a download in every browser. */}
              <a
                href={skillDownloadUrl(skill.id)}
                download={`${skill.name}-skill.zip`}
                data-testid={`skill-settings-download-${skill.name}`}
              >
                <Download />
                {t('settings.skills.download')}
              </a>
            </Button>
            <CopyButton
              variant="default"
              text={command}
              label={t('settings.skills.copyCommand')}
              data-testid="skill-settings-copy"
            />
          </div>
        }
      >
        <div className="space-y-4" data-testid="skill-settings-detail">
          <div className="settings-panel">
            <div className="flex items-start gap-4">
              <SkillGlyph skill={skill} large />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <h2
                    ref={heading}
                    tabIndex={-1}
                    className="settings-page-title min-w-0 break-words outline-none"
                  >
                    {title}
                  </h2>
                  <SettingsTag>
                    {t(
                      own
                        ? 'settings.skills.mySkills'
                        : `settings.skills.groups.${skillCategory(skill.name)}`,
                    )}
                  </SettingsTag>
                </div>
                <p className="mt-1.5 break-words text-[13.5px] leading-6 text-(--settings-soft)">
                  {skillDescription(skill, t)}
                </p>
              </div>
            </div>
            {/* What the skill is called by in a conversation. */}
            <div className="settings-panel-foot flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px]">
              <span className="text-(--settings-mute)">{t('settings.skills.command')}</span>
              <code className="settings-command font-mono select-all break-all border bg-(--settings-card)! px-2 text-[12.5px] font-medium leading-6 text-foreground!">
                {command}
              </code>
              {own && (
                <Button
                  size="sm"
                  variant="destructive"
                  className="ms-auto"
                  data-testid={`skill-settings-delete-${skill.name}`}
                  onClick={onDelete}
                >
                  {t('settings.skills.delete')}
                </Button>
              )}
            </div>
          </div>

          <section aria-labelledby="settings-skill-text" className="settings-panel">
            <h3
              id="settings-skill-text"
              className="settings-label mb-3 flex items-center gap-2 border-b pb-3"
            >
              <FileText className="size-4 text-(--settings-faint)" aria-hidden="true" />
              {t('settings.skills.contentLabel')}
            </h3>
            {loading ? (
              <div
                data-testid="skill-settings-detail-loading"
                role="status"
                className="space-y-3 py-1"
              >
                <span className="sr-only">{t('common.loading')}</span>
                {['w-2/5', 'w-full', 'w-11/12', 'w-3/4', 'w-1/3', 'w-full', 'w-5/6'].map(
                  (width, index) => (
                    <span
                      key={index}
                      className={cn(
                        'block h-3 animate-pulse rounded bg-(--settings-tint) motion-reduce:animate-none',
                        width,
                      )}
                    />
                  ),
                )}
              </div>
            ) : failed || content === null ? (
              <div className="flex items-center justify-between gap-3">
                <SettingsOutcome failed data-testid="skill-settings-detail-error">
                  {t('settings.skills.detailFailed')}
                </SettingsOutcome>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="skill-settings-detail-retry"
                  onClick={retry}
                >
                  {t('settings.skills.retry')}
                </Button>
              </div>
            ) : (
              <div data-testid="skill-settings-detail-content">
                <Suspense fallback={<Loader2 className="size-4 animate-spin" />}>
                  <SkillText>{withoutTitle(content, title)}</SkillText>
                </Suspense>
              </div>
            )}
          </section>
        </div>
      </SubView>
    </div>
  );
}

/** The text without a first heading that only repeats the skill's title. */
function withoutTitle(content: string, title: string): string {
  const [, heading] = /^\s*#\s+(.+)\n/.exec(content) ?? [];
  return heading?.trim() === title.trim() ? content.replace(/^\s*#\s+.+\n/, '') : content;
}

export function SkillSettings() {
  const { t } = useI18n();
  const { skills, loading, error, reload } = useAgentSkills();
  const [openId, setOpenId] = useState<string | null>(null);
  const [skillToDelete, setSkillToDelete] = useState<AgentSkillInfo | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [actionError, setActionError] = useState<{
    fallback: 'settings.skills.deleteFailed' | 'settings.skills.uploadFailed';
    code?: string;
  } | null>(null);
  const [hiddenSkillIds, setHiddenSkillIds] = useState<Set<string>>(() => new Set());
  const uploadRef = useRef<HTMLInputElement>(null);

  const visibleSkills = skills.filter((skill) => !hiddenSkillIds.has(skill.id));
  const [query, setQuery] = useState('');
  const filtered = visibleSkills.filter((skill) =>
    [skill.name, skillTitle(skill, t), skillDescription(skill, t)]
      .join(' ')
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase()),
  );
  const opened = visibleSkills.find((skill) => skill.id === openId);

  const confirmDelete = useCallback(async () => {
    if (!skillToDelete || deleting) return;
    setDeleting(true);
    setActionError(null);
    try {
      await deleteSkill(skillToDelete.id);
      setHiddenSkillIds((current) => new Set(current).add(skillToDelete.id));
      setOpenId(null);
      await reload().catch(() => {});
    } catch {
      setActionError({ fallback: 'settings.skills.deleteFailed' });
    } finally {
      setSkillToDelete(null);
      setDeleting(false);
    }
  }, [skillToDelete, deleting, reload]);

  const upload = useCallback(
    async (file: File) => {
      setUploading(true);
      setActionError(null);
      try {
        await uploadSkill(file);
        await reload().catch(() => {});
      } catch (error) {
        setActionError({
          fallback: 'settings.skills.uploadFailed',
          code: error instanceof RuntimeApiError ? error.code : undefined,
        });
      } finally {
        setUploading(false);
        if (uploadRef.current) uploadRef.current.value = '';
      }
    },
    [reload],
  );

  const actionFailure = actionError && (
    <SettingsOutcome failed data-testid="skill-settings-action-error">
      {errorText(t, actionError.code, actionError.fallback)}
    </SettingsOutcome>
  );

  return (
    <div data-testid="skill-settings-section">
      {opened ? (
        <>
          <SkillDetail
            key={opened.id}
            skill={opened}
            onBack={() => {
              setActionError(null);
              setOpenId(null);
            }}
            onDelete={() => setSkillToDelete(opened)}
          />
          {actionFailure && (
            <div className="settings-skin mx-auto max-w-[800px] px-5 pb-8 sm:px-7">
              {actionFailure}
            </div>
          )}
        </>
      ) : (
        <SettingsPage
          title={t('settings.skills.nav')}
          action={
            <div className="ms-auto flex items-center gap-2">
              <div className="relative w-40 @xl:w-56">
                <Search
                  className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-(--settings-mute)"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  className="h-8 ps-8 text-[13px]"
                  aria-label={t('settings.grouped.search')}
                  placeholder={t('settings.grouped.search')}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
              <Button
                size="sm"
                disabled={uploading}
                data-testid="skill-settings-upload"
                onClick={() => uploadRef.current?.click()}
              >
                {uploading ? <Loader2 className="animate-spin" /> : <Plus />}
                {t(uploading ? 'settings.skills.uploading' : 'settings.skills.upload')}
              </Button>
            </div>
          }
        >
          <input
            ref={uploadRef}
            type="file"
            accept=".zip,.md,text/markdown,application/zip"
            className="hidden"
            aria-label={t('settings.skills.upload')}
            data-testid="skill-settings-upload-input"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              if (file) void upload(file);
            }}
          />
          {actionFailure}
          {loading ? (
            <p
              data-testid="skill-settings-loading"
              className="flex items-center gap-2 text-base font-medium"
            >
              <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
              {t('common.loading')}
            </p>
          ) : error ? (
            // A failed list answers every group at once: empty ones under an
            // error would read as "you have no skills".
            <div className="flex items-center justify-between gap-3">
              <SettingsOutcome failed data-testid="skill-settings-list-error">
                {agentSkillsErrorText({ error }, t)}
              </SettingsOutcome>
              <Button
                variant="outline"
                data-testid="skill-settings-list-retry"
                onClick={() => void reload().catch(() => {})}
              >
                {t('settings.skills.retry')}
              </Button>
            </div>
          ) : (
            <div className="space-y-[22px]">
              {!filtered.length && query && (
                <p
                  role="status"
                  className="rounded-xl border border-dashed border-(--settings-line-strong) px-4 py-8 text-center text-[13px] text-(--settings-mute)"
                >
                  {t('settings.grouped.noResults')}
                </p>
              )}
              <SkillGroup
                label={t('settings.skills.mySkills')}
                skills={filtered.filter((skill) => skill.source === 'user')}
                testId="skill-settings-my-group"
                onOpen={(skill) => setOpenId(skill.id)}
              />
              {CATEGORIES.map((category) => {
                const listed = filtered.filter(
                  (skill) => skill.source === 'builtin' && skillCategory(skill.name) === category,
                );
                return (
                  listed.length > 0 && (
                    <SkillGroup
                      key={category}
                      label={t(`settings.skills.groups.${category}`)}
                      skills={listed}
                      testId={`skill-settings-group-${category}`}
                      onOpen={(skill) => setOpenId(skill.id)}
                    />
                  )
                );
              })}
            </div>
          )}
        </SettingsPage>
      )}

      <AlertDialog
        open={skillToDelete !== null}
        onOpenChange={(open) => !open && setSkillToDelete(null)}
      >
        <AlertDialogContent className="settings-skin" data-testid="skill-settings-delete-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('settings.skills.deleteTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('settings.skills.deleteConfirm')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              data-testid="skill-settings-delete-confirm"
              onClick={(event) => {
                event.preventDefault();
                void confirmDelete();
              }}
            >
              {deleting ? t('settings.skills.deleting') : t('settings.skills.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
