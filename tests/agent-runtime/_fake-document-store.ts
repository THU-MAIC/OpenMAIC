/**
 * Shared in-memory DocumentStore facade for the stage route tests.
 *
 * Route tests inject this facade at `getOwnerScopedDocumentStore`. It already
 * represents one owner: seeding it with a document means that owner may mutate
 * it, and an absent id is missing.
 */
import { DocumentNotFoundError } from '@openmaic/storage';
import type {
  DocumentFolder,
  DocumentFolderStore,
  DocumentStore,
  MaicDocument,
} from '@openmaic/storage';

import type { AppStage } from '@/lib/document-store/persistence-types';
import type { StageRowStore } from '@/lib/persistence/owner-bound-document-store';
import type { AppScene } from '@/lib/types/stage';

export interface FakeDocumentStore {
  store: OwnerScopedFakeStore;
  docs: Map<string, MaicDocument<AppScene, AppStage>>;
  /** Every `loadDocument` / `loadStage` call, by stage id. */
  loadDocumentCalls: string[];
  loadStageCalls: string[];
}

/** The fake store is already one owner's partition, so scoping is identity. */
export type OwnerScopedFakeStore = DocumentStore<AppScene, AppStage> &
  DocumentFolderStore &
  StageRowStore<AppStage> & { forOwner(ownerId: string): OwnerScopedFakeStore };

export function createFakeDocumentStore(): FakeDocumentStore {
  const docs = new Map<string, MaicDocument<AppScene, AppStage>>();
  const loadDocumentCalls: string[] = [];
  const loadStageCalls: string[] = [];

  // In-memory folder store, one owner's partition (same as `docs`).
  const folders = new Map<string, DocumentFolder>();
  const stageFolder = new Map<string, string | null>();
  let nextOrder = 0;

  const store = {
    forOwner: () => store,
    async saveDocument(doc: MaicDocument<AppScene, AppStage>) {
      docs.set(doc.stage.id, structuredClone(doc));
    },
    async loadDocument(stageId: string) {
      loadDocumentCalls.push(stageId);
      const doc = docs.get(stageId);
      return doc ? structuredClone(doc) : null;
    },
    async loadStage(stageId: string) {
      loadStageCalls.push(stageId);
      const doc = docs.get(stageId);
      return doc ? structuredClone(doc.stage) : null;
    },
    async renameStage(stageId: string, rename: { name: string; description?: string }) {
      const doc = docs.get(stageId);
      if (!doc) throw new DocumentNotFoundError(stageId, 'no such course');
      docs.set(stageId, { ...doc, stage: { ...doc.stage, ...rename, updatedAt: Date.now() } });
    },
    async listDocuments() {
      return [...docs.values()]
        .map((doc) => ({
          id: doc.stage.id,
          name: doc.stage.name,
          ...(doc.stage.description ? { description: doc.stage.description } : {}),
          createdAt: doc.stage.createdAt,
          updatedAt: doc.stage.updatedAt,
          sceneCount: doc.scenes.length,
        }))
        .sort((left, right) => left.id.localeCompare(right.id));
    },
    async deleteDocument(stageId: string) {
      if (!docs.has(stageId)) throw new DocumentNotFoundError(stageId, 'no such course');
      docs.delete(stageId);
    },
    async putStage(stageId: string, stage: AppStage) {
      const doc = docs.get(stageId);
      if (!doc) throw new Error('@openmaic/storage: document not found');
      docs.set(stageId, { ...doc, stage });
    },
    async putScene(stageId: string, scene: AppScene) {
      const doc = docs.get(stageId);
      if (!doc) throw new Error('@openmaic/storage: document not found');
      docs.set(stageId, {
        ...doc,
        scenes: [...doc.scenes.filter((s) => s.id !== scene.id), scene].sort(
          (left, right) => left.order - right.order,
        ),
      });
    },
    async getScene(stageId: string, sceneId: string) {
      return docs.get(stageId)?.scenes.find((scene) => scene.id === sceneId) ?? null;
    },
    async deleteScene(stageId: string, sceneId: string) {
      const doc = docs.get(stageId);
      if (doc) {
        docs.set(stageId, { ...doc, scenes: doc.scenes.filter((scene) => scene.id !== sceneId) });
      }
    },
    async listFolders(): Promise<DocumentFolder[]> {
      return [...folders.values()].sort((left, right) => left.order - right.order);
    },
    async createFolder(
      folderId: string,
      name: string,
      _limit?: number,
    ): Promise<{ folder: DocumentFolder; reused: boolean }> {
      const existing = [...folders.values()].find(
        (folder) => folder.name.toLowerCase() === name.toLowerCase(),
      );
      if (existing) return { folder: existing, reused: true };
      const now = Date.now();
      const folder: DocumentFolder = {
        id: folderId,
        name,
        order: nextOrder,
        createdAt: now,
        updatedAt: now,
      };
      nextOrder += 1;
      folders.set(folderId, folder);
      return { folder, reused: false };
    },
    async renameFolder(id: string, name: string): Promise<DocumentFolder | null> {
      const folder = folders.get(id);
      if (!folder) return null;
      const updated = { ...folder, name, updatedAt: Date.now() };
      folders.set(id, updated);
      return updated;
    },
    async deleteFolder(
      id: string,
      mode: 'ungroup' | 'remove',
    ): Promise<{ removedStageIds: string[] } | null> {
      if (!folders.has(id)) return null;
      const removedStageIds =
        mode === 'remove'
          ? [...stageFolder.entries()]
              .filter(([, folderId]) => folderId === id)
              .map(([stageId]) => stageId)
              .sort()
          : [];
      for (const stageId of [...stageFolder.keys()]) {
        if (stageFolder.get(stageId) === id) stageFolder.set(stageId, null);
      }
      folders.delete(id);
      return { removedStageIds };
    },
    async moveDocumentToFolder(stageId: string, folderId: string): Promise<boolean> {
      return this.setStageFolder(stageId, folderId);
    },
    async setStageFolder(stageId: string, folderId: string | null): Promise<boolean> {
      if (folderId === null) {
        stageFolder.set(stageId, null);
        return true;
      }
      if (!folders.has(folderId)) return false;
      stageFolder.set(stageId, folderId);
      return true;
    },
  } as OwnerScopedFakeStore;

  return {
    store,
    docs,
    loadDocumentCalls,
    loadStageCalls,
  };
}
