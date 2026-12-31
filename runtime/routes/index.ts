/**
 * The web app's HTTP routes besides the contract (`/api/v1/*`), for the
 * listener that serves browsers (`runtime/server/gateway.ts`). A route's module
 * loads with its first request.
 */
import type { CallRuntime } from '@/lib/server/runtime-forward/forward';

type Params = Readonly<Record<string, string>>;

export type CoreHandler = (
  request: Request,
  params: Params,
  /** Runs an operation of the contract for an owner the route resolved. */
  call: CallRuntime,
) => Response | Promise<Response>;

export interface CoreRoute {
  readonly method: string;
  /** As in `RuntimeHttpRoute` (`runtime/extensions.ts`). */
  readonly pattern: string;
  readonly handler: CoreHandler;
  /** Its answer starts while the request's body is still arriving, so it reads the connection. */
  readonly duplex?: true;
}

/** `load` answers a module that exports a handler by the name of each method. */
function routes<Method extends string>(
  methods: readonly Method[],
  pattern: string,
  load: () => Promise<
    Record<Method, (request: Request, params: never, call: CallRuntime) => unknown>
  >,
  options: Pick<CoreRoute, 'duplex'> = {},
): CoreRoute[] {
  return methods.map((method) => ({
    method,
    pattern,
    handler: async (request, params, call) =>
      (await load())[method](request, params as never, call) as Response | Promise<Response>,
    ...options,
  }));
}

export const coreRoutes: readonly CoreRoute[] = [
  // The site's own state.
  ...routes(['GET'], '/api/access-code/status', () => import('./access-code-status')),
  ...routes(['POST'], '/api/access-code/verify', () => import('./access-code-verify')),
  ...routes(['GET'], '/api/agent/runtime', () => import('./agent-runtime')),
  ...routes(['GET'], '/api/comfyui-workflows', () => import('./comfyui-workflows')),
  ...routes(['GET'], '/api/github-stars', () => import('./github-stars')),
  // Storage and media.
  ...routes(
    ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    '/api/persistence/*',
    () => import('./persistence'),
  ),
  ...routes(['GET'], '/api/classroom-media/{classroomId}/*', () => import('./classroom-media')),
  ...routes(['POST'], '/api/proxy-media', () => import('./proxy-media')),
  ...routes(['POST'], '/api/parse-pdf', () => import('./parse-pdf')),
  // Courses.
  ...routes(['GET'], '/api/stage-meta/{stageId}', () => import('./stage-meta')),
  ...routes(['GET'], '/api/stages/{id}/roster', () => import('./stage-roster')),
  ...routes(['GET'], '/api/stages/{id}/issues', () => import('./stage-issues')),
  ...routes(['POST'], '/api/stages/{id}/copy', () => import('./stage-copy')),
  ...routes(['POST'], '/api/stages/{id}/publish', () => import('./stage-publish')),
  ...routes(['POST'], '/api/stages/{id}/unpublish', () => import('./stage-unpublish')),
  // The classroom.
  ...routes(['POST'], '/api/chat/pi', () => import('./chat-pi')),
  ...routes(['POST'], '/api/pbl/v2/evaluate', () => import('./pbl-evaluate')),
  ...routes(['POST'], '/api/pbl/v2/instructor', () => import('./pbl-instructor')),
  ...routes(['POST'], '/api/pbl/v2/open-task', () => import('./pbl-open-task')),
  ...routes(['POST'], '/api/pbl/v2/simulator', () => import('./pbl-simulator')),
  ...routes(['POST'], '/api/pbl/v2/task/update', () => import('./pbl-task-update')),
  // The headless classroom API. `capabilities` comes before the job of that name.
  ...routes(['POST'], '/api/generate-classroom', () => import('./generate-classroom')),
  ...routes(
    ['GET'],
    '/api/generate-classroom/capabilities',
    () => import('./generate-classroom-capabilities'),
  ),
  ...routes(['GET'], '/api/generate-classroom/{jobId}', () => import('./generate-classroom-job')),
  // Who the browser is, and what an earlier build left in it.
  ...routes(['POST'], '/api/identity/claim', () => import('./identity-claim')),
  ...routes(
    ['POST'],
    '/api/identity/legacy-import-binding',
    () => import('./legacy-import-binding'),
  ),
  ...routes(['POST'], '/api/agents/import', () => import('./agents-import')),
  ...routes(['POST'], '/api/model-config/import', () => import('./model-config-import')),
  // Called by the sandbox gateway, not by a browser.
  ...routes(['POST'], '/api/sandbox/preview/resolve', () => import('./sandbox-preview-resolve'), {
    duplex: true,
  }),
  ...routes(['POST'], '/api/sandbox/preview/tunnel', () => import('./sandbox-preview-tunnel'), {
    duplex: true,
  }),
  // Where an account provider sends the browser back to.
  ...routes(['GET'], '/auth/callback', () => import('./chatgpt-callback')),
  ...routes(['GET'], '/oauth/{plan}/callback', () => import('./plan-callback')),
];
