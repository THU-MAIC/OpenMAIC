'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  watchOwnerNotifications,
  type OwnerNotificationsWatch,
} from '@/lib/owner-notifications-client';
import type { SkillListItem } from '@/runtime/contract/generated/sdk';
import { fetchAgentSkills } from './agent-skills-client';
import { forgetRememberedSkills } from './remembered-skills';
import {
  defaultWorkbenchTranslator,
  type WorkbenchCopyKey,
  type WorkbenchTranslator,
} from '@/lib/i18n/workbench';

/** `id` is what the APIs take (`usk_*` for the owner's own skill), `name` the slash handle. */
export type AgentSkillInfo = SkillListItem;

interface RegistrySnapshot {
  skills: AgentSkillInfo[];
  loading: boolean;
  /**
   * Why the list is missing, as a COPY KEY rather than a sentence. This module is
   * the shared registry and has no locale of its own; the surface that renders
   * the failure translates the key (`agentSkillsErrorText`), so the same
   * snapshot reads correctly in every language and in a replayed test.
   */
  error: WorkbenchCopyKey | null;
}

/** The registry's failure, in the reader's language. */
export function agentSkillsErrorText(
  snapshot: Pick<RegistrySnapshot, 'error'>,
  t: WorkbenchTranslator = defaultWorkbenchTranslator,
): string | null {
  return snapshot.error ? t(snapshot.error) : null;
}

let snapshot: RegistrySnapshot = { skills: [], loading: true, error: null };
let skillsCache: AgentSkillInfo[] | null = null;
let skillsRequest: Promise<AgentSkillInfo[]> | null = null;
let invalidationRequest: Promise<AgentSkillInfo[]> | null = null;
let ownerEpoch = 0;
const listeners = new Set<() => void>();

function publish(next: RegistrySnapshot) {
  snapshot = next;
  for (const listener of listeners) listener();
}

/**
 * Read the registry. A `quiet` read shows nothing of itself: no loading state,
 * and when it fails the list stays as it was.
 */
function loadAgentSkills({ force = false, quiet = false } = {}): Promise<AgentSkillInfo[]> {
  if (skillsCache && !force) return Promise.resolve(skillsCache);
  if (skillsRequest) return skillsRequest;
  const requestEpoch = ownerEpoch;
  if (!quiet) {
    skillsCache = null;
    publish({ ...snapshot, loading: true, error: null });
  }
  skillsRequest = fetchAgentSkills()
    .then((list) => {
      // An auth transition can happen while the old owner's request is in
      // flight. Its result still resolves for invalidation sequencing, but it
      // must never repopulate the shared owner-scoped registry.
      if (requestEpoch !== ownerEpoch) return list;
      skillsCache = list;
      publish({ skills: list, loading: false, error: null });
      return list;
    })
    .catch((error: unknown) => {
      if (requestEpoch === ownerEpoch && !quiet) {
        publish({ skills: snapshot.skills, loading: false, error: 'workbench.skill.listFailed' });
      }
      throw error;
    })
    .finally(() => {
      skillsRequest = null;
    });
  return skillsRequest;
}

/**
 * Invalidate every consumer and perform one shared registry refresh, which
 * begins after this call: one already under way may have read before the change.
 */
export function invalidateAgentSkills({ quiet = false } = {}): Promise<AgentSkillInfo[]> {
  if (invalidationRequest) return invalidationRequest;
  const pending = skillsRequest;
  invalidationRequest = (pending ? pending.catch(() => []) : Promise.resolve([])).then(() => {
    // A change announced from here on needs a read of its own.
    invalidationRequest = null;
    return loadAgentSkills({ force: true, quiet });
  });
  return invalidationRequest;
}

