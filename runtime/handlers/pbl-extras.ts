import type { Queryable } from '@openmaic/storage/document/pg';

import { authorizeCourseWriteIn } from '@/lib/server/courses/access';
import { withOwnerTransaction } from '@/lib/persistence/owner-transaction';
import {
  acceptCommandIn,
  findAcceptedCommand,
  hashRequest,
} from '@/lib/persistence/runtime-commands';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { applyStudyCommand } from '@/lib/server/pbl-v3/commands';
import {
  admitProjectPackages,
  exportProjectPackages,
  installProjectPackages,
  prepareProjectPackages,
} from '@/lib/server/pbl-v3/package-requests';
import { LearningStore } from '@/lib/server/pbl-v3/store';
import { authorizeProjectCourse, authorizeStudy } from '@/lib/server/pbl-v3/study-access';
import { SandboxService } from '@/lib/server/sandbox/service';
import { json, refuse, type HandlerTable } from '@/runtime/server/handler';

import { headersOf, requestHeaders } from './hook-headers';
import { ownerCommand } from './owner-command';
import { pblRefusal } from './pbl-studies';

const actor = (principal: OwnerPrincipal) => ({
  source: 'request' as const,
  ownerId: principal.ownerId,
  principal,
});

async function courseReceipt(db: Queryable, id: string) {
  const { rows } = await db.query<{ rev: string }>(
    'SELECT rev FROM document_stage_revision WHERE stage_id=$1',
    [id],
  );
  return { id, seq: Number(rows[0]?.rev ?? 0) };
}

export const pblExtrasHandlers = {
  async completePblOnboarding({ caller: { principal }, params, idempotencyKey: key }) {
    const id = params.id!;
    const receipt = await ownerCommand(
      'pbl_study',
      key,
      async () => {
        const { stageId } = await authorizeStudy(principal, id);
        const store = await LearningStore.open();
        const admission = {
          principal,
          courseId: stageId,
          command: { type: 'pbl_study', action: 'onboarding', target: id, key },
        };
        const applied = await applyStudyCommand(store, admission, () =>
          store.completeOnboarding(id, principal.ownerId, admission),
        );
        return applied.receipt;
      },
      pblRefusal,
    );
    if (receipt.kind === 'error') return receipt;
    return json<'completePblOnboarding'>(202, {
      ...receipt.body,
      result: { onboardingCompleted: true },
    });
  },

  async recordPblActivity({ caller: { principal }, body, idempotencyKey: key }) {
    const { courseId, sceneId } = body;
    let result: { recorded: boolean } | undefined;
    // The key belongs to the scene's course even before a study exists.
    // An old heartbeat must never wake a subsequently opened study.
    const receipt = await ownerCommand(
      'course',
      key,
      async () => {
        const store = await LearningStore.open(principal);
        const authorId = await authorizeProjectCourse(store.pool, principal, courseId);
        await SandboxService.forOwner(principal);
        const study = await store.findForScene(principal.ownerId, courseId, sceneId, authorId);
        return withOwnerTransaction(actor(principal), (tx) =>
          acceptCommandIn(
            tx,
            {
              type: 'course',
              action: 'pbl.activity',
              target: courseId,
              key,
              request: body,
            },
            async () => {
              await authorizeProjectCourse(tx.db, principal, courseId);
              if (study) await store.recordActivity(study.id, principal.ownerId, tx.db);
              result = { recorded: !!study };
              return courseReceipt(tx.db, courseId);
            },
          ),
        );
      },
      pblRefusal,
    );
    if (receipt.kind === 'error') return receipt;
    return json<'recordPblActivity'>(202, { ...receipt.body, result });
  },

  async exportPblPackages({ caller: { principal }, body, idempotencyKey: key }) {
    const { courseId, refs } = body;
    let result: Awaited<ReturnType<typeof exportProjectPackages>> | undefined;
    const receipt = await ownerCommand(
      'course',
      key,
      async () => {
        // Export requires the owner's pins, even for a course listed by the host.
        // Read the assets outside the short receipt transaction.
        result = await exportProjectPackages(principal.ownerId, courseId, refs);
        return withOwnerTransaction(actor(principal), (tx) =>
          acceptCommandIn(
            tx,
            {
              type: 'course',
              action: 'pbl.export',
              target: courseId,
              key,
              request: body,
            },
            async () => {
              await authorizeCourseWriteIn(tx, courseId);
              return courseReceipt(tx.db, courseId);
            },
          ),
        );
      },
      pblRefusal,
    );
    if (receipt.kind === 'error') return receipt;
    return json<'exportPblPackages'>(202, { ...receipt.body, result });
  },

  async installPblPackages({ caller: { principal }, body, headers, idempotencyKey: key }) {
    let result: Awaited<ReturnType<typeof installProjectPackages>> | undefined;
    const receipt = await ownerCommand(
      'pbl_package',
      key,
      async () => {
        const persistence = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
        const command = { type: 'pbl_package', action: 'install', key, request: body };
        const prior = await findAcceptedCommand(persistence.pool, principal.ownerId, command);
        if (prior) return prior;
        const projects = prepareProjectPackages(
          body.projects,
          body.refs.map((projectV3) => ({ content: { type: 'pbl', projectV3 } })),
        );
        const refusal = await admitProjectPackages(principal, {
          method: 'POST',
          url: 'http://localhost/v1/pbl-studies/packages/install',
          headers: requestHeaders(headers),
        });
        if (refusal) throw refusal;
        return withOwnerTransaction(actor(principal), (tx) =>
          acceptCommandIn(tx, command, async () => {
            // Install the whole batch and claim its key in the same transaction.
            result = await installProjectPackages(principal.ownerId, projects, {
              ...persistence,
              withTransaction: (apply) => apply(tx.db),
            });
            return { id: hashRequest(projects.map((p) => p.entry.checksum)), seq: 0 };
          }),
        );
      },
      (error) =>
        error instanceof Response
          ? refuse(
              error.status,
              'ASSET_ALLOCATION_REFUSED',
              'The host declined this upload.',
              headersOf(error.headers),
            )
          : pblRefusal(error),
    );
    if (receipt.kind === 'error') return receipt;
    return json<'installPblPackages'>(202, { ...receipt.body, result });
  },
} satisfies HandlerTable;
