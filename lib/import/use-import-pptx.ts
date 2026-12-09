'use client';

import { useState, useCallback, useRef } from 'react';
import { toast } from 'sonner';
import { useI18n } from '@/lib/hooks/use-i18n';
import { createLogger } from '@/lib/logger';
import type { Slide } from '@openmaic/dsl';
import type { ImportPptxOptions } from '@openmaic/importer';

const log = createLogger('ImportPptx');

export type PptxUpload = NonNullable<ImportPptxOptions['upload']>;

export interface UseImportPptxOptions {
  /**
   * Optional OSS uploader. When provided, every media blob (image, audio,
   * video) is uploaded and the resulting URL is written back into the slide.
   * When omitted, images stay as inline base64 and media falls back to a
   * temporary `blob:` URL (current tab only).
   */
  upload?: PptxUpload;
  /**
   * Called with the fully-converted canvas `Slide[]` after upload settles.
   * Until a caller wires this, the hook just logs the slides for inspection.
   */
  onImported?: (slides: Slide[]) => void;
}

/** Load the workspace importer's compiled entry only when a file is selected. */
export function useImportPptx(options: UseImportPptxOptions = {}) {
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { t } = useI18n();
  const { upload, onImported } = options;

  const triggerFileSelect = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;

      e.target.value = '';

      setImporting(true);
      const toastId = toast.loading(t('import.parsingPptx'));

      try {
        const { importPptx } = await import('@openmaic/importer');
        const slides = await importPptx(file, { upload });

        log.info('pptx imported', { slideCount: slides.length });

        onImported?.(slides);

        toast.success(t('import.pptxSuccess', { count: slides.length }), { id: toastId });
      } catch (error) {
        log.error('PPTX import failed:', error);
        toast.error(t('import.error.invalidPptx'), { id: toastId });
      } finally {
        setImporting(false);
      }
    },
    [t, upload, onImported],
  );

  return {
    importing,
    fileInputRef,
    triggerFileSelect,
    handleFileChange,
  };
}
