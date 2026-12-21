'use client';

import { ArrowRight, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { SceneThumbnailSlotProps } from './types';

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
 * A PBL scene's thumbnail: a picture of the project's opening page, drawn as a
 * page of the course library's covers — white, the project's title as a serif
 * heading under a small mark, its description where the scene carries one,
 * and the button that starts the project. A picture of the page, never the
 * workspace itself.
 *
 * Until the scene names its project, and whenever the tile is
 * {@link SceneThumbnailSlotProps.compact}, the generic mockup stands in. So it
 * does in a tile too narrow to lay a title out in (a phone's course row): the
 * tile's own width decides, whichever surface draws it.
 */
export function PblSceneThumbnail({ scene, compact }: SceneThumbnailSlotProps<'pbl'>) {
  const project = projectSummary(scene);
  if (compact || !project) return <PblMockup />;
  return (
    <div className="@container h-full w-full">
      <div className="h-full w-full @min-[150px]:hidden">
        <PblMockup />
      </div>
      <div
        aria-hidden="true"
        className="relative hidden h-full w-full flex-col overflow-hidden bg-white px-3 pb-2 pt-2.5 @min-[150px]:flex @min-[260px]:px-4 @min-[260px]:pb-3 @min-[260px]:pt-[15px]"
      >
        <Sparkles className="size-2.5 shrink-0 text-violet-500 @min-[260px]:size-3" />
        <p
          className={cn(
            HEADING_TYPE,
            'mt-1 line-clamp-2 shrink-0 text-xs leading-[1.3] tracking-[0.005em] text-gray-900 @min-[260px]:mt-2 @min-[260px]:text-[15px]',
          )}
        >
          {project.title}
        </p>
        {/* The library's covers underline a heading with a short accent; a tile has the height for it only where it is wide. */}
        <span className="mt-1.5 hidden h-0.5 w-5 shrink-0 rounded-full bg-violet-400 @min-[215px]:block @min-[260px]:w-[26px]" />
        {project.description && (
          // One line where the tile is narrow and two where it is wide — except from 260 to 270,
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
        <span className="mt-auto inline-flex h-4 w-fit shrink-0 items-center gap-1 self-start rounded bg-gray-800 px-2 text-white @min-[260px]:h-5 @min-[260px]:gap-1.5 @min-[260px]:rounded-[4px] @min-[260px]:px-2.5">
          <span className="h-[3px] w-5 rounded-full bg-white @min-[260px]:h-1 @min-[260px]:w-6" />
          <ArrowRight className="size-2 @min-[260px]:size-2.5" />
        </span>
      </div>
    </div>
  );
}

/**
 * A project the scene does not name yet, or one whose name would not be read:
 * the same page with the text left out — the mark, a heading bar, a line of
 * description where the tile has the height, and the button.
 */
function PblMockup() {
  return (
    <div className="@container flex h-full w-full flex-col overflow-hidden bg-white px-1 py-1 @min-[120px]:px-2 @min-[120px]:pt-2 @min-[150px]:px-3 @min-[150px]:pb-2 @min-[260px]:px-4 @min-[260px]:pb-3 @min-[260px]:pt-[15px]">
      <Sparkles className="size-2 shrink-0 text-violet-500 @min-[120px]:size-2.5 @min-[260px]:size-3" />
      <div className="mt-0.5 h-1 w-3/4 shrink-0 rounded-full bg-gray-800 @min-[120px]:mt-1.5 @min-[120px]:h-[7px] @min-[260px]:mt-2 @min-[260px]:h-2 @min-[260px]:w-2/3" />
      <span className="mt-1.5 hidden h-0.5 w-[26px] shrink-0 rounded-full bg-violet-400 @min-[260px]:block" />
      <div className="mt-1 hidden h-1 w-full shrink-0 rounded-full bg-gray-300 @min-[185px]:block @min-[260px]:mt-1.5 @min-[260px]:h-[5px] @min-[260px]:w-5/6" />
      <span className="mt-auto flex h-[9px] w-fit shrink-0 items-center gap-1 rounded-[3px] bg-gray-800 px-1.5 text-white @min-[120px]:h-[17px] @min-[120px]:rounded @min-[120px]:px-2 @min-[260px]:h-5 @min-[260px]:gap-1.5 @min-[260px]:rounded-[4px] @min-[260px]:px-2.5">
        <span className="h-[2px] w-3 rounded-full bg-white @min-[120px]:h-[3px] @min-[120px]:w-5 @min-[260px]:h-1 @min-[260px]:w-6" />
        <ArrowRight className="size-1.5 @min-[120px]:size-2 @min-[260px]:size-2.5" />
      </span>
    </div>
  );
}
