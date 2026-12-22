/**
 * The course library as the browser calls it: the `courses` and `folders` of
 * the Runtime contract, which the web server forwards under `/api/v1`. The home
 * page, the workspace and the import of old browser data all go through here.
 *
 * Each call of a command is one intent of the user and has a key of its own.
 * When the answer is lost the command is sent once more with the same key, so it
 * is applied once; clicking again is a new command.
 */
import {
  createRuntimeClient,
  RuntimeApiError,
  type CommandReceipt,
  type CourseListItem,
} from '@/runtime/contract/generated/sdk';
import type { FolderRecord } from '@/lib/types/folder';
import { newCommandId } from '@/lib/utils/command-id';
import { FolderNameError, validateFolderName } from '@/lib/utils/folder-name-validation';

/** The most a page of the list may hold: the library is always read whole. */
const COURSES_PER_PAGE = 500;

/** The pause before a command without an answer is sent again, once. */
const RESEND_AFTER_MS = 500;

/** Whether the command may have been applied without this client hearing of it. */
function isAnswerLost(error: unknown): boolean {
  if (!(error instanceof RuntimeApiError)) return true;
  // From the web server or a proxy in front of it, which got no answer either.
  return error.code === 'RUNTIME_UNAVAILABLE' || error.status === 502 || error.status === 504;
}

async function sendCommand(
  kind: string,
  send: (idempotencyKey: string) => Promise<CommandReceipt>,
): Promise<CommandReceipt> {
  const key = newCommandId(kind);
  try {
    return await send(key);
  } catch (error) {
    if (!isAnswerLost(error)) throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, RESEND_AFTER_MS));
  return send(key);
}

const isNotFound = (error: unknown) =>
  error instanceof RuntimeApiError && error.code === 'NOT_FOUND';

const FOLDER_NAME_REFUSALS: Readonly<Record<string, FolderNameError['kind']>> = {
  FOLDER_NAME_EMPTY: 'empty',
  FOLDER_NAME_TOO_LONG: 'tooLong',
  FOLDER_NAME_DUPLICATE: 'duplicate',
  FOLDER_LIMIT_REACHED: 'limit',
};

/** Send a command that names a folder. A refused name throws a {@link FolderNameError}. */
async function sendFolderName(
  kind: string,
  name: string,
  send: (idempotencyKey: string) => Promise<CommandReceipt>,
): Promise<CommandReceipt> {
  // The contract limits the body too, and that refusal does not say why.
  const check = validateFolderName(name);
  if (!check.ok) throw new FolderNameError(`The folder name is refused: ${check.kind}`, check.kind);
  try {
    return await sendCommand(kind, send);
  } catch (error) {
    const refusal = error instanceof RuntimeApiError ? FOLDER_NAME_REFUSALS[error.code] : undefined;
    throw refusal ? new FolderNameError((error as Error).message, refusal) : error;
  }
}

/**
 * The client over `fetchImpl`. Except for {@link FolderNameError}, a refusal is
 * the SDK's `RuntimeApiError`, with the `status` and `code` of the answer.
 */
export function createCourseLibraryClient(fetchImpl: typeof fetch) {
  // No token: the web server resolves the owner from the page's own identity.
  const runtime = createRuntimeClient({ baseUrl: '/api', fetch: fetchImpl });
  return {
    /** Every course the owner may read, the last changed first. */
    async listCourses(): Promise<CourseListItem[]> {
      const courses: CourseListItem[] = [];
      let cursor: string | undefined;
      do {
        const page = await runtime.listCourses({ limit: COURSES_PER_PAGE, cursor });
        courses.push(...page.courses);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return courses;
    },

    async renameCourse(id: string, name: string): Promise<void> {
      await sendCommand('rename-course', (idempotencyKey) =>
        runtime.renameCourse({ id, idempotencyKey, body: { name } }),
      );
    },

    /** File a course in a folder, or in none with `null`. */
    async moveCourse(id: string, folderId: string | null): Promise<void> {
      await sendCommand('move-course', (idempotencyKey) =>
        runtime.moveCourse({ id, idempotencyKey, body: { folderId } }),
      );
    },

    /** Delete a course for good. One that is gone already counts as deleted. */
    async deleteCourse(id: string): Promise<void> {
      try {
        await sendCommand('delete-course', (idempotencyKey) =>
          runtime.deleteCourse({ id, idempotencyKey }),
        );
      } catch (error) {
        if (!isNotFound(error)) throw error;
        // A course the host adds to the library answers the same, and stays:
        // it can still be read.
        const stays = await runtime.getCourseSnapshot({ id }).then(
          () => true,
          (reason: unknown) => {
            if (isNotFound(reason)) return false;
            throw reason;
          },
        );
        if (stays) throw error;
      }
    },

    /** The owner's folders, in the order they are shown. */
    async listFolders(): Promise<FolderRecord[]> {
      const { folders } = await runtime.listFolders();
      return folders.map(({ id, name, order, createdAt, updatedAt }) => ({
        id,
        name,
        order,
        createdAt,
        updatedAt,
      }));
    },

    /** Create a folder; answers its id. */
    async createFolder(name: string): Promise<string> {
      const receipt = await sendFolderName('create-folder', name, (idempotencyKey) =>
        runtime.createFolder({ idempotencyKey, body: { name } }),
      );
      return receipt.resource.id;
    },

    async renameFolder(id: string, name: string): Promise<void> {
      await sendFolderName('rename-folder', name, (idempotencyKey) =>
        runtime.renameFolder({ id, idempotencyKey, body: { name } }),
      );
    },

    /** Delete a folder. Its courses stay, in no folder. */
    async deleteFolder(id: string): Promise<void> {
      await sendCommand('delete-folder', (idempotencyKey) =>
        runtime.deleteFolder({ id, idempotencyKey }),
      );
    },
  };
}

/** The library of whoever has this page open. */
export const courseLibrary = createCourseLibraryClient((url, init) =>
  fetch(url, { ...init, credentials: 'include', cache: 'no-store' }),
);