/** Clear owner-scoped metadata immediately, then fetch for the new identity. */
export function refreshAgentSkillsForOwnerChange(): Promise<AgentSkillInfo[]> {
  ownerEpoch += 1;
  skillsCache = null;
  forgetRememberedSkills();
  publish({ skills: [], loading: true, error: null });
  const pending = [skillsRequest, invalidationRequest].filter(
    (request): request is Promise<AgentSkillInfo[]> => request !== null,
  );
  return Promise.allSettled(pending).then(() => loadAgentSkills({ force: true }));
}

/** The page's one watch on changes of the skills, open while anything shows them. */
let changes: OwnerNotificationsWatch | null = null;

function followChanges(): void {
  const refresh = () => void invalidateAgentSkills({ quiet: true }).catch(() => {});
  changes ??= watchOwnerNotifications({
    onCaughtUp: refresh,
    onChange: ({ type }) => {
      if (type === 'skill') refresh();
    },
  });
}

export function useAgentSkills(): RegistrySnapshot & { reload: () => Promise<void> } {
  const [, render] = useState(0);
  useEffect(() => {
    const listener = () => render((value) => value + 1);
    const onAuthChange = () => {
      // This registry is owner-scoped. A same-tab logout/login must never keep
      // another owner's Skill metadata in memory, even though the API would
      // still reject selecting its stable id.
      void refreshAgentSkillsForOwnerChange().catch(() => {});
    };
    listeners.add(listener);
    window.addEventListener('auth-change', onAuthChange);
    if (skillsCache === null && !skillsRequest) void loadAgentSkills().catch(() => {});
    followChanges();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        changes?.close();
        changes = null;
      }
      window.removeEventListener('auth-change', onAuthChange);
    };
  }, []);
  const reload = useCallback(async () => {
    await invalidateAgentSkills();
  }, []);
  return { ...snapshot, reload };
}

/**
 * A built-in skill's display name in the reader's language.
 *
 * The registry ships `title:` from the skill's frontmatter, which is one string
 * for every locale — so the product copy for the skills it installs itself lives
 * in `workbench.skill.title.<handle>` and wins here. The frontmatter stays the
 * fallback: a user Skill is named by its author, and a built-in one whose copy
 * has not landed yet still reads as itself instead of as a key.
 */
export function skillTitle(
  skill: { readonly name: string; readonly title?: string | null; readonly source?: string },
  t: WorkbenchTranslator = defaultWorkbenchTranslator,
): string | undefined {
  if (skill.source !== 'user') {
    const key: WorkbenchCopyKey = `workbench.skill.title.${skill.name}`;
    const localized = t(key);
    if (localized !== key) return localized;
  }
  return skill.title?.trim() || undefined;
}

export function skillDescription(
  skill: Pick<AgentSkillInfo, 'name' | 'source' | 'description'>,
  t: WorkbenchTranslator,
): string {
  if (skill.source === 'user') return skill.description;
  return t(`workbench.skill.description.${skill.name}`, { defaultValue: skill.description });
}

/**
 * One line naming a skill: `<title> /<id>`.
 *
 * For surfaces that have a single text slot (the timeline's skill row). Menus
 * that can afford two spans render the title and the `/id` themselves, with
 * the id in the muted ramp — same two facts, laid out rather than joined.
 */
export function skillDisplayLabel(
  skill: {
    readonly name: string;
    readonly title?: string | null;
    readonly source?: string;
  },
  t: WorkbenchTranslator = defaultWorkbenchTranslator,
): string {
  const title = skillTitle(skill, t);
  return title ? `${title} /${skill.name}` : `/${skill.name}`;
}

export function skillLabelForId(
  id: string,
  skills: readonly AgentSkillInfo[],
  t: WorkbenchTranslator = defaultWorkbenchTranslator,
): string {
  const known = skills.find((skill) => skill.id === id || skill.name === id);
  // A skill the registry does not list is still named by its handle — the
  // timeline records that handle, and the copy map may well have its title.
  return known ? skillDisplayLabel(known, t) : skillDisplayLabel({ name: id }, t);
}
