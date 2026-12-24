import 'server-only';

import type { OwnerPrincipal } from '@/lib/server/identity/types';
import {
  getOwnerScopedDocumentStore,
  withOwnerDocuments,
  type OwnerScopedDocumentStore,
} from '@/lib/server/agent-runtime/owner-scoped-documents';
import { authorizeCourseWriteIn } from '@/lib/server/courses/access';
import { acceptCommandIn } from '@/lib/persistence/runtime-commands';
import { SandboxError, sandboxInvalid } from '@/lib/sandbox/errors';
import { SandboxService } from '@/lib/server/sandbox/service';
import { isPBLV3Reference } from '@/lib/pbl/v3/types';
import { completedProjectFiles } from './completed-files';
import { canViewProjectReport } from './stage-progress';
import { latestFileChanges } from './file-changes';
import {
  openStudy,
  resetStudy,
  commandStudy,
  digest,
  projectFor,
  requireEnvironment,
  type LearningCommand,
} from './runtime';
import { LearningStore } from './store';
import { touchEnvironment, assertEnvironmentReady } from './environment';
import { assertProjectSource } from './workspace-files';
import { resolveProject } from './project-resolver';
import { projectHeroDetails } from './project-hero';
import { pblWhiteboardEnabled } from './whiteboard-config';
import { studyExplainBoard } from './whiteboard';
import { installedProject } from './catalog';
import { applyStudyCommand, type StudyAdmission } from './commands';
import { authorizeProjectCourse, authorizeStudy } from './study-access';

export async function projectOverview(
  principal: OwnerPrincipal,
  stageId: string,
  sceneId: string,
  authorId?: string,
) {
  const studies = await LearningStore.open(principal);
  const existing = authorId
    ? await studies.findForScene(principal.ownerId, stageId, sceneId, authorId)
    : await studies.findForScene(principal.ownerId, stageId, sceneId);
  let project;
  if (existing) project = projectFor(existing);
  else {
    const documents = await getOwnerScopedDocumentStore(principal);
    const scene = await documents.getScene(stageId, sceneId);
    const content = scene?.content as { type?: string; projectV3?: unknown } | undefined;
    if (content?.type !== 'pbl' || !isPBLV3Reference(content.projectV3))
      throw new SandboxError(
        'PBL_NOT_FOUND',
        404,
        'The classroom does not contain this learning project.',
      );
    project = await resolveProject(
      authorId ?? principal.ownerId,
      stageId,
      content.projectV3,
      undefined,
      sceneId,
    );
  }
  return {
    hero: projectHeroDetails(project.definition),
    projectChecksum: project.ref.checksum,
    previewChecksum: existing?.previewChecksum,
    companions: pblWhiteboardEnabled(),
    journey: existing ? existing.state.journey : 'four-stage',
    started: !!existing,
    studyId: existing?.id ?? null,
    reportAvailable: existing ? canViewProjectReport(existing.state) : false,
  };
}

export async function readStudyBoard(
  principal: OwnerPrincipal,
  id: string,
  boardSession: string,
  seq: number,
) {
  const store = await LearningStore.open(principal);
  const row = await store.get(id, principal.ownerId);
  const { explainBoard } = await studyExplainBoard(row, [], {
    sessionId: boardSession,
    seq: seq === -1 ? null : seq,
  });
  if (!explainBoard) throw new SandboxError('PBL_NOT_FOUND', 404, 'This board is unavailable.');
  return explainBoard;
}

export async function readStudyFile(principal: OwnerPrincipal, id: string, path: string) {
  const store = await LearningStore.open(principal);
  const row = await store.get(id, principal.ownerId);
  const project = projectFor(row);
  assertProjectSource(project, path);
  const completed = await completedProjectFiles(store.pool, row, project);
  if (completed) {
    const text = completed[path];
    if (typeof text !== 'string')
      throw new SandboxError(
        'SANDBOX_NOT_FOUND',
        404,
        'This file is not in the completed project.',
      );
    const hash = digest(text);
    return {
      text,
      hash,
      changes: await latestFileChanges(store.pool, row.id, path, hash),
    };
  }
  const service = await SandboxService.forOwner(principal);
  assertEnvironmentReady(await touchEnvironment(store, row, service, false));
  const text = await service.readText(requireEnvironment(row), path);
  const hash = digest(text);
  const changes = await latestFileChanges(store.pool, row.id, path, hash);
  return { text, hash, changes };
}

