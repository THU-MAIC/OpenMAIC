/** Test-only host. Commands from the parent exercise the server API without adding HTTP routes. */
import {
  configureCourseTaskHost,
  readCourseTask,
  submitCourseTask,
} from '@/lib/server/sessions/course-tasks';
import { resolveLocalOwner } from '@/runtime/server/local-owner';
import { startRuntime } from '@/runtime/start';

configureCourseTaskHost({
  selectPolicy: async (_, task) => ({
    policy: 'single-course-v1',
    authorizationRef: 'grant-' + task.operationId,
  }),
  authorizeExecution: async ({ ownerId, operationId, authorizationRef }) =>
    ownerId === 'local' && authorizationRef === 'grant-' + operationId,
  authorizeMedia: async () => true,
});

await startRuntime();
const principal = resolveLocalOwner();
process.on('message', async ({ operationId, text }: { operationId: string; text?: string }) => {
  const operation = { ownerId: principal.ownerId, operationId };
  const receipt = text
    ? await submitCourseTask(principal, { ...operation, text, mode: 'create' })
    : await readCourseTask(operation);
  process.send!(receipt ?? {});
});
