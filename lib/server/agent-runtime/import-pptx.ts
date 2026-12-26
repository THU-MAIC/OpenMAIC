/**
 * `import_pptx` — fill an uploaded PowerPoint's slides into a stage as pages.
 *
 * This is the layout-preserving path: parse the .pptx into DSL slides and
 * write one scene per slide, appended to the pages the stage already has (or
 * inserted at `atOrder`). The stage keeps its own identity — title and
 * description come from `create_stage` and are never replaced by the PPT's.
 * The PPT is one content source among others, on equal footing with
 * `generate_scene`; existing pages are a normal premise, not a conflict.
 * It is not extract + generate_scene, which rebuilds a new lesson
 * from extracted text.
 */
import { createHash } from 'node:crypto';

import { Type, type Static } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { stripImportedSizing, type Slide } from '@openmaic/dsl';
import type { AgentSessionMaterial } from '@openmaic/storage';

import { buildVideoManifestFromOutlines } from '@/lib/media/video-manifest';
import { importPptxLocally, type SlideMedia } from '@/lib/document/local-parser/run';
import type { AppDocumentOutline } from '@/lib/document-store/persistence-types';
import { MATERIAL_DOCUMENT_UPLOAD_LIMIT } from '@/lib/server/materials/upload-limits';
import {
  AssetStorageFullError,
  storeGeneratedAssetOrThrow,
} from '@/lib/server/store-generated-asset';
import type { Action, SpeechAction } from '@/lib/types/action';
import type { SceneOutline } from '@/lib/types/generation';
import type { Scene, SlideContent, Stage } from '@/lib/types/stage';
import { stripTags } from './course-edit/apply';
import { shiftCourseOrders } from './course-edit/tools';
import type { CourseDocument, CourseToolDeps } from './course-tools';
import { changeDocument } from './document-writes';
import { MEDIA_TOOL_ERROR_REASONS } from './media-tool-result';
import { runStageMutation } from './mutation-fence';
import { isPptxMaterial } from './pptx-mime';
import { COURSE_STAGE_ID_DESCRIPTION } from './course-stage';
import {
  resolveRawMaterial,
  sessionRowRawLookup,
  type RawMaterialHandle,
} from './material-resolver';
import { getSessionMaterial, resolveSessionMaterialRawAsset } from './session-materials';

export { isPptxMaterial, PPTX_MIME } from './pptx-mime';

export const IMPORT_PPTX_TOOL_NAME = 'import_pptx';
export const IMPORT_PPTX_REQUIREMENT_PREFIX = 'import_pptx:';
export const MAX_IMPORT_SLIDES = 80;

/** Next-step hint after import. Inspection and repair come before TTS. */
export const AFTER_IMPORT_NEXT_STEP =
  'Next: set_roster if the classroom has no roster; inspect every imported page with list_scenes, read_stage, and render_scene_preview when that tool is registered; load the pro-editing skill to fix visual bad cases; understand the course; then patch_stage the actions when needed; then generate_tts. Do not patch actions or generate_tts before inspection.';

export const AFTER_IMPORT_NEXT_STEP_NO_TTS =
  'Next: set_roster if the classroom has no roster; inspect every imported page with list_scenes, read_stage, and render_scene_preview when that tool is registered; load the pro-editing skill to fix visual bad cases; understand the course; then patch_stage the actions when needed. Do not patch actions before inspection.';

export function afterImportNextStep(hasTts = true): string {
  return hasTts ? AFTER_IMPORT_NEXT_STEP : AFTER_IMPORT_NEXT_STEP_NO_TTS;
}

const ImportParams = Type.Object({
  stageId: Type.String({ description: COURSE_STAGE_ID_DESCRIPTION }),
  materialId: Type.String({
    description: 'The source mat_ id of an uploaded .pptx, from list_materials.',
  }),
  atOrder: Type.Optional(
    Type.Integer({
      minimum: 1,
      description:
        'Insert the imported slides at this 1-based page position instead of appending after the last page; pages at this order and beyond shift back (same semantics as edit_deck insert / duplicate_scene). Default: append after the last page.',
    }),
  ),
});

