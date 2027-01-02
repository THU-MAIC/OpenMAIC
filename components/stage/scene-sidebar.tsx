'use client';

import { useState, useRef } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { SceneThumbnailContent } from '@/components/stage/scene-thumbnail-content';
import { useStageStore, useCanvasStore } from '@/lib/store';
import { useSettingsStore } from '@/lib/store/settings';
import { useI18n } from '@/lib/hooks/use-i18n';
import { useNearViewport } from '@/lib/hooks/use-near-viewport';
import type { SceneThumbnailProps } from '@/components/stage/scene-thumbnails/types';
import { PENDING_SCENE_ID } from '@/lib/store/stage';
import { PageRail } from './page-rail';

interface SceneSidebarProps {
  readonly collapsed: boolean;
  readonly onCollapseChange: (collapsed: boolean) => void;
  readonly onSceneSelect?: (sceneId: string) => void;
  readonly onRetryOutline?: (outlineId: string) => Promise<void>;
  /** What the failed page says, in place of "failed". */
  readonly failureMessage?: string;
}

export function SceneSidebar({
  collapsed,
  onCollapseChange,
  onSceneSelect,
  onRetryOutline,
  failureMessage,
}: SceneSidebarProps) {
  const { t } = useI18n();
  const { scenes, currentSceneId, setCurrentSceneId, generatingOutlines, generationStatus } =
    useStageStore();
  const failedOutlines = useStageStore.use.failedOutlines();
  const generationInterrupted = useStageStore.use.generationInterrupted();
  const viewportSize = useCanvasStore.use.viewportSize();
  const viewportRatio = useCanvasStore.use.viewportRatio();

  const [retryingOutlineId, setRetryingOutlineId] = useState<string | null>(null);

  const handleRetryOutline = async (outlineId: string) => {
    if (!onRetryOutline) return;
    setRetryingOutlineId(outlineId);
    try {
      await onRetryOutline(outlineId);
    } finally {
      setRetryingOutlineId(null);
    }
  };

  const sidebarWidth = useSettingsStore((state) => state.sidebarWidth);

  return (
    <PageRail collapsed={collapsed} onCollapseChange={onCollapseChange}>
      {/* Scenes List */}
      <div
        data-testid="scene-list"
        className="flex-1 overflow-y-auto overflow-x-hidden p-2 space-y-2 scrollbar-hide pt-1"
      >
        {scenes.map((scene, index) => {
          const isActive = currentSceneId === scene.id;
          const isSlide = scene.type === 'slide';

          return (
            <div
              key={scene.id}
              data-testid="scene-item"
              data-active={isActive}
              onClick={() => {
                if (onSceneSelect) {
                  onSceneSelect(scene.id);
                } else {
                  setCurrentSceneId(scene.id);
                }
              }}
              className={cn(
                'group relative rounded-lg transition-all duration-200 cursor-pointer flex flex-col gap-1 p-1.5',
                isActive
                  ? 'bg-purple-50 dark:bg-purple-900/20 ring-1 ring-purple-200 dark:ring-purple-700'
                  : 'hover:bg-gray-50/80 dark:hover:bg-gray-800/50',
              )}
            >
              {/* Scene Header */}
              <div className="flex justify-between items-center px-2 pt-0.5">
                <div className="flex items-center gap-2 max-w-full">
                  <span
                    className={cn(
                      'text-[10px] font-black w-4 h-4 rounded-full flex items-center justify-center shrink-0',
                      isActive
                        ? 'bg-purple-600 dark:bg-purple-500 text-white shadow-sm shadow-purple-500/30'
                        : 'bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400',
                    )}
                  >
                    {index + 1}
                  </span>
                  <span
                    data-testid="scene-title"
                    className={cn(
                      'text-xs font-bold truncate transition-colors',
                      isActive
                        ? 'text-purple-700 dark:text-purple-300'
                        : 'text-gray-600 dark:text-gray-300 group-hover:text-gray-900 dark:group-hover:text-gray-100',
                    )}
                  >
                    {scene.title}
                  </span>
                </div>
              </div>

              {/* Thumbnail */}
              <div className="relative aspect-video w-full rounded overflow-hidden bg-gray-100 dark:bg-gray-800 ring-1 ring-black/5 dark:ring-white/5">
                <div className="absolute inset-0 flex items-center justify-center">
                  <LazySceneThumbnail
                    scene={scene}
                    // The tile's width: what an interactive page's iframe is scaled into.
                    size={Math.max(100, sidebarWidth - 28)}
                    viewportSize={viewportSize}
                    viewportRatio={viewportRatio}
                  />

                  {isSlide && (
                    <div
                      className={cn(
                        'absolute inset-0 bg-purple-500/0 transition-colors',
                        isActive
                          ? 'bg-purple-500/0'
                          : 'group-hover:bg-black/5 dark:group-hover:bg-white/5',
                      )}
                    />
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {/* Single placeholder for the next generating page (clickable) */}
        {generatingOutlines.length > 0 &&
          (() => {
            const outline = generatingOutlines[0];
            const isFailed =
              generationInterrupted || failedOutlines.some((f) => f.id === outline.id);
            const isRetrying = retryingOutlineId === outline.id;
            const isPaused = generationStatus === 'paused';
            const isActive = currentSceneId === PENDING_SCENE_ID;

            return (
              <div
                key={`generating-${outline.id}`}
                onClick={() => {
                  if (isFailed) return;
                  if (onSceneSelect) {
                    onSceneSelect(PENDING_SCENE_ID);
                  } else {
                    setCurrentSceneId(PENDING_SCENE_ID);
                  }
                }}
                className={cn(
                  'group relative rounded-lg flex flex-col gap-1 p-1.5 transition-all duration-200',
                  isFailed
                    ? 'opacity-100 cursor-default'
                    : 'cursor-pointer hover:bg-gray-50/80 dark:hover:bg-gray-800/50',
                  !isFailed && !isActive && 'opacity-60',
                  isActive &&
                    !isFailed &&
                    'bg-purple-50 dark:bg-purple-900/20 ring-1 ring-purple-200 dark:ring-purple-700 opacity-100',
                )}
              >
                {/* Scene Header */}
                <div className="flex justify-between items-center px-2 pt-0.5">
                  <div className="flex items-center gap-2 max-w-full">
                    <span
                      className={cn(
                        'text-[10px] font-black w-4 h-4 rounded-full flex items-center justify-center shrink-0',
                        isActive && !isFailed
                          ? 'bg-purple-600 dark:bg-purple-500 text-white shadow-sm shadow-purple-500/30'
                          : 'bg-gray-100 dark:bg-gray-700 text-gray-400 dark:text-gray-500',
                      )}
                    >
                      {scenes.length + 1}
                    </span>
                    <span
                      className={cn(
                        'text-xs font-bold truncate transition-colors',
                        isActive && !isFailed
                          ? 'text-purple-700 dark:text-purple-300'
                          : isFailed
                            ? 'text-gray-700 dark:text-gray-200'
                            : 'text-gray-400 dark:text-gray-500',
                      )}
                    >
                      {outline.title}
                    </span>
                  </div>
                </div>

                {/* Skeleton Thumbnail */}
                <div
                  className={cn(
                    'relative aspect-video w-full rounded overflow-hidden ring-1',
                    isFailed
                      ? 'bg-red-50/30 dark:bg-red-950/10 ring-red-100 dark:ring-red-900/20'
                      : 'bg-gray-100 dark:bg-gray-800 ring-black/5 dark:ring-white/5',
                  )}
                >
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5">
                    {isFailed ? (
                      <div className="flex items-center gap-1 px-2 text-xs font-medium text-red-500/90 dark:text-red-400">
                        {onRetryOutline && !generationInterrupted ? (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRetryOutline(outline.id);
                            }}
                            disabled={isRetrying}
                            className="p-1 -ml-1 rounded-md hover:bg-red-100 dark:hover:bg-red-900/40 transition-colors active:scale-95 disabled:opacity-50 disabled:active:scale-100"
                            title={t('generation.retryScene')}
                          >
                            <RefreshCw
                              className={cn('w-3.5 h-3.5', isRetrying && 'animate-spin')}
                            />
                          </button>
                        ) : (
                          <AlertCircle className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {isRetrying
                            ? t('generation.retryingScene')
                            : generationInterrupted
                              ? t('stage.generationInterrupted')
                              : (failureMessage ?? t('stage.generationFailed'))}
                        </span>
                      </div>
                    ) : (
                      <>
                        <div
                          className={cn(
                            'h-2 w-3/5 bg-gray-200 dark:bg-gray-700 rounded',
                            !isPaused && 'animate-pulse',
                          )}
                        />
                        <div
                          className={cn(
                            'h-1.5 w-2/5 bg-gray-200 dark:bg-gray-700 rounded',
                            !isPaused && 'animate-pulse',
                          )}
                        />
                        <span className="text-[9px] font-medium text-gray-400 dark:text-gray-500 mt-0.5">
                          {isPaused ? t('stage.paused') : t('stage.generating')}
                        </span>
                      </>
                    )}
                  </div>
                  {!isFailed && !isPaused && (
                    <div className="absolute inset-0 -translate-x-full animate-[shimmer_2s_infinite] bg-gradient-to-r from-transparent via-white/40 dark:via-white/10 to-transparent" />
                  )}
                </div>
              </div>
            );
          })()}
      </div>
    </PageRail>
  );
}

/**
 * Viewport-gated scene thumbnail for the playback sidebar. Scenes far outside
 * the viewport render their still placeholder instead of what their type draws
 * live — a full SlideCanvas, an interactive page's iframe — which also spares
 * every off-screen video element its `preload="metadata"` fetch when the
 * classroom opens. The placeholder keeps the same box size, so gating never
 * shifts layout.
 *
 * A tile pictures its scene — a quiz its first question, a project its title —
 * the way a slide's tile shows the slide: what a course's cover shows too.
 */
function LazySceneThumbnail({ scene, ...frame }: SceneThumbnailProps) {
  const ref = useRef<HTMLDivElement>(null);
  const visible = useNearViewport(ref);
  return (
    <div ref={ref} className="flex h-full w-full items-center justify-center">
      <SceneThumbnailContent scene={scene} visible={visible} {...frame} />
    </div>
  );
}
