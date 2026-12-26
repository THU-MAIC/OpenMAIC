'use client';

import { useMemo } from 'react';
import { useMobileLayout } from '@/lib/adaptive/adaptive-provider';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { PPTElementLink } from '@openmaic/dsl';
import type { Scene, StageMode } from '@/lib/types/stage';
import { SlideEditor as SlideRenderer } from '../slide-renderer/Editor';
import { QuizView } from '../scene-renderers/quiz-view';
import { InteractiveRenderer } from '../scene-renderers/interactive-renderer';
import { PBLRenderer } from '../scene-renderers/pbl-renderer';

interface SceneRendererProps {
  readonly scene: Scene;
  readonly mode: StageMode;
  readonly onLinkClick?: (link: PPTElementLink) => void;
}

/**
 * Playback scene dispatcher. In Pro (edit) mode, Stage renders EditShell
 * directly as a top-level takeover — SceneRenderer is only on the playback
 * path, so it does not branch on `mode === 'edit'`.
 */
export function SceneRenderer({ scene, mode, onLinkClick }: SceneRendererProps) {
  const mobile = useMobileLayout();
  const { t } = useI18n();
  const renderer = useMemo(() => {
    switch (scene.type) {
      case 'slide':
        if (scene.content.type !== 'slide') return <div>Invalid slide content</div>;
        return <SlideRenderer onLinkClick={onLinkClick} />;
      case 'quiz':
        if (scene.content.type !== 'quiz') return <div>Invalid quiz content</div>;
        return (
          <QuizView
            key={scene.id}
            questions={scene.content.questions}
            sceneId={scene.id}
            stageId={scene.stageId}
          />
        );
      case 'interactive':
        if (scene.content.type !== 'interactive') return <div>Invalid interactive content</div>;
        return <InteractiveRenderer content={scene.content} sceneId={scene.id} />;
      case 'pbl':
        if (scene.content.type !== 'pbl') return <div>Invalid PBL content</div>;
        if (mobile)
          return (
            <div
              role="note"
              className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground"
            >
              {t('mobileClassroom.pblDesktop')}
            </div>
          );
        return <PBLRenderer content={scene.content} mode={mode} sceneId={scene.id} />;
      default:
        return <div>Unknown scene type</div>;
    }
  }, [scene, mode, mobile, t, onLinkClick]);

  return <div className="w-full h-full">{renderer}</div>;
}
