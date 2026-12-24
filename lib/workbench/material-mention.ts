/**
 * The composer's knowledge-base picker: what `@` (and the `@` button) offer
 * besides classrooms (RFC #1716 §4).
 *
 * A pick is a SELECTION, not an attachment: it becomes one more staged
 * material pill, exactly like a finished upload, and is attached only when the
 * message is sent (`POST` with its `materialIds`). Removing the pill before
 * sending attaches nothing; opening the menu, hovering or highlighting a row
 * writes nothing anywhere.
 *
 * Offered: the owner's SOURCES, newest first, matching the typed query. A
 * source's images and keyframes are not rows of their own: attaching the
 * source reaches them. Uploads still in progress are never listed. Each row says whether this
 * conversation already has the material, or whether it is already staged
 * for this message -- staging it twice is a no-op.
 *
 * Pure, so the rules are testable without a DOM.
 */
import type {
  MaterialExtractionReasonCode,
  MaterialExtractionReasonValues,
} from '@/lib/types/material-extraction-failure';
import type { searchMaterialLibrary } from './material-library-client';
import type { WorkbenchMaterial } from './session-store';

/** How many knowledge-base rows the menu paints at once. */
export const MATERIAL_MENTION_LIMIT = 20;

type ExtractionStatus = NonNullable<WorkbenchMaterial['extractionStatus']>;

/**
 * Whether a material can be attached to a message: not when its extraction
 * failed, which the knowledge base page explains and parses again (#1880).
 * Every way of attaching one from the library follows this.
 */
export function materialAttachable(status: ExtractionStatus): boolean {
  return status !== 'failed';
}

export interface MaterialMentionCandidate {
  readonly materialId: string;
  readonly name: string;
  readonly folderName?: string;
  readonly mimeType?: string;
  readonly bytes: number;
  readonly extractionStatus: ExtractionStatus;
  readonly reasonCode?: MaterialExtractionReasonCode;
  readonly reasonValues?: MaterialExtractionReasonValues;
  /** An image no text was read from, as the library marks it. */
  readonly textless?: true;
  /** The code a host gave its own failure. */
  readonly errorCode?: string;
  /** This conversation already has it (attached by an earlier message). */
  readonly attached: boolean;
  /** Already a pill on this message: picking it again changes nothing. */
  readonly staged: boolean;
}

/** The library's materials as menu rows, those attached and staged marked. */
export function materialMentionCandidates(
  listed: Awaited<ReturnType<typeof searchMaterialLibrary>>,
  attachedIds: ReadonlySet<string>,
  stagedIds: ReadonlySet<string>,
): MaterialMentionCandidate[] {
  return listed.slice(0, MATERIAL_MENTION_LIMIT).map((material) => ({
    materialId: material.materialId,
    name: material.name,
    ...(material.folderName ? { folderName: material.folderName } : {}),
    mimeType: material.mime,
    bytes: material.bytes,
    extractionStatus: material.extraction.status,
    reasonCode: material.extraction.reasonCode,
    reasonValues: material.extraction.reasonValues,
    ...(material.extraction.textless ? { textless: true as const } : {}),
    errorCode: material.extraction.errorCode,
    attached: attachedIds.has(material.materialId),
    staged: stagedIds.has(material.materialId),
  }));
}

/** The pill a pick stages: the same shape a finished upload stages. */
export function stagedMaterialOf(candidate: MaterialMentionCandidate): WorkbenchMaterial {
  return {
    materialId: candidate.materialId,
    name: candidate.name,
    bytes: candidate.bytes,
    ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
    extractionStatus: candidate.extractionStatus,
  };
}
