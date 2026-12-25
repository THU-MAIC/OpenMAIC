'use client';

import { useEffect, useState } from 'react';
import type { CustomRendererProps } from 'streamdown';
import { useI18n } from '@/lib/hooks/use-i18n';
import { diagramDescription, isLessonDiagram } from '@/lib/pbl/v3/lesson-diagram';

export function LessonDiagram({ code, isIncomplete }: CustomRendererProps) {
  const { t } = useI18n();
  const description = diagramDescription(code);
  const [result, setResult] = useState<{ code: string; src: string | null }>();
  const supported = isLessonDiagram(code);
  useEffect(() => {
    if (isIncomplete || !supported) return;
    let current = true;
    void import('./render-lesson-diagram')
      .then(({ renderLessonDiagram }) => (current ? renderLessonDiagram(code) : null))
      .then((src) => {
        if (current) setResult({ code, src });
      })
      .catch(() => {
        if (current) setResult({ code, src: null });
      });
    return () => {
      current = false;
    };
  }, [code, supported, isIncomplete]);

  const current = result?.code === code ? result : undefined;
  const busy = isIncomplete || (supported && !current);
  const label = description || t('pblV3.diagramUnavailable');
  return (
    <figure data-pbl-diagram="" aria-busy={busy} className="my-2 min-w-0 max-w-full">
      {!isIncomplete && current?.src ? (
        // The SVG is generated locally and displayed as a passive image.
        <img
          className="block h-auto max-w-full rounded bg-white p-2"
          src={current.src}
          onError={() => setResult({ code, src: null })}
          alt={description || t('generation.widgetDiagram')}
        />
      ) : (
        <figcaption className="text-sm text-muted-foreground">
          {busy && !description ? t('common.loading') : label}
        </figcaption>
      )}
    </figure>
  );
}