export interface ImportPptxToolDeps extends CourseToolDeps {
  /** Resolve a material id of the session; defaults to the shared resolver. */
  resolveMaterial?: (sessionId: string, materialId: string) => Promise<RawMaterialHandle | null>;
  /** Session-row seams, kept for the tests written against them. */
  getMaterial?: (sessionId: string, materialId: string) => Promise<AgentSessionMaterial | null>;
  readMaterialBytes?: (
    record: AgentSessionMaterial,
  ) => Promise<{ bytes: Buffer; mime: string } | null>;
  parsePptx?: typeof importPptxLocally;
}

/**
 * The import idempotency key for one material. It is stored as the outline
 * `requirement` and doubles as the key of the per-stage `pptxImports` receipts.
 *
 * The key rides the material's CONTENT digest (sha256) rather than its material
 * id, so a retry of the same PowerPoint — even re-uploaded as a new mat_ id —
 * reports the pages it already imported instead of appending a second copy.
 * Falls back to the material id when the digest is absent.
 */
export function importRequirementFor(material: { id: string; sha256?: string | null }): string {
  const digest = material.sha256?.trim();
  return digest
    ? `${IMPORT_PPTX_REQUIREMENT_PREFIX}sha256:${digest}`
    : `${IMPORT_PPTX_REQUIREMENT_PREFIX}${material.id}`;
}

export function titleFromSlide(slide: Slide, index: number): string {
  for (const element of slide.elements ?? []) {
    const rec = element as {
      type?: string;
      content?: string;
      text?: { content?: string };
    };
    let text = '';
    if (rec.type === 'text') text = stripTags(rec.content ?? '');
    else if (rec.type === 'shape') text = stripTags(rec.text?.content ?? '');
    if (text) return text.slice(0, 80);
  }
  const notes = slide.script?.replace(/\s+/g, ' ').trim();
  if (notes) return notes.slice(0, 80);
  return `Slide ${index + 1}`;
}

function pageIdFor(seq: number): string {
  return `p${seq}`;
}

/** The `p<seq>` page-seq of an outline/scene id, or 0 when it is not one. */
function pageSeqOf(id: string | undefined): number {
  const match = id?.match(/^p(\d+)$/);
  return match ? Number(match[1]) : 0;
}

function sceneIdFor(outlineId: string, order: number): string {
  const raw = outlineId.replace(/[^\w-]/g, '');
  return `scene-${raw || `o${order}`}`;
}

function speechFromNotes(sceneId: string, notes: string | undefined): Action[] {
  const text = notes?.replace(/\s+/g, ' ').trim();
  if (!text) return [];
  return [
    {
      id: `speech-${sceneId}`,
      type: 'speech',
      text,
    } satisfies SpeechAction,
  ];
}

export function slidesToScenes(
  slides: Slide[],
  stageId: string,
  options: { firstOrder?: number; firstPageSeq?: number } = {},
): { scenes: Scene[]; outlines: SceneOutline[] } {
  // firstOrder is the order of the first imported scene (1 for a fresh stage,
  // max+1 for an append, atOrder for an insertion). firstPageSeq is the first
  // page id in the stage-wide sequence (`p<seq>`): it stays unique across the
  // whole document even when an insertion puts the imported pages between
  // existing ones, so scene/outline ids never collide after a shift.
  const firstOrder = options.firstOrder ?? 1;
  const firstPageSeq = options.firstPageSeq ?? firstOrder;
  const scenes: Scene[] = [];
  const outlines: SceneOutline[] = [];
  slides.forEach((slide, index) => {
    const order = firstOrder + index;
    const pageSeq = firstPageSeq + index;
    const outlineId = pageIdFor(pageSeq);
    const sceneId = sceneIdFor(outlineId, order);
    const title = titleFromSlide(slide, index);
    const canvas: Slide = {
      ...slide,
      elements: slide.elements.map(stripImportedSizing),
      id: slide.id || `slide-${outlineId}`,
    };
    const content: SlideContent = { type: 'slide', canvas };
    scenes.push({
      id: sceneId,
      stageId,
      order,
      title,
      type: 'slide',
      outlineId,
      content,
      actions: speechFromNotes(sceneId, slide.script),
    } as Scene);
    outlines.push({
      id: outlineId,
      order,
      title,
      type: 'slide',
      description: title,
      keyPoints: [],
    });
  });
  return { scenes, outlines };
}

