import { withoutImportedSizing } from '@/lib/edit/imported-slide';
import { DSL_VERSION, migrate } from '@openmaic/dsl';

import type {
  SceneRecord,
  StageOutlinesRecord,
  StageRecord,
} from '@/lib/legacy-browser-storage/schema';

import {
  canonicalizeLegacyOutline,
  canonicalizeLegacyScene,
  canonicalizeLegacyStage,
} from './canonicalize';
import type { CourseReader } from './config';
import type { AppDocument, AppDocumentOutline } from './persistence-types';
import { getDocumentStore } from './store';
import { validateAppScene, validateAppStage } from './validators';

export interface LegacyDocumentSnapshot {
  stage: StageRecord;
  scenes: SceneRecord[];
  outline?: StageOutlinesRecord;
}

export interface LegacyDocumentStore {
  read(stageId: string): Promise<LegacyDocumentSnapshot | null>;
  listStages(): Promise<StageRecord[]>;
}

export interface DocumentAccessDeps {
  store?: Pick<CourseReader, 'loadDocument'>;
}

export interface DocumentAccessResult {
  document: AppDocument | null;
}

export class DocumentLockUnavailableError extends Error {}

export function documentLockName(stageId: string): string {
  return `openmaic:document:${encodeURIComponent(stageId)}`;
}

/** Runs `work` while no other tab of this browser holds the same course. */
export async function withDocumentLock<T>(stageId: string, work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks) {
    return await locks.request(documentLockName(stageId), { mode: 'exclusive' }, async () =>
      work(),
    );
  }
  throw new DocumentLockUnavailableError(
    `Web Locks are required to mutate document ${JSON.stringify(stageId)}`,
  );
}

/**
 * The document a pre-document-store snapshot becomes. Shared with the one-way
 * importer, which moves such snapshots to the server.
 */
export function canonicalizeLegacySnapshot(snapshot: LegacyDocumentSnapshot): AppDocument {
  const { stage } = canonicalizeLegacyStage(snapshot.stage);
  const scenes = snapshot.scenes
    .map(canonicalizeLegacyScene)
    .map(withoutImportedSizing)
    .sort((a, b) => a.order - b.order);
  const document: AppDocument = { stage, scenes };
  if (snapshot.outline) document.outline = canonicalizeLegacyOutline(snapshot.outline);
  return document;
}

function assertValidDocument(stageId: string, document: AppDocument): void {
  if (document.dslVersion !== DSL_VERSION) {
    throw new Error(
      `Document ${JSON.stringify(stageId)} has unsupported DSL version ${JSON.stringify(document.dslVersion)}`,
    );
  }
  if (document.stage.id !== stageId)
    throw new Error(`Document ${JSON.stringify(stageId)} has a mismatched stage id`);
  const stageValidation = validateAppStage(document.stage);
  if (!stageValidation.valid)
    throw new Error(`Document ${JSON.stringify(stageId)} has an invalid stage`);
  const ids = new Set<string>();
  for (const scene of document.scenes) {
    const validation = validateAppScene(scene);
    if (!validation.valid || scene.stageId !== stageId || ids.has(scene.id)) {
      throw new Error(
        `Document ${JSON.stringify(stageId)} has an invalid scene ${JSON.stringify(scene.id)}`,
      );
    }
    ids.add(scene.id);
  }
}

/**
 * Migrate a document forward to the current DSL version, leaving the opaque,
 * app-owned `outline` untouched. The outline is not DSL-shaped, so migrations
 * must never see it — splitting it out here makes the "outline is not migrated"
 * contract literally true and stops a future migration transform from silently
 * dropping the snapshot while rebuilding the aggregate. Throws (via `migrate`)
 * if the document's version has no path up the ladder.
 *
 * Scenes (including an app-widened union) *do* stay inside the migrated core:
 * the DSL owns the scene contract, so its migrations are the authority on scene
 * shape and are expected to key on `scene.type` and pass app kinds through
 * untouched. This is the deliberate asymmetry with `outline`, which the DSL owns
 * no contract for at all.
 * This mirrors `@openmaic/storage`'s private `migrateDocument` in
 * `document/browser.ts`; changes must be kept in sync.
 */
export function migrateDocumentForVerification(
  document: AppDocument,
  migrateDsl: (document: unknown) => unknown = migrate,
): AppDocument {
  const { outline, ...core } = document;
  const migrated = migrateDsl(core) as AppDocument;
  return outline === undefined ? migrated : { ...migrated, outline };
}

/** The course as the server has it, checked before anything is made of it. */
export async function accessDocument(
  stageId: string,
  deps: DocumentAccessDeps = {},
): Promise<DocumentAccessResult> {
  const document = await (deps.store ?? getDocumentStore()).loadDocument(stageId);
  if (document) assertValidDocument(stageId, document);
  return { document };
}

export type { AppDocumentOutline };
