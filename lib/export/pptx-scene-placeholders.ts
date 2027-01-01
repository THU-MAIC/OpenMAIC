import {
  collectSpeechText,
  truncate,
  truncateToWidth,
  type PptxDeckEntry,
  type ScenePlaceholder,
} from '@openmaic/exporter/pptx';
import type { PBLContent, Scene } from '@/lib/types/stage';
import { classroomSceneUrl } from '@/lib/classroom/scene-deep-link';
import { pblBriefing, type PblBriefing } from './pbl-briefing';

// ── Interactive page naming (shared by the Resource Pack ZIP and PPTX links) ──

/** Characters that are not allowed in file names on common file systems. */
const ILLEGAL_FILE_NAME_CHARS = /[\\/:*?"<>|]/g;

/**
 * A scene title with surrounding whitespace removed; '' when the title is
 * missing or blank. Page file names and placeholder titles both go through
 * this, so an untitled scene never aborts the export.
 */
export function normalizeSceneTitle(title: unknown): string {
  return typeof title === 'string' ? title.trim() : '';
}

/**
 * Path of an interactive scene's HTML page inside the Resource Pack,
 * e.g. `interactive/01_My widget.html`, or `interactive/01.html` for an
 * untitled scene. `index` is 1-based.
 */
export function interactivePagePath(index: number, title: unknown): string {
  const number = String(index).padStart(2, '0');
  const name = normalizeSceneTitle(title);
  if (!name) return `interactive/${number}.html`;
  return `interactive/${number}_${name.replace(ILLEGAL_FILE_NAME_CHARS, '_')}.html`;
}

export interface InteractivePage {
  scene: Scene;
  html: string;
  /** Path inside the Resource Pack, relative to the pack root. */
  path: string;
}

/**
 * The interactive scenes that ship as HTML pages, in lesson order, with their
 * pack paths. Scenes without an html payload are skipped and do not consume a
 * number. Both the ZIP writer and the PPTX placeholder links read this list, so
 * a link target and its file name cannot drift apart.
 */
export function listInteractivePages(scenes: readonly Scene[]): InteractivePage[] {
  const pages: InteractivePage[] = [];
  for (const scene of scenes) {
    if (scene.content.type === 'interactive' && scene.content.html) {
      pages.push({
        scene,
        html: scene.content.html,
        path: interactivePagePath(pages.length + 1, scene.title),
      });
    }
  }
  return pages;
}

/**
 * Turn a pack path into a relative hyperlink target. Characters that would
 * change the meaning of a URI (space, `#`, `?`, `%`, ...) are percent-encoded;
 * non-ASCII characters are kept as-is, which is how Office writes relative
 * file links. XML escaping is left to pptxgenjs.
 */
export function relativeHyperlinkTarget(path: string): string {
  return path.replace(
    /[\u0000- "#%<>?[\\\]^`{|}\u007f]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

// ── Deck plan ──

export interface PlanPptxDeckOptions {
  /**
   * True only when the PPTX ships inside the Resource Pack: a relative link
   * from a standalone PPTX would point at nothing.
   */
  linkInteractivePages: boolean;
  /**
   * Absolute classroom page URL (`classroomPageUrl`). When set, placeholders
   * link to their scene in the online classroom.
   */
  classroomUrl?: string;
  /**
   * Whether quiz, interactive and PBL scenes get placeholder slides (the
   * default). When false the PPTX holds the slide scenes only.
   */
  includePlaceholders?: boolean;
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

const MAX_QUIZ_ITEMS = 4;
const MAX_QUIZ_ITEM_LENGTH = 90;
const MAX_PBL_MILESTONES = 4;
// PBL lines are single lines in the left column, so they are cut by display
// width (a CJK character counts twice) rather than by character count.
const MAX_PBL_MILESTONE_WIDTH = 66;
const MAX_PBL_GOAL_WIDTH = 64;
const MAX_TITLE_LENGTH = 120;

const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** A PBL scene's briefing, or null when its project is missing or unreadable. */
function readPblBriefing(content: PBLContent): PblBriefing | null {
  try {
    return pblBriefing(content);
  } catch {
    return null;
  }
}

/**
 * Resolve a scene url against `baseUrl`, keeping only http(s): a root-relative
 * url works inside the classroom iframe, but a link or a QR code has no host to
 * resolve against, and a deck must not carry a `javascript:` or `data:` target.
 */
function absoluteSceneUrl(url: string | undefined, baseUrl?: string) {
  if (!url || !url.trim()) return undefined;
  try {
    const resolved = new URL(url.trim(), baseUrl);
    return resolved.protocol === 'http:' || resolved.protocol === 'https:'
      ? resolved.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The scenes that get a PPTX slide, in lesson order: slide, quiz and PBL
 * scenes, and interactive scenes that carry an html payload or a url; only the
 * slide scenes when `includePlaceholders` is false. Export is possible exactly
 * when this list is non-empty; `planPptxDeck` lays out the same list.
 */
export function pptxDeckScenes(
  scenes: readonly Scene[],
  { includePlaceholders = true }: { includePlaceholders?: boolean } = {},
): Scene[] {
  return scenes.filter(
    (scene) =>
      scene.content.type === 'slide' ||
      (includePlaceholders &&
        (scene.content.type === 'quiz' ||
          scene.content.type === 'pbl' ||
          // `url` alone is a page too: the renderer falls back to it as the
          // iframe `src` when there is no inline html.
          (scene.content.type === 'interactive' && (!!scene.content.html || !!scene.content.url)))),
  );
}

/**
 * Lay out the PPTX in lesson order. Slide scenes map to their slide; quiz,
 * interactive and PBL scenes get a placeholder slide. A url-only interactive
 * scene ships no Resource Pack page, so its placeholder links the url itself.
 */
export function planPptxDeck(
  scenes: readonly Scene[],
  t: Translate,
  {
    linkInteractivePages,
    classroomUrl: rawClassroomUrl,
    includePlaceholders = true,
  }: PlanPptxDeckOptions,
): PptxDeckEntry[] {
  const classroomUrl = absoluteSceneUrl(rawClassroomUrl);
  const pagePaths = new Map(listInteractivePages(scenes).map((p) => [p.scene, p.path]));
  const deck: PptxDeckEntry[] = [];
  let slideIndex = 0;

  const onlineLink = (scene: Scene): ScenePlaceholder['online'] =>
    classroomUrl
      ? {
          url: classroomSceneUrl(classroomUrl, scene.id),
          label: t('export.placeholder.openOnline'),
        }
      : undefined;

  for (const scene of pptxDeckScenes(scenes, { includePlaceholders })) {
    const content = scene.content;
    const title = truncate(normalizeSceneTitle(scene.title), MAX_TITLE_LENGTH);
    if (content.type === 'slide') {
      deck.push({ kind: 'slide', slideIndex: slideIndex++ });
    } else if (content.type === 'interactive') {
      const path = pagePaths.get(scene);
      // No pack page: link the scene's own url, made absolute for the QR code.
      const liveUrl = path ? undefined : absoluteSceneUrl(content.url, classroomUrl);
      const online = liveUrl
        ? { url: liveUrl, label: t('export.placeholder.openOnline') }
        : onlineLink(scene);
      const typeLabel = t('export.placeholder.interactiveLabel');
      deck.push({
        kind: 'placeholder',
        placeholder: {
          // The narration of a quiz often explains the answers, so only this has notes.
          notes: collectSpeechText(scene),
          sceneType: 'interactive',
          typeLabel,
          title: title || typeLabel,
          description: online ? t('export.placeholder.interactiveDesc') : '',
          online,
          offline:
            path && linkInteractivePages
              ? {
                  label: t('export.placeholder.openOffline'),
                  hint: t('export.placeholder.offlineHint'),
                  target: relativeHyperlinkTarget(path),
                  path,
                }
              : undefined,
        },
      });
    } else if (content.type === 'quiz') {
      const questions = content.questions ?? [];
      const typeLabel = t('export.placeholder.quizLabel');
      const items = questions
        .slice(0, MAX_QUIZ_ITEMS)
        .map((q) => truncate(q.question ?? '', MAX_QUIZ_ITEM_LENGTH))
        .filter(Boolean);
      if (questions.length > MAX_QUIZ_ITEMS) items.push('…');
      deck.push({
        kind: 'placeholder',
        placeholder: {
          sceneType: 'quiz',
          typeLabel,
          title: title || typeLabel,
          description: t('export.placeholder.quizDesc'),
          online: onlineLink(scene),
          meta: t('export.placeholder.quizQuestionCount', { count: questions.length }),
          items,
        },
      });
    } else if (content.type === 'pbl') {
      // Only the briefing reaches the slide: title, goal and milestone titles.
      // Role prompts, evaluation data and chat history never do.
      const online = onlineLink(scene);
      const typeLabel = t('export.placeholder.pblLabel');
      const briefing = readPblBriefing(content);
      const goal = asText(briefing?.learningObjective) || asText(briefing?.scenario?.goal);
      const milestones = (briefing?.milestones ?? [])
        .slice()
        .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
      const items = milestones
        .slice(0, MAX_PBL_MILESTONES)
        .map((milestone) => truncateToWidth(asText(milestone.title), MAX_PBL_MILESTONE_WIDTH))
        .filter(Boolean);
      // No "…" line for more milestones: the count above says how many.
      deck.push({
        kind: 'placeholder',
        placeholder: {
          sceneType: 'pbl',
          typeLabel,
          title: title || truncate(asText(briefing?.title), MAX_TITLE_LENGTH) || typeLabel,
          description: online ? t('export.placeholder.pblDesc') : '',
          online,
          lead: goal
            ? t('export.placeholder.pblGoal', { goal: truncateToWidth(goal, MAX_PBL_GOAL_WIDTH) })
            : undefined,
          meta: milestones.length
            ? t('export.placeholder.pblMilestoneCount', { count: milestones.length })
            : undefined,
          items,
        },
      });
    }
  }

  return deck;
}