/** A .pptx is an OOXML package: a ZIP archive, whose local file header starts `PK\x03\x04`. */
function isZipArchive(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

/** Rounded so that a file just over the limit does not read as at it. */
function megabytes(bytes: number): string {
  return String(Math.ceil((bytes / 1024 / 1024) * 10) / 10);
}

function toolResult(text: string, details: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('aborted');
}

export function buildImportPptxTool(
  deps: ImportPptxToolDeps,
): AgentTool<typeof ImportParams, unknown> {
  // A linked library source or a session copy, read the same way (RFC #1716 §4).
  const getMaterial =
    deps.resolveMaterial ??
    (deps.getMaterial || deps.readMaterialBytes
      ? sessionRowRawLookup(
          deps.getMaterial ?? getSessionMaterial,
          deps.readMaterialBytes ??
            (async (record: AgentSessionMaterial) => {
              if (!record.rawAssetId) return null;
              return resolveSessionMaterialRawAsset(record.sessionId, record.rawAssetId);
            }),
        )
      : resolveRawMaterial);
  const parsePptx = deps.parsePptx ?? importPptxLocally;
  // Pending until the document below names it, like every asset a tool stores.
  const storeMedia = async (stageId: string, media: SlideMedia) => {
    if (!deps.ownerId) throw new Error('No owner is bound to this run');
    return storeGeneratedAssetOrThrow({ ownerId: deps.ownerId, stageId, ...media });
  };
  const hasTts = deps.capabilities ? deps.capabilities.isAvailable('tts') : true;
  const nextStepText = afterImportNextStep(hasTts);

  return {
    name: IMPORT_PPTX_TOOL_NAME,
    label: 'Import PowerPoint',
    description:
      'Import slides from an uploaded .pptx INTO the given stage as appended pages, keeping layout. The stage keeps its own title and existing pages. Call once with the source mat_ id from list_materials, after create_stage. Do NOT extract_material and rebuild the pages for a layout-preserving import. Safe to retry for the same material: a retry reports the pages it already imported instead of appending again.',
    parameters: ImportParams,
    async execute(_id, params: Static<typeof ImportParams>, signal) {
      throwIfAborted(signal ?? deps.abortSignal);
      const stageId = params.stageId;
      throwIfAborted(signal ?? deps.abortSignal);
      const sessionId = deps.sessionId;
      if (!sessionId) {
        return toolResult(
          'No agent session is bound to this run; cannot read uploaded materials.',
          {},
          true,
        );
      }

      const record = await getMaterial(sessionId, params.materialId);
      if (!record) {
        return toolResult(
          `Material ${params.materialId} was not found in this session. Call list_materials and use a source mat_ id.`,
          { status: 'not_found', materialId: params.materialId },
          true,
        );
      }
      if (record.kind !== 'source') {
        return toolResult(
          `Material ${record.id} is a ${record.kind} derivative, not the uploaded .pptx. Pass the source mat_ id.`,
          { status: 'not_source', materialId: record.id, kind: record.kind },
          true,
        );
      }

      throwIfAborted(signal ?? deps.abortSignal);
      // The session material row carries no mime or content digest: both come
      // from the registry bytes, so the pptx gate and the idempotency key are
      // resolved from the raw asset in one read.
      const raw = await record.read();
      // Bytes that cannot be read (gone, or no longer matching their recorded
      // digest) say nothing about the file's type: report them as such, so the
      // model does not tell the user their PowerPoint is not one.
      if (!raw) {
        return toolResult(
          `The bytes of "${record.title ?? record.id}" are unavailable right now, so it cannot be imported. Ask the user to upload the file again if this persists.`,
          { status: 'unavailable', materialId: record.id },
          true,
        );
      }
      if (!isPptxMaterial({ mime: raw.mime, originalName: record.title })) {
        return toolResult(
          `Material "${record.title ?? record.id}" is not a .pptx (mime ${raw.mime}). import_pptx only accepts PowerPoint files.`,
          { status: 'unsupported_type', materialId: record.id, mime: raw.mime },
          true,
        );
      }

      const byteLength = raw.bytes.byteLength;
      if (byteLength > MATERIAL_DOCUMENT_UPLOAD_LIMIT) {
        return toolResult(
          `This PowerPoint (${record.title ?? record.id}) is too large to import (${megabytes(byteLength)} MB; the maximum is ${megabytes(MATERIAL_DOCUMENT_UPLOAD_LIMIT)} MB). Ask the user to compress or split the file and upload again.`,
          {
            status: 'too_large',
            materialId: record.id,
            bytes: byteLength,
            maxBytes: MATERIAL_DOCUMENT_UPLOAD_LIMIT,
          },
          true,
        );
      }

      const digest = createHash('sha256').update(raw.bytes).digest('hex');
      const requirement = importRequirementFor({ id: record.id, sha256: digest });
      const legacyRequirement = `${IMPORT_PPTX_REQUIREMENT_PREFIX}${record.id}`;
      const doc = await deps.store.loadDocument(stageId);
      if (!doc) {
        return toolResult(
          `No stage document exists at ${stageId}. import_pptx fills pages INTO an existing stage — call create_stage first, then import_pptx with the stageId create_stage returned.`,
          { status: 'no-document', stageId },
          true,
        );
      }
      throwIfAborted(signal ?? deps.abortSignal);
      const existingOutline = doc.outline as AppDocumentOutline | undefined;
      const existingScenes = [...(doc.scenes ?? [])].sort((a, b) => a.order - b.order);

      // Idempotent retry: a material that already imported into this stage
      // must not append a second copy. The receipt lives in the outline's
      // `pptxImports` map, keyed by the same import key as `requirement`.
      // Documents written by a pre-append importer carry only `requirement`
      // (`import_pptx:<materialId>`) and no receipts — treat those as one
      // legacy import covering the whole stage, so a retry on such a document
      // is still a report, never a duplicate append.
      //
      // The legacy material-id key is ALSO consulted once the map exists: a
      // receipt migrated from a pre-append document keeps its old
      // `import_pptx:<materialId>` key even when the material now has a
      // sha256 — the current record resolves to `import_pptx:sha256:<digest>`,
      // which would miss the migrated entry and re-append.
      const receipt =
        existingOutline?.pptxImports?.[requirement] ??
        existingOutline?.pptxImports?.[legacyRequirement];
      const legacyReceipt =
        !existingOutline?.pptxImports && existingOutline?.requirement === legacyRequirement
          ? existingScenes.map((scene) => scene.id)
          : undefined;
      const receiptSceneIds = receipt?.sceneIds ?? legacyReceipt;
      if (receiptSceneIds) {
        const live = existingScenes.filter((scene) => receiptSceneIds.includes(scene.id));
        if (live.length > 0) {
          return toolResult(
            [
              `This PowerPoint (${record.title ?? record.id}) was already imported into stage "${doc.stage?.name ?? stageId}" — nothing was appended, the pages are unchanged:`,
              live.map((scene) => `${scene.order}. ${scene.title}`).join(' | '),
              receiptSceneIds.length !== live.length
                ? `${receiptSceneIds.length - live.length} of the imported page(s) have since been deleted.`
                : '',
              `To import this file again on purpose, delete those pages first (edit_deck op=delete), then call import_pptx again. ${nextStepText}`,
            ]
              .filter(Boolean)
              .join(' '),
            {
              reused: true,
              pages: live.length,
              materialId: record.id,
              ...(digest ? { materialSha256: digest } : {}),
              pageOrders: live.map((scene) => scene.order),
              stageId,
            },
          );
        }
        // Every page of the earlier import was deleted: nothing would be
        // duplicated, so the retry is a genuine fresh import into the stage.
      }

      throwIfAborted(signal ?? deps.abortSignal);
      let imported: Slide[];
      let sourceSlideCount: number;
      try {
        ({ slides: imported, pageCount: sourceSlideCount } = await parsePptx(raw.bytes, {
          maxSlides: MAX_IMPORT_SLIDES,
          storeMedia: (media) => storeMedia(stageId, media),
          signal: signal ?? deps.abortSignal,
        }));
      } catch (error) {
        throwIfAborted(signal ?? deps.abortSignal);
        if (error instanceof AssetStorageFullError) {
          return toolResult(
            'The PowerPoint was not imported: asset storage is full, so its pictures and videos could not be stored. No page was added. Ask the operator to raise the asset storage limit or free space, then try again.',
            {
              status: 'storage_full',
              reason: MEDIA_TOOL_ERROR_REASONS.storageFull,
              materialId: record.id,
            },
            true,
          );
        }
        const message = error instanceof Error ? error.message : String(error);
        // A parser fault on a file that is not even a ZIP archive says nothing
        // useful by itself; the likely cause is a legacy binary .ppt under a
        // .pptx name, which only the user can convert.
        if (!isZipArchive(raw.bytes)) {
          return toolResult(
            `Failed to parse the PowerPoint: ${message}. The file is not a .pptx package (a .pptx is a ZIP archive and this is not one); it may be a legacy .ppt (PowerPoint 97-2003) file or another format renamed. Ask the user to open it in PowerPoint or a compatible editor, save it as .pptx, and upload that file.`,
            { status: 'parse_failed', reason: 'not_zip_package', materialId: record.id },
            true,
          );
        }
        return toolResult(
          `Failed to parse the PowerPoint: ${message}`,
          { status: 'parse_failed', materialId: record.id },
          true,
        );
      }
      throwIfAborted(signal ?? deps.abortSignal);

      if (!imported.length) {
        return toolResult(
          'The PowerPoint parsed but contained no slides.',
          { status: 'empty', materialId: record.id },
          true,
        );
      }

      const truncated = sourceSlideCount > imported.length;
      const withImportedPages = (latest: CourseDocument) => {
        const existingOutline = latest.outline as AppDocumentOutline | undefined;
        const existingScenes = [...(latest.scenes ?? [])].sort((a, b) => a.order - b.order);
        // Append numbering starts at the current MAX order + 1 (never at the
        // scene count: orders may be gapped), and atOrder is clamped into
        // [1, maxOrder + 1] — the same shift semantics as edit_deck insert /
        // duplicate_scene, with maxOrder + 1 as the append position.
        const maxOrder = existingScenes.reduce((max, scene) => Math.max(max, scene.order), 0);
        // Outline ids run on the stage-wide `p<seq>` sequence, past every seq
        // already used by scenes or outline entries, so they stay unique even
        // when the insertion lands mid-deck or orders are gapped.
        const firstPageSeq =
          Math.max(
            ...existingScenes.map((scene) => pageSeqOf(scene.outlineId)),
            ...(existingOutline?.outlines ?? []).map((outline) => pageSeqOf(String(outline.id))),
            0,
          ) + 1;
        const at =
          params.atOrder == null
            ? maxOrder + 1
            : Math.max(1, Math.min(params.atOrder, maxOrder + 1));
        const { scenes, outlines } = slidesToScenes(imported, stageId, {
          firstOrder: at,
          firstPageSeq,
        });
        const now = Date.now();
        // The stage keeps its identity: create_stage owns the title and
        // description, and the PPT never touches them. Only the timestamps and
        // the (possibly extended) video manifest move here — same shape the
        // other agent-path writers use (set_roster spreads the stage).
        const stage: Stage = {
          ...latest.stage,
          id: stageId,
          videoManifest: {
            ...(latest.stage?.videoManifest ?? {}),
            ...buildVideoManifestFromOutlines(outlines),
          },
          createdAt: latest.stage?.createdAt ?? now,
          updatedAt: now,
        };

        // Shared shift: existing scenes AND snapshot outline entries at order >=
        // at move back by the imported span, so the imported pages never land on
        // an occupied plan slot and the shifted pages keep their briefs.
        const shifted = shiftCourseOrders(existingScenes, existingOutline, at, imported.length);
        const nextScenes = [...shifted.scenes, ...scenes].sort((a, b) => a.order - b.order);

        // First write of a `pptxImports` map onto a legacy document must MIGRATE
        // the legacy receipt, not discard it: pre-append importer documents
        // recorded "material A is imported" only as `requirement =
        // import_pptx:<A>`, and the outline below overwrites `requirement` with
        // the CURRENT material's key. Importing B onto such a document and then
        // retrying A used to look like a fresh import and append duplicate pages.
        // Seed A's receipt from the pre-import scenes — the same whole-stage
        // semantics the legacy read path above gives that document.
        const migratedImports: Record<string, { sceneIds: string[]; importedAt: number }> = {};
        if (
          !existingOutline?.pptxImports &&
          typeof existingOutline?.requirement === 'string' &&
          existingOutline.requirement.startsWith(IMPORT_PPTX_REQUIREMENT_PREFIX) &&
          existingOutline.requirement !== requirement
        ) {
          migratedImports[existingOutline.requirement] = {
            sceneIds: existingScenes.map((scene) => scene.id),
            importedAt: existingOutline.createdAt ?? now,
          };
        }

        const document: CourseDocument = {
          stage,
          scenes: nextScenes,
          outline: {
            // Append, never overwrite: the imported outline entries join the
            // stage's existing plan (sorted by order so read_stage_outline and
            // /outline list pages in order). The stage's earlier entries stay
            // untouched — outline is a snapshot, not a gate.
            outlines: [...(shifted.outline?.outlines ?? []), ...outlines].sort(
              (a, b) => a.order - b.order,
            ),
            requirement,
            generationComplete: true,
            producer: 'server-job',
            ...(deps.sessionId ? { producerRef: deps.sessionId } : {}),
            createdAt: existingOutline?.createdAt ?? now,
            updatedAt: now,
            pptxImports: {
              ...migratedImports,
              ...(existingOutline?.pptxImports ?? {}),
              [requirement]: { sceneIds: scenes.map((scene) => scene.id), importedAt: now },
            },
          } satisfies AppDocumentOutline,
        };
        return { at, scenes, outlines, stage, document };
      };
      // The pages join the course as it is now: parsing and storing the media
      // took a while, and what the user saved meanwhile stays.
      let added: ReturnType<typeof withImportedPages> | undefined;
      const written = await runStageMutation(signal, () =>
        changeDocument(deps.store, stageId, (latest) => {
          added = withImportedPages(latest);
          return added.document;
        }),
      );
      if (!written || !added) {
        return toolResult(
          `Stage ${stageId} was deleted while the PowerPoint was read. No page was added.`,
          { status: 'no-document', stageId },
          true,
        );
      }
      const { at, scenes, outlines, stage } = added;
      const previousRoster = stage.generatedAgentConfigs;

      const notesPages = scenes.filter((scene) =>
        (scene.actions ?? []).some((action) => action.type === 'speech'),
      ).length;
      deps.onCheckpoint({
        tool: IMPORT_PPTX_TOOL_NAME,
        stageId,
        detail: `imported ${scenes.length} slides from ${record.title ?? record.id} at orders ${at}..${at + scenes.length - 1}`,
      });

      const pageList = outlines.map((outline) => `${outline.order}. ${outline.title}`).join(' | ');
      return toolResult(
        [
          `Imported ${scenes.length} page(s) from "${record.title ?? record.id}" into stage "${stage.name}" at orders ${at}${scenes.length > 1 ? `–${at + scenes.length - 1}` : ''}: ${pageList}.`,
          truncated
            ? `Only the first ${MAX_IMPORT_SLIDES} slides were imported; the file had ${sourceSlideCount}.`
            : '',
          notesPages
            ? `${notesPages} page(s) received narration from speaker notes.`
            : 'No speaker notes were found; pages have no narration yet.',
          previousRoster?.length
            ? `A classroom roster already exists. ${nextStepText}`
            : nextStepText,
        ]
          .filter(Boolean)
          .join(' '),
        {
          stageId,
          courseTitle: stage.name,
          materialId: record.id,
          ...(digest ? { materialSha256: digest } : {}),
          pages: scenes.length,
          truncated,
          sourceSlideCount,
          notesPages,
          firstOrder: at,
          pageOrders: scenes.map((scene) => scene.order),
        },
      );
    },
  };
}
