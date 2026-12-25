'use client';

/**
 * The composer's course materials: each file is uploaded as soon as it is
 * attached, then extracted by the server in the background, so Generate
 * starts a run from materials that are ready (and the preview shows no
 * analysis). A material goes uploading (with the share of its bytes sent) →
 * extracting (parsing a document, transcribing audio or video) → ready, or
 * failed with its reason (Retry uploads or extracts it again).
 *
 * Removing a material only removes this composer's selection. Successful
 * uploads remain in the knowledge base after navigation and run completion.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { nanoid } from 'nanoid';

import { buildDocumentBundle, bundleTruncation } from '@/lib/document/bundle';
import {
  courseMaterialFingerprint,
  dedupeCourseMaterialFiles,
} from '@/lib/document/course-materials';
import type { SelectedCourseMaterial } from '@/lib/types/generation';
import { extractionFailureDescription } from '@/lib/types/material-extraction-failure';
import {
  extractionOf,
  fetchMaterialSnapshot,
  parseLibraryMaterial,
} from '@/lib/workbench/material-library-client';
import { uploadMaterialFile } from '@/lib/workbench/material-upload';
import { UploadRefusedError } from '@/lib/workbench/upload-refused';
import { useFollowedMaterials } from '@/lib/workbench/use-followed-materials';
import { RuntimeApiError, type MaterialSnapshot } from '@/runtime/contract/generated/sdk';

import {
  fetchMaterialPolicy,
  formatBytes,
  materialMime,
  RunApiError,
  type MaterialPolicy,
} from './api';

export type CourseMaterialStatus = 'uploading' | 'extracting' | 'ready' | 'failed';

/**
 * A translatable message: a key with its values, or the server's own text. A
 * sentence the host has for `code` comes before both.
 */
export interface CourseMaterialMessage {
  key?: string;
  values?: Record<string, string | number>;
  text?: string;
  code?: string;
}

export interface CourseMaterialEntry extends SelectedCourseMaterial {
  status: CourseMaterialStatus;
  /** The share of the bytes sent, while uploading (0 to 1). */
  progress: number;
  /** The server's id, once uploaded. */
  materialId?: string;
  /** The MIME type the server stored it as. */
  mime?: string;
  /** Audio and video are transcribed; everything else is parsed. */
  mediaKind: 'document' | 'media';
  /** What was read from it, once it is ready. */
  content?: Pick<MaterialSnapshot, 'textChars' | 'pageCount' | 'parsedLocally'> & {
    imageCount: number;
  };
  /** Why it failed, and where: a failed upload is uploaded again on Retry. */
  failure?: CourseMaterialMessage & { stage: 'upload' | 'extraction' };
}

/** Uploads at once. */
const MAX_CONCURRENT_UPLOADS = 3;
const mediaKindOf = (mime: string) =>
  mime.startsWith('audio/') || mime.startsWith('video/') ? 'media' : 'document';

const kindOfFile = (file: File) => mediaKindOf(materialMime(file));

/** What a refused upload is told as; anything else did not get through. */
const UPLOAD_REFUSALS: Readonly<Record<number, string>> = {
  413: 'upload.fileTooLarge',
  415: 'upload.unsupportedMaterialFormat',
  429: 'upload.materialQuotaExceeded',
  507: 'upload.materialQuotaExceeded',
};

function uploadFailure(error: unknown, name: string): CourseMaterialMessage {
  if (error instanceof UploadRefusedError) {
    return { code: error.code, key: 'upload.materialUploadFailed', values: { name } };
  }
  const refusal = error instanceof RuntimeApiError ? UPLOAD_REFUSALS[error.status] : undefined;
  return { key: refusal ?? 'upload.materialUploadFailed', values: { name } };
}

function policyFailure(error: unknown): CourseMaterialMessage {
  if (error instanceof RunApiError) {
    return error.serverMessage
      ? { text: error.serverMessage }
      : { key: error.fallbackKey, values: error.fallbackValues };
  }
  return { text: error instanceof Error ? error.message : String(error) };
}

/** Why an extraction failed, in the reader's language. */
function extractionFailure(material: MaterialSnapshot): CourseMaterialMessage {
  const { reasonCode, reasonValues, errorCode: code } = extractionOf(material);
  if (!reasonCode) return { key: 'toolbar.materialFailed', ...(code ? { code } : {}) };
  const { key, values } = extractionFailureDescription(reasonCode, reasonValues);
  return {
    key: `workspace.knowledgeBase.failure.${reasonCode}.${key}`,
    values,
    ...(code ? { code } : {}),
  };
}

/** The entry as the server knows its material; `null`: it is no longer in the library. */
function fromServer(
  entry: CourseMaterialEntry,
  material: MaterialSnapshot | null,
): CourseMaterialEntry {
  if (!material) {
    const failure = { stage: 'upload', key: 'toolbar.materialUnavailable' } as const;
    return { ...entry, status: 'failed', failure };
  }
  const { id, mimeType, processing, textChars, pageCount, parsedLocally, images } = material;
  const mediaKind = mediaKindOf(mimeType);
  return {
    ...entry,
    status: processing === 'done' ? 'ready' : processing === 'failed' ? 'failed' : 'extracting',
    progress: 1,
    materialId: id,
    mime: mimeType,
    mediaKind,
    // A course is not given the frames of a video.
    content: {
      textChars,
      pageCount,
      parsedLocally,
      imageCount: mediaKind === 'media' ? 0 : images.length,
    },
    failure:
      processing === 'failed' ? { stage: 'extraction', ...extractionFailure(material) } : undefined,
  };
}

