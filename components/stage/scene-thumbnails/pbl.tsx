'use client';

import { FolderKanban } from 'lucide-react';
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
 * A PBL scene's thumbnail: the project's title and description on the blue
 * surface the PBL mockup uses — a picture of the project, never the workspace
 * itself.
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
        className="hidden h-full w-full items-center gap-2 overflow-hidden bg-gradient-to-br from-blue-50 to-indigo-50 p-2 text-blue-950 @min-[150px]:flex dark:from-blue-950/30 dark:to-indigo-950/20 dark:text-blue-50"
      >
        <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-blue-100 text-blue-600 @min-[260px]:size-12 @min-[260px]:rounded-2xl dark:bg-blue-900/40 dark:text-blue-300">
          <FolderKanban className="size-4 @min-[260px]:size-6" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="line-clamp-2 text-[12px] font-semibold leading-snug text-blue-900/85 @min-[260px]:text-[13px] dark:text-blue-100/85">
            {project.title}
          </p>
          {project.description && (
            <p className="mt-0.5 line-clamp-2 text-[10px] leading-snug text-blue-900/60 @min-[260px]:text-[11px] dark:text-blue-100/60">
              {project.description}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * A project the scene does not name yet, or one where its name would not be
 * read: a kanban board with three columns.
 */
function PblMockup() {
  return (
    <div className="flex h-full w-full flex-col bg-gradient-to-br from-blue-50 to-indigo-50 p-1.5 dark:from-blue-950/30 dark:to-indigo-950/20">
      <div className="mb-1.5 flex items-center gap-1">
        <div className="h-1.5 w-1.5 rounded bg-blue-300 dark:bg-blue-600" />
        <div className="h-1 w-8 rounded-full bg-blue-200/60 dark:bg-blue-700/30" />
      </div>
      <div className="flex flex-1 gap-1 overflow-hidden">
        {[0, 1, 2].map((col) => (
          <div
            key={col}
            className="flex flex-1 flex-col gap-0.5 rounded bg-white/50 p-0.5 dark:bg-white/5"
          >
            <div
              className={cn(
                'mb-0.5 h-0.5 w-3 rounded-full',
                col === 0 ? 'bg-blue-300/70' : col === 1 ? 'bg-amber-300/70' : 'bg-green-300/70',
              )}
            />
            {Array.from({ length: col === 0 ? 3 : col === 1 ? 2 : 1 }).map((_, i) => (
              <div
                key={i}
                className="h-2 w-full rounded border border-blue-200/30 bg-blue-100/60 dark:border-blue-700/20 dark:bg-blue-800/20"
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
