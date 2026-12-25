'use client';

import { Fragment } from 'react';
import { ArrowRight, Check, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { SceneThumbnailSlotProps } from './types';
import { SceneTypeTag, TYPE_GRADIENT, TYPE_ICON, useSceneTypeLabel } from './type-tag';

/** What a PBL scene's thumbnail says about its project. */
interface ProjectSummary {
  readonly title: string;
  /** Empty when the scene carries no description (a v3 scene names its project by reference only). */
  readonly description: string;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The first of `values` that is a string with text in it, trimmed. */
function firstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/**
 * The project a PBL scene's thumbnail shows: its title and, when the scene
 * carries one, its description. A v2 project names itself; a pre-v2 scene
 * names it in its legacy config, whose shape is history rather than contract,
 * so both are read defensively. A v3 scene holds only a reference to a project
 * package the server resolves, so there the scene's own title stands in.
 */
function projectSummary(scene: SceneThumbnailSlotProps<'pbl'>['scene']): ProjectSummary | null {
  // Read as plain records: a v2 project is typed, but the legacy config's shape is history rather than contract.
  const content: { projectV2?: unknown; projectConfig?: unknown } = scene.content ?? {};
  const project = objectValue(content.projectV2);
  const legacy = objectValue(objectValue(content.projectConfig)?.projectInfo);
  const title = firstText(project?.title, legacy?.title, scene.title);
  return title
    ? { title, description: firstText(project?.description, legacy?.description) }
    : null;
}

/**
 * The heading type of the quiz and project covers: a serif, as the headings of
 * the course library's rendered covers mostly are. The Latin face is the one
 * the app already declares for slides, whose files load only where it is
 * used; Chinese falls to the system's serif, because the app's Chinese serif
 * face is one whole-file download — too heavy for a thumbnail to bring onto a
 * library page.
 */
const HEADING_TYPE =
  "[font-family:'Source_Serif_4',Georgia,'Times_New_Roman','Songti_SC',STSong,SimSun,'Noto_Serif_CJK_SC',serif]";

/**
 * The paper a project's cover is drawn on: the project's opening page is set
 * on a faint grid under a violet glow, and so is its cover, on a pale indigo
 * that keeps it from the quiz's violet. Light in either theme, as the covers
 * the library renders are.
 */
const PROJECT_PAPER =
  'bg-[linear-gradient(rgba(79,70,229,.08)_1px,transparent_1px),linear-gradient(90deg,rgba(79,70,229,.08)_1px,transparent_1px),radial-gradient(circle_at_88%_8%,rgba(167,139,250,.4),rgba(167,139,250,0)_60%),linear-gradient(160deg,#e2e7ff_0%,#eef2ff_42%,#ffffff_100%)] [background-size:18px_18px,18px_18px,auto,auto]';

/** The heading's rule, fading out as the page's own accent does. A tile has the height for it only where it is wide. */
const HEADING_RULE =
  'mt-1.5 hidden h-[1.5px] w-[26px] shrink-0 rounded-full bg-[linear-gradient(90deg,#8b5cf6,rgba(139,92,246,0))] @min-[215px]:block @min-[260px]:h-0.5 @min-[260px]:w-[34px]';

/** The page's launch button in outline: its violet and its glow, with a bar where it says what it starts. */
const LAUNCH_BUTTON = cn(
  TYPE_GRADIENT,
  'inline-flex h-4 w-fit shrink-0 items-center gap-1 rounded px-2 text-white shadow-[0_6px_14px_-6px_rgba(124,58,237,.8),inset_0_1px_0_rgba(255,255,255,.28)] @min-[260px]:h-5 @min-[260px]:gap-1.5 @min-[260px]:rounded-[4px] @min-[260px]:px-2.5',
);

/** The project page's own mark for its tag. */
function TypeIcon() {
  return <Sparkles className={TYPE_ICON} />;
}

/**
 * A project's milestones in outline — three stations on a line, the first
 * reached — beside the button that starts it. A picture of the page's plan,
 * not of anyone's progress.
 */
function Milestones() {
  return (
    <span className="flex shrink-0 items-center">
      {[0, 1, 2].map((station) => (
        <Fragment key={station}>
          {station > 0 && (
            <span className="h-0.5 w-[6px] bg-[linear-gradient(90deg,#c4b5fd,#ddd6fe)] @min-[120px]:w-[11px]" />
          )}
          <span
            className={cn(
              'flex size-[5px] items-center justify-center rounded-[1.5px] border border-violet-300 bg-white text-white @min-[120px]:size-[9px] @min-[120px]:rounded-[3px] @min-[120px]:border-[1.5px] @min-[260px]:size-2.5',
              station === 0 && cn(TYPE_GRADIENT, 'border-transparent'),
            )}
          >
            {station === 0 && (
              <Check className="hidden size-1.5 @min-[120px]:block" strokeWidth={3.5} />
            )}
          </span>
        </Fragment>
      ))}
    </span>
  );
}

/**
 * A PBL scene's thumbnail: a picture of the project's opening page, drawn as a
 * page of the course library's covers — the project's title as a serif
 * heading under the page's type on a tag, its description where the scene
 * carries one, the milestones in outline and the button that starts the
 * project. A picture of the page, never the workspace itself.
 *
 * Until the scene names its project, and whenever the tile is
 * {@link SceneThumbnailSlotProps.compact}, the generic mockup stands in. So it
 * does in a tile too narrow to lay a title out in (a phone's course row): the
 * tile's own width decides, whichever surface draws it.
 */
export function PblSceneThumbnail({ scene, compact }: SceneThumbnailSlotProps<'pbl'>) {
  const typeLabel = useSceneTypeLabel('generation.pblSubtypeProject');
  const project = projectSummary(scene);
  if (compact) return <PblMockup />;
  if (!project) return <PblMockup label={typeLabel} />;
  return (
    <div className="@container h-full w-full">
      <div className="h-full w-full @min-[150px]:hidden">
        <PblMockup label={typeLabel} />
      </div>
      <div
        aria-hidden="true"
        className={cn(
          PROJECT_PAPER,
          'relative hidden h-full w-full flex-col overflow-hidden px-3 pb-2 pt-2.5 @min-[150px]:flex @min-[260px]:px-4 @min-[260px]:pb-3 @min-[260px]:pt-[15px]',
        )}
      >
        <SceneTypeTag icon={<TypeIcon />} label={typeLabel} />
        <p
          className={cn(
            HEADING_TYPE,
            'mt-[3px] line-clamp-2 shrink-0 text-xs leading-[1.3] tracking-[0.005em] text-gray-900 @min-[260px]:text-[15px]',
          )}
        >
          {project.title}
        </p>
        <span className={HEADING_RULE} />
        {project.description && (
          // One line where the tile is narrow and two where it is wide — except from 260 to 269,
          // where the page's larger type needs the height of a 270px tile for two lines under a
          // two-line title, and a second line would be cut across. The clamp stays on the
          // paragraph: a display of its own would undo it, so the tile's width is asked of a box
          // around it that lays out nothing.
          <div className="hidden @min-[185px]:contents">
            <p className="mt-1 line-clamp-1 text-[9px] leading-[1.35] text-gray-500 @min-[215px]:line-clamp-2 @min-[260px]:line-clamp-1 @min-[260px]:mt-[7px] @min-[260px]:text-[10px] @min-[260px]:leading-[1.5] @min-[270px]:line-clamp-2">
              {project.description}
            </p>
          </div>
        )}
        <div className="mt-auto flex flex-none items-center justify-between self-stretch">
          <span className={LAUNCH_BUTTON}>
            <span className="h-[3px] w-5 rounded-full bg-white @min-[260px]:h-1 @min-[260px]:w-6" />
            <ArrowRight className="size-2 @min-[260px]:size-2.5" />
          </span>
          <Milestones />
        </div>
      </div>
    </div>
  );
}

/**
 * A project the scene does not name yet, or one whose name would not be read:
 * the same page with the text left out — the tag, a heading bar, a line of
 * description where the tile has the height, the button and the milestones.
 */
function PblMockup({ label = '' }: { readonly label?: string }) {
  return (
    <div
      className={cn(
        PROJECT_PAPER,
        '@container flex h-full w-full flex-col overflow-hidden px-1.5 pb-1 pt-1 @min-[120px]:px-2 @min-[120px]:pb-1.5 @min-[120px]:pt-2 @min-[150px]:px-3 @min-[150px]:pb-2 @min-[260px]:px-4 @min-[260px]:pb-3 @min-[260px]:pt-[15px]',
      )}
    >
      <SceneTypeTag icon={<TypeIcon />} label={label} labelFrom120px />
      <div className="mt-0.5 h-1 w-3/4 shrink-0 rounded-full bg-gray-800 @min-[120px]:mt-1 @min-[120px]:h-[7px] @min-[260px]:mt-2 @min-[260px]:h-2 @min-[260px]:w-2/3" />
      <span className={HEADING_RULE} />
      <div className="mt-1 hidden h-1 w-full shrink-0 rounded-full bg-gray-300 @min-[185px]:block @min-[260px]:mt-1.5 @min-[260px]:h-[5px] @min-[260px]:w-5/6" />
      <div className="mt-auto flex flex-none items-center justify-between self-stretch">
        <span
          className={cn(
            LAUNCH_BUTTON,
            'h-[9px] gap-[3px] rounded-[3px] px-1.5 @min-[150px]:h-4 @min-[150px]:gap-1 @min-[150px]:rounded @min-[150px]:px-2',
          )}
        >
          <span className="h-[2px] w-3 rounded-full bg-white @min-[150px]:h-[3px] @min-[150px]:w-5 @min-[260px]:h-1 @min-[260px]:w-6" />
          <ArrowRight className="size-1.5 @min-[150px]:size-2 @min-[260px]:size-2.5" />
        </span>
        <Milestones />
      </div>
    </div>
  );
}