/** What a course made from these alone leaves out: the bundle the run builds of them. */
export function truncationOf(
  entries: readonly CourseMaterialEntry[],
): ReturnType<typeof bundleTruncation> {
  const bundle = buildDocumentBundle(
    entries.map(({ id, name, size, mime, content }, order) => ({
      source: { id, name, size, ...(mime ? { mimeType: mime } : {}), order },
      // Only the lengths count: the text itself stays on the server.
      text: '',
      rawTextLength: content?.textChars ?? 0,
      pageCount: content?.pageCount,
      images: [],
    })),
  );
  const totalImageCount = entries.reduce((sum, { content }) => sum + (content?.imageCount ?? 0), 0);
  return bundleTruncation({ ...bundle, totalImageCount });
}

/**
 * What the ready materials leave out together, in the order given, when it is
 * more than any one of them leaves out alone.
 */
export function combinedTruncation(
  entries: readonly CourseMaterialEntry[],
): ReturnType<typeof bundleTruncation> | null {
  const ready = entries.filter((entry) => entry.status === 'ready');
  if (ready.length < 2) return null;
  const truncated = truncationOf(ready);
  for (const alone of ready.map((entry) => truncationOf([entry]))) {
    if (alone.textChars !== undefined) delete truncated.textChars;
    if (alone.images) delete truncated.images;
  }
  return Object.keys(truncated).length > 0 ? truncated : null;
}

/** Check new files against the server's material policy; the refusal, if any. */
export function policyRefusal(
  policy: MaterialPolicy,
  current: readonly Pick<SelectedCourseMaterial, 'size'>[],
  files: readonly File[],
  locale: string,
): CourseMaterialMessage | null {
  const supported = new Set(policy.formats.map((format) => format.mime));
  if (files.some((file) => !supported.has(materialMime(file)))) {
    return { key: 'upload.unsupportedMaterialFormat' };
  }
  const tooLarge = files.find(
    (file) =>
      file.size > (kindOfFile(file) === 'media' ? policy.maxMediaBytes : policy.maxDocumentBytes),
  );
  if (tooLarge) {
    const max = kindOfFile(tooLarge) === 'media' ? policy.maxMediaBytes : policy.maxDocumentBytes;
    return {
      key: 'upload.materialTooLarge',
      values: { name: tooLarge.name, size: formatBytes(max, locale) },
    };
  }
  if (current.length + files.length > policy.maxCount) {
    return { key: 'upload.courseMaterialCountLimit', values: { n: policy.maxCount } };
  }
  const total =
    current.reduce((sum, item) => sum + item.size, 0) +
    files.reduce((sum, file) => sum + file.size, 0);
  if (total > policy.maxTotalBytes) {
    return {
      key: 'upload.courseMaterialTotalSizeLimit',
      values: { size: formatBytes(policy.maxTotalBytes, locale) },
    };
  }
  return null;
}

export interface CourseMaterials {
  materials: CourseMaterialEntry[];
  /** Attach files: checked against the server's policy, then uploaded. The refusal, if any. */
  add(files: File[]): Promise<CourseMaterialMessage | null>;
  /** Detach one from this composer and stop its unfinished upload. */
  remove(id: string): void;
  /** Upload or extract a failed one again. */
  retry(id: string): void;
  /** Whether every attached material is ready (true when there are none). */
  allReady: boolean;
  /** The server ids of the ready materials, in order. */
  readyIds(): string[];
  /**
   * Read the selected materials back from the server; false when one has
   * been explicitly deleted, which its chip then shows as removed.
   */
  verify(): Promise<boolean>;
}

