import { InvalidEngineTransitionError } from '@/lib/pbl/v3/domain/orchestration/transition';
import { CommandKeyReusedError } from '@/lib/persistence/runtime-commands';
import { sandboxInvalid, SandboxError } from '@/lib/sandbox/errors';
import { publicProjects } from '@/lib/server/pbl-v3/catalog';
import {
  openStudy,
  resetStudy,
  commandStudy,
  learningView,
  type LearningCommand,
} from '@/lib/server/pbl-v3/runtime';
import {
  createSample,
  projectOverview,
  readStudyBoard,
  readStudyFile,
  submitStudyAction,
} from '@/lib/server/pbl-v3/study-service';
import { sandboxBody, sandboxPrincipalResponse } from '@/lib/server/sandbox/http';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  return sandboxPrincipalResponse(request, async (principal) => {
    const params = new URL(request.url).searchParams;
    if (params.get('samples') === '1') return Response.json(publicProjects());
    if (params.get('project') === '1') {
      const stageId = params.get('stageId');
      const sceneId = params.get('sceneId');
      if (!stageId || !sceneId) throw sandboxInvalid('A classroom and scene are required.');
      return Response.json(await projectOverview(principal, stageId, sceneId));
    }
    const id = params.get('id');
    if (!id) throw sandboxInvalid('A learning session is required.');
    const boardSession = params.get('boardSession');
    if (boardSession !== null) {
      const value = params.get('seq');
      if (!value || !/^(?:-1|0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw sandboxInvalid('A board version is required.');
      return Response.json(await readStudyBoard(principal, id, boardSession, Number(value)), {
        headers: { 'cache-control': 'private, no-store' },
      });
    }
    const path = params.get('file');
    if (path !== null) return Response.json(await readStudyFile(principal, id, path));
    return Response.json(await learningView(principal, id));
  });
}

export async function POST(request: Request) {
  return sandboxPrincipalResponse(request, async (principal) => {
    const body = await sandboxBody(request, 256_000);
    try {
      if (body.action === 'sample') {
        const { id } = await createSample(principal, body.id, body.project);
        return Response.json({ classroomId: id });
      }
      if (body.action === 'open') {
        if (typeof body.stageId !== 'string' || typeof body.sceneId !== 'string')
          throw sandboxInvalid('A classroom and scene are required.');
        const study = await openStudy(principal, body.stageId, body.sceneId);
        return Response.json(await learningView(principal, study.id));
      }
      if (typeof body.studyId !== 'string') throw sandboxInvalid('A learning session is required.');
      if (body.action === 'reset') return Response.json(await resetStudy(principal, body.studyId));
      const command = body.command as LearningCommand;
      // Only older clients collect by hand. Their clicks may poll a pending test.
      const result =
        command?.type === 'collect'
          ? await commandStudy(principal, body.studyId, command)
          : (await submitStudyAction(principal, body.studyId, command)).result;
      return Response.json({ result, view: await learningView(principal, body.studyId) });
    } catch (error) {
      if (error instanceof InvalidEngineTransitionError)
        throw new SandboxError(error.code, 409, error.message);
      if (error instanceof CommandKeyReusedError)
        throw new SandboxError('IDEMPOTENCY_KEY_REUSED', 409, error.message);
      throw error;
    }
  });
}
