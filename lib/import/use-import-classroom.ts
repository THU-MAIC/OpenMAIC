'use client';

import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { useI18n } from '@/lib/hooks/use-i18n';
import { importClassroom, resumeImports } from '@/lib/import/import-classroom';

/**
 * The file picker of a course import. The course is filed in `folderId`, the
 * folder open when the file is chosen. The library reads itself again when a
 * course was imported (`LIBRARY_CHANGED_EVENT`).
 */
export function useImportClassroom(folderId?: string) {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** The upload of this page: the import itself does not need the page. */
  const [importing, setImporting] = useState(false);

  const latest = useRef(t);
  useEffect(() => {
    latest.current = t;
  }, [t]);
  useEffect(() => resumeImports((key, options) => latest.current(key, options)), []);

  const triggerFileSelect = useCallback(() => fileInputRef.current?.click(), []);

  const handleFileChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      // The same file can be chosen again.
      event.target.value = '';
      if (!file) return;
      setImporting(true);
      try {
        await importClassroom(file, folderId, t);
      } finally {
        setImporting(false);
      }
    },
    [folderId, t],
  );

  return { importing, fileInputRef, triggerFileSelect, handleFileChange };
}
