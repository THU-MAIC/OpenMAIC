/**
 * The `courses` resource. Who may list, read and change a course is decided by
 * `lib/server/courses/access.ts`; a course the caller may not read or change
 * answers the same 404 as an unknown one.
 */
import { DocumentNotFoundError } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';

import { DEFAULT_COURSE_PAGE } from '@/runtime/contract';
import { json, refuse, type OperationHandler } from '@/runtime/server/handler';
import {
  CourseReadTooLargeError,
  isStageIdTakenError,
  isStorableText,
} from '@/lib/persistence/owner-bound-document-store';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { addCourseOnce, InvalidCourseError } from '@/lib/server/courses/add';
import { listReadableCourses, type CourseListPosition } from '@/lib/server/courses/access';
import { editCourse as applyCourseEdit, InvalidCourseEditError } from '@/lib/server/courses/edit';
import {
  createCourseOnce,
  deleteCourseOnce,
  FolderNotFoundError,
  moveCourseOnce,
  renameCourseOnce,
} from '@/lib/server/courses/keyed-commands';
import { readLearningPosition, saveLearningPosition } from '@/lib/server/courses/progress';
import { readCourseScenes, readCourseSnapshot } from '@/lib/server/courses/read';

import { commonRefusal, notFound, ownerCommand, unstorable } from './owner-command';
import { pblRefusal } from './pbl-studies';

async function database(): Promise<Queryable> {
  const { pool } = await getServerPersistenceProvider(process.env.DATABASE_URL ?? '');
  return pool as unknown as Queryable;
}

const invalid = (message: string) => refuse(400, 'INVALID_REQUEST', message);

/** The cursor: the last course of a page as `[updatedAt, id]`. */
const encodeCursor = ({ updatedAt, id }: CourseListPosition): string =>
  Buffer.from(JSON.stringify([updatedAt, id])).toString('base64url');

function decodeCursor(cursor: string): CourseListPosition | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [updatedAt, id] = value as unknown[];
    if (typeof updatedAt !== 'number' || typeof id !== 'string' || !isStorableText(id)) return null;
    return { updatedAt, id };
  } catch {
    return null;
  }
}

export const listCourses: OperationHandler<'listCourses'> = async ({ caller, query }) => {
  const limit = query.limit ?? DEFAULT_COURSE_PAGE;
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  if (after === null) return invalid('cursor is not one this runtime gave out');
  // One more than asked for says whether another page follows.
  const found = await listReadableCourses(await database(), caller.principal, {
    limit: limit + 1,
    after,
  });
  const courses = found.slice(0, limit);
  return json(200, {
    courses,
    ...(found.length > limit ? { nextCursor: encodeCursor(courses.at(-1)!) } : {}),
  });
};

export const getCourseSnapshot: OperationHandler<'getCourseSnapshot'> = async ({
  caller,
  params,
}) => {
  try {
    return json(200, await readCourseSnapshot(await database(), caller.principal, params.id!));
  } catch (error) {
    if (error instanceof DocumentNotFoundError) return notFound();
    throw error;
  }
};

export const getCourseScenes: OperationHandler<'getCourseScenes'> = async ({
  caller,
  params,
  query,
}) => {
  let ids: string[];
  try {
    ids = query.ids.split(',').map((id) => decodeURIComponent(id));
  } catch {
    return invalid('ids must be percent-encoded page ids separated by commas');
  }
  try {
    const batch = await readCourseScenes(await database(), caller.principal, params.id!, ids);
    return json(200, {
      scenes: batch.scenes.map(({ scene, rev }) => ({
        id: scene.id,
        seq: rev,
        content: scene as unknown as Record<string, unknown>,
      })),
      remaining: batch.remaining,
    });
  } catch (error) {
    if (error instanceof DocumentNotFoundError) return notFound();
    if (error instanceof CourseReadTooLargeError) {
      const message = `The runtime loads at most ${error.maxBytes} bytes of a course at once`;
      return refuse(413, 'COURSE_TOO_LARGE', message);
    }
    throw error;
  }
};

export const getCourseProgress: OperationHandler<'getCourseProgress'> = async ({
  caller,
  params,
}) => {
  try {
    const position = await readLearningPosition(await database(), caller.principal, params.id!);
    return json(200, { position });
  } catch (error) {
    if (error instanceof DocumentNotFoundError) return notFound();
    throw error;
  }
};

export const putCourseProgress: OperationHandler<'putCourseProgress'> = async ({
  caller,
  params,
  body,
}) => {
  const refused = unstorable(body.sceneId);
  if (refused) return refused;
  try {
    return json(200, { position: await saveLearningPosition(caller.principal, params.id!, body) });
  } catch (error) {
    const refusal = commonRefusal(error);
    if (!refusal) throw error;
    return refusal;
  }
};

export const createCourse: OperationHandler<'createCourse'> = async ({
  caller,
  idempotencyKey,
  body,
}) => {
  const name = body.name.trim();
  const description = body.description?.trim();
  return (
    unstorable(name, description) ??
    ownerCommand('course', idempotencyKey, () =>
      createCourseOnce(caller.principal, idempotencyKey, {
        name,
        ...(description ? { description } : {}),
      }),
    )
  );
};

const TAKEN_BY = {
  owner: ['COURSE_EXISTS', 'The course is there already'],
  'owner-deleted': ['COURSE_DELETED', 'The course was deleted'],
  other: ['COURSE_ID_TAKEN', 'The id belongs to another course'],
} as const;

export const addCourse: OperationHandler<'addCourse'> = async ({
  caller,
  idempotencyKey,
  params,
  body,
}) =>
  ownerCommand(
    'course',
    idempotencyKey,
    () => addCourseOnce(caller.principal, idempotencyKey, params.id!, body),
    (error) => {
      if (error instanceof InvalidCourseError) return invalid(error.message);
      if (isStageIdTakenError(error)) {
        const [code, message] = TAKEN_BY[error.holder];
        return refuse(409, code, message);
      }
      return undefined;
    },
  );

export const renameCourse: OperationHandler<'renameCourse'> = async ({
  caller,
  idempotencyKey,
  params,
  body,
}) => {
  const name = body.name.trim();
  return (
    unstorable(name) ??
    ownerCommand('course', idempotencyKey, () =>
      renameCourseOnce(caller.principal, idempotencyKey, params.id!, name),
    )
  );
};

export const editCourse: OperationHandler<'editCourse'> = async ({ caller, params, body }) => {
  try {
    return json(200, await applyCourseEdit(caller.principal, params.id!, body));
  } catch (error) {
    if (error instanceof InvalidCourseEditError) return invalid(error.message);
    const refusal = commonRefusal(error) ?? pblRefusal(error);
    if (!refusal) throw error;
    return refusal;
  }
};

export const moveCourse: OperationHandler<'moveCourse'> = ({
  caller,
  idempotencyKey,
  params,
  body,
}) =>
  ownerCommand(
    'course',
    idempotencyKey,
    () => moveCourseOnce(caller.principal, idempotencyKey, params.id!, body.folderId),
    (error) =>
      error instanceof FolderNotFoundError
        ? refuse(404, 'FOLDER_NOT_FOUND', error.message)
        : undefined,
  );

export const deleteCourse: OperationHandler<'deleteCourse'> = ({
  caller,
  idempotencyKey,
  params,
}) =>
  ownerCommand('course', idempotencyKey, () =>
    deleteCourseOnce(caller.principal, idempotencyKey, params.id!),
  );