export function useCourseMaterials(locale: string): CourseMaterials {
  const [materials, setMaterials] = useState<CourseMaterialEntry[]>([]);
  const latest = useRef(materials);
  latest.current = materials;
  const uploads = useRef(new Map<string, AbortController>());
  const queue = useRef<string[]>([]);
  const files = useRef(new Map<string, File>());
  const policy = useRef<Promise<MaterialPolicy> | null>(null);

  const update = useCallback(
    (id: string, change: (entry: CourseMaterialEntry) => CourseMaterialEntry) => {
      setMaterials((prev) => prev.map((entry) => (entry.id === id ? change(entry) : entry)));
    },
    [],
  );

  // Uploads run a few at a time, in attach order.
  const pump = useCallback(() => {
    while (uploads.current.size < MAX_CONCURRENT_UPLOADS && queue.current.length > 0) {
      const id = queue.current.shift()!;
      const file = files.current.get(id);
      if (!file) continue;
      const abort = new AbortController();
      uploads.current.set(id, abort);
      void uploadMaterialFile(file, {
        mimeType: materialMime(file),
        signal: abort.signal,
        onProgress: (sent) => update(id, (entry) => ({ ...entry, progress: sent })),
      })
        // One removed while its answer was on the way is not on the list any more.
        .then((material) => update(id, (entry) => fromServer(entry, material)))
        .catch((error: unknown) => {
          if (abort.signal.aborted) return;
          update(id, (entry) => ({
            ...entry,
            status: 'failed',
            failure: { stage: 'upload', ...uploadFailure(error, file.name) },
          }));
        })
        .finally(() => {
          uploads.current.delete(id);
          pump();
        });
    }
  }, [update]);

  const add = useCallback(
    async (incoming: File[]): Promise<CourseMaterialMessage | null> => {
      const fresh = dedupeCourseMaterialFiles(latest.current, incoming);
      if (fresh.length === 0) return null;
      // The chips appear at once (Generate waits for them) while the policy
      // is read; a refusal takes them away again.
      const additions: CourseMaterialEntry[] = fresh.map((file) => ({
        id: nanoid(8),
        file,
        name: file.name,
        size: file.size,
        lastModified: file.lastModified,
        type: file.type,
        order: 0,
        status: 'uploading',
        progress: 0,
        mediaKind: kindOfFile(file),
      }));
      const before = latest.current;
      const added = new Set<string>();
      setMaterials((prev) => {
        // Two attaches in one batch dedupe against the same stale list: drop
        // what the latest state already carries.
        const missing = additions.filter(
          (addition) =>
            !prev.some(
              (item) => courseMaterialFingerprint(item) === courseMaterialFingerprint(addition),
            ),
        );
        for (const addition of missing) added.add(addition.id);
        return [...prev, ...missing].map((entry, index) => ({ ...entry, order: index + 1 }));
      });
      const withdraw = () =>
        setMaterials((prev) =>
          prev
            .filter((entry) => !added.has(entry.id))
            .map((entry, index) => ({ ...entry, order: index + 1 })),
        );
      policy.current ??= fetchMaterialPolicy().catch((error) => {
        policy.current = null;
        throw error;
      });
      let refusal: CourseMaterialMessage | null;
      try {
        refusal = policyRefusal(await policy.current, before, fresh, locale);
      } catch (error) {
        withdraw();
        return policyFailure(error);
      }
      if (refusal) {
        withdraw();
        return refusal;
      }
      for (const addition of additions) {
        if (!added.has(addition.id)) continue;
        files.current.set(addition.id, addition.file);
        queue.current.push(addition.id);
      }
      pump();
      return null;
    },
    [pump, locale],
  );

  const remove = useCallback((id: string) => {
    files.current.delete(id);
    queue.current = queue.current.filter((queued) => queued !== id);
    uploads.current.get(id)?.abort();
    setMaterials((prev) =>
      prev.filter((item) => item.id !== id).map((item, index) => ({ ...item, order: index + 1 })),
    );
  }, []);

  const retry = useCallback(
    (id: string) => {
      const entry = latest.current.find((item) => item.id === id);
      if (!entry || entry.status !== 'failed') return;
      if (entry.failure?.stage === 'upload' || !entry.materialId) {
        update(id, ({ materialId: _gone, failure: _failure, ...item }) => ({
          ...item,
          status: 'uploading',
          progress: 0,
        }));
        queue.current.push(id);
        pump();
        return;
      }
      update(id, (item) => ({ ...item, status: 'extracting', failure: undefined }));
      parseLibraryMaterial(entry.materialId).catch(() =>
        update(id, (item) => ({
          ...item,
          status: 'failed',
          failure: { stage: 'extraction', key: 'toolbar.materialFailed' },
        })),
      );
    },
    [pump, update],
  );

  useFollowedMaterials(
    materials.flatMap((entry) => entry.materialId ?? []),
    (materialId, material) =>
      setMaterials((prev) =>
        prev.map((entry) =>
          entry.materialId === materialId ? fromServer(entry, material) : entry,
        ),
      ),
  );

  /** Read the materials back; false when one has gone. */
  const verify = useCallback(async (): Promise<boolean> => {
    const present = await Promise.all(
      latest.current.map(async ({ id, materialId }) => {
        if (!materialId) return true;
        const material = await fetchMaterialSnapshot(materialId);
        update(id, (entry) => fromServer(entry, material));
        return material !== null;
      }),
    );
    return present.every(Boolean);
  }, [update]);

  // Leaving the composer aborts unfinished transfers, but successful uploads
  // remain in the owner's library.
  useEffect(() => {
    const running = uploads.current;
    const abortAll = () => running.forEach((abort) => abort.abort());
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) abortAll();
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      abortAll();
    };
  }, []);

  const readyIds = useCallback(
    () =>
      [...latest.current]
        .sort((a, b) => a.order - b.order)
        .flatMap((entry) =>
          entry.status === 'ready' && entry.materialId ? [entry.materialId] : [],
        ),
    [],
  );

  const allReady = useMemo(() => materials.every((entry) => entry.status === 'ready'), [materials]);

  return {
    materials,
    add,
    remove,
    retry,
    allReady,
    readyIds,
    verify,
  };
}