export async function createSample(
  principal: OwnerPrincipal,
  id: unknown,
  reference: unknown,
  key?: string,
) {
  await SandboxService.forOwner(principal);
  if (typeof id !== 'string' || !/^pbl-[a-f0-9-]{36}$/.test(id))
    throw sandboxInvalid('A stable classroom ID is required.');
  const ref = reference ?? { id: 'greeting-python', version: '1.0.0' };
  if (!isPBLV3Reference(ref)) throw sandboxInvalid('Select an installed sample.');
  const project = installedProject(ref);
  const write = async (documents: OwnerScopedDocumentStore) => {
    const existing = await documents.loadDocument(id);
    if (!existing)
      await documents.createDocument({
        stage: {
          id: id,
          name: project.definition.title,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        scenes: [
          {
            id: `${id}-scene`,
            stageId: id,
            title: project.definition.title,
            type: 'pbl',
            order: 0,
            content: { type: 'pbl', projectV3: project.ref },
            actions: [],
          },
        ],
        outline: {
          outlines: [],
          generationComplete: true,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      });
  };
  if (!key) {
    await write(await getOwnerScopedDocumentStore(principal));
    return { id, seq: 0, duplicate: false };
  }
  return withOwnerDocuments(principal, async (documents, tx) => {
    const receipt = await acceptCommandIn(
      tx,
      { type: 'course', action: 'createPblSample', key, target: id, request: project.ref },
      async () => {
        await write(documents);

        const { rows } = await tx.db.query<{ rev: string }>(
          'SELECT rev FROM document_stage_revision WHERE stage_id=$1',
          [id],
        );
        return { id, seq: Number(rows[0]?.rev ?? 0) };
      },
    );
    await authorizeCourseWriteIn(tx, id);
    return receipt;
  });
}

export async function openStudyOnce(
  principal: OwnerPrincipal,
  courseId: string,
  sceneId: string,
  key: string,
) {
  const store = await LearningStore.open();
  const authorId = await authorizeProjectCourse(store.pool, principal, courseId);
  const admission: StudyAdmission = {
    principal,
    courseId,
    command: { type: 'pbl_study', action: 'open', key, request: { courseId, sceneId } },
  };
  const { receipt } = await applyStudyCommand(store, admission, () =>
    openStudy(principal, courseId, sceneId, admission, authorId),
  );
  if (receipt.duplicate) await authorizeStudy(principal, receipt.id);
  return receipt;
}

export async function resetStudyOnce(principal: OwnerPrincipal, id: string, key: string) {
  const { stageId: courseId } = await authorizeStudy(principal, id, true);
  const store = await LearningStore.open();
  const admission: StudyAdmission = {
    principal,
    courseId,
    command: { type: 'pbl_study', action: 'reset', key, target: id },
  };
  const { receipt } = await applyStudyCommand(store, admission, () =>
    resetStudy(principal, id, admission),
  );
  return receipt;
}

export async function submitStudyAction(
  principal: OwnerPrincipal,
  id: string,
  command: LearningCommand,
) {
  if (
    !command ||
    typeof command.id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(command.id) ||
    typeof command.type !== 'string'
  )
    throw sandboxInvalid('A request ID and action are required.');
  const { stageId: courseId } = await authorizeStudy(principal, id);
  const store = await LearningStore.open();
  const { id: key, type: action, ...request } = command;
  const admission: StudyAdmission = {
    principal,
    courseId,
    command: { type: 'pbl_study', action, key, target: id, request },
  };
  const accepted = await applyStudyCommand(store, admission, () =>
    commandStudy(principal, id, command, admission),
  );
  if (!accepted.receipt.duplicate) return accepted;
  const { rows } = await store.pool.query<{ result: unknown }>(
    `SELECT c.result FROM pbl_v3_commands c JOIN pbl_v3_studies s ON s.id=c.study_id
      WHERE c.study_id=$1 AND c.id=$2 AND s.owner_id=$3 AND NOT s.is_reset`,
    [id, key, principal.ownerId],
  );
  return { ...accepted, result: rows[0]?.result };
}
