import { randomUUID } from 'node:crypto';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

import { DocumentWriteRefusedError, type RuntimeStore } from '@openmaic/storage';
import type { Queryable } from '@openmaic/storage/document/pg';
import {
  createStorageHttpHandler,
  DEFAULT_SIGNED_URL_TTL_SECONDS,
  type AssetIndirectByteEgress,
} from '@openmaic/storage/server';

import { validateAppScene, validateAppStage } from '@/lib/document-store/validators';
import { createLogger } from '@/lib/logger';
import { configuredAssetByteEgress } from '@/lib/persistence/asset-byte-egress';
import { resolveAssetCollectionGraceMs } from '@/lib/persistence/asset-collection-grace';
import {
  decideDocumentAccess,
  documentRead,
  type DocumentAccess,
} from '@/lib/persistence/document-access';
import { hostAllowsCourseRead } from '@/lib/server/persistence-hooks/course-read';
import { LEGACY_IMPORT_HEADER } from '@/lib/persistence/legacy-import-bindings';
import { runtimeForPersistenceHttp } from '@/lib/persistence/native-chat-log';
import { createOwnerBoundDocumentStore } from '@/lib/persistence/owner-bound-document-store';
import { assetPrincipalForOwner, createOwnerAssetStore } from '@/lib/persistence/owner-assets';
import {
  claimRefusalResponse,
  isSameOriginJsonRequest,
  runPendingClaim,
} from '@/lib/persistence/owner-claim-http';
import {
  isOwnerRetired,
  OWNER_RETIRED,
  OwnerBusyError,
  ownerRetiredResponse,
  retiredCredentialCookies,
} from '@/lib/persistence/owner-merges';
import {
  getServerPersistenceProvider,
  type PersistencePoolFactory,
} from '@/lib/persistence/server-provider';
import { readStageMeta } from '@/lib/persistence/stage-meta';
import { APP_RUNTIME_PAYLOAD_VALIDATORS } from '@/lib/runtime/payload-validators';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import { getPersistenceHooks } from '@/lib/server/persistence-hooks/registry';

export const runtime = 'nodejs';

const ROUTE_PREFIX = '/api/persistence';
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const log = createLogger('Persistence');

function jsonError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

function withHeaders(response: Response, headers: Headers): Response {
  for (const [name, value] of headers.entries()) response.headers.append(name, value);
  return response;
}

/**
 * `GET /api/persistence/learner-key`: the runtime learner key the server
 * derives for this request's owner, so the browser can address its own runtime
 * sessions (the runtime contract names the learner key in paths and bodies).
 * The key is the owner id, which owner-scoped responses already carry
 * (folders report it as `userKey`), so this discloses nothing new; it is
 * uncacheable because it is per owner.
 */
const LEARNER_KEY_PATH = '/learner-key';

function learnerKeyResponse(ownerId: string, responseHeaders: Headers): Response {
  const response = Response.json(
    { learnerKey: ownerId },
    { status: 200, headers: { 'cache-control': 'private, no-store' } },
  );
  return withHeaders(response, responseHeaders);
}

/**
 * Redirect egress and the collection grace must agree: a signed URL that
 * outlives its object turns a valid read into an object-store error. The
 * handler enforces that invariant itself, on the grace passed here, and this
 * grace is resolved by the collector's own parser so both components run on one
 * number.
 *
 * A grace too short for the default lifetime degrades to direct egress with a
 * loud warning rather than failing initialization: the asset backend is
 * optional, and its misconfiguration must never take document and runtime
 * traffic down with it.
 */
function indirectEgressWithinGrace(
  egress: 'redirect' | undefined,
): AssetIndirectByteEgress | undefined {
  if (egress !== 'redirect') return undefined;
  const collectionGraceMs = resolveAssetCollectionGraceMs();
  if (collectionGraceMs < DEFAULT_SIGNED_URL_TTL_SECONDS * 1000 * 10) {
    console.warn(
      `ASSET_BYTE_EGRESS=redirect requires ASSET_COLLECTION_GRACE_MS to be at least ten times ` +
        `the signed URL lifetime (${DEFAULT_SIGNED_URL_TTL_SECONDS}s); got ${collectionGraceMs}ms. ` +
        `Falling back to direct byte egress.`,
    );
    return undefined;
  }
  return { mode: 'redirect', collectionGraceMs };
}

/**
 * The asset id of `PUT /assets/{id}/content`, decoded the way the storage
 * handler decodes the path it routes (a leading slash dropped, each segment
 * percent-decoded). The handler has already matched and decoded this path
 * before admission runs, so a failure here cannot happen in practice.
 */
function routedAssetId(url: string | undefined): string | undefined {
  const parts = (url ?? '/').split('#', 1)[0]!.split('/');
  if (parts[0] === '') parts.shift();
  try {
    return parts[1] === undefined ? undefined : decodeURIComponent(parts[1]);
  } catch {
    return undefined;
  }
}

/**
 * Where the upload-admission hook leaves the answer it wants sent. The package
 * handler can only answer its own `403` when admission is refused, so the
 * route substitutes the host's `Response` for it (see `handlePersistenceRequestInner`).
 */
interface AssetAdmission {
  refusal?: Response;
}

/** The runtime contract's learner merge route, as this route sees it. */
const LEARNER_MERGE_PATH = '/runtime/learners/merge';

/**
 * Whether `principal` may merge runtime learner `from` into `to`: only its own
 * pending claim into itself, from a non-anonymous principal, on a same-origin
 * JSON request (the merge acts on cookies; see `isSameOriginJsonRequest`).
 */
function mayMergeLearner(
  principal: OwnerPrincipal,
  request: Request,
  fromLearnerKey: string,
  toLearnerKey: string,
): boolean {
  return (
    principal.kind !== 'anonymous' &&
    principal.pendingClaim?.fromOwnerId === fromLearnerKey &&
    toLearnerKey === principal.ownerId &&
    isSameOriginJsonRequest(request)
  );
}

/**
 * The runtime store the handler gets, with its learner merge replaced by a
 * claim: a runtime-only re-key would move an owner's sessions and leave its
 * courses, folders and media behind under an id nothing retires. Reached only
 * after `authorizeMerge` allowed it; the canonical spelling of the route is
 * answered before the handler (`handleLearnerMerge`) so refusals get their own
 * status codes, and this covers any other spelling the handler routes.
 */
function mergeThroughClaim(store: RuntimeStore, principal: OwnerPrincipal): RuntimeStore {
  return {
    ...store,
    mergeLearner: async () => {
      const outcome = await runPendingClaim(principal);
      if (!outcome.ok) {
        // Typed, so the handler answers them as the claim endpoint does
        // (`503` for a busy claim, `403` with the refusal's code otherwise)
        // rather than as an internal error.
        if (outcome.refusal === 'OWNER_BUSY') throw new OwnerBusyError();
        throw new DocumentWriteRefusedError('', outcome.refusal, outcome.message);
      }
      return outcome.result.status === 'claimed' ? (outcome.result.moved.runtime ?? 0) : 0;
    },
  };
}

/**
 * `POST /runtime/learners/merge` for this app: the runtime contract's shape
 * (`{ fromLearnerKey, toLearnerKey }` in, `{ moved }` out), performed as a
 * claim, with the claim endpoint's refusals and cookie handling.
 */
async function handleLearnerMerge(
  request: Request,
  principal: OwnerPrincipal,
  responseHeaders: Headers,
): Promise<Response> {
  let body: { fromLearnerKey?: unknown; toLearnerKey?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return withHeaders(
      jsonError(400, 'VALIDATION_FAILED', 'request body must be JSON'),
      responseHeaders,
    );
  }
  if (
    typeof body !== 'object' ||
    body === null ||
    typeof body.fromLearnerKey !== 'string' ||
    typeof body.toLearnerKey !== 'string' ||
    !mayMergeLearner(principal, request, body.fromLearnerKey, body.toLearnerKey)
  ) {
    return withHeaders(
      jsonError(403, 'FORBIDDEN_LEARNER', 'only your own pending claim can be merged'),
      responseHeaders,
    );
  }
  const outcome = await runPendingClaim(principal);
  for (const cookie of outcome.setCookies) responseHeaders.append('Set-Cookie', cookie);
  if (!outcome.ok) return claimRefusalResponse(outcome, responseHeaders);
  const moved = outcome.result.status === 'claimed' ? (outcome.result.moved.runtime ?? 0) : 0;
  return withHeaders(Response.json({ moved }, { status: 200 }), responseHeaders);
}

/**
 * The largest media file a browser may store: what a PowerPoint of the default
 * upload size can hold, so that the exported course can be imported again. A
 * write is held in memory whole, several times over, so this is no larger.
 */
const MAX_ASSET_BYTES = 50 * 1024 * 1024;

/** Methods that only read; every other method may write under the owner. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

async function createPersistenceHandler(
  connectionString: string,
  principal: OwnerPrincipal,
  access: DocumentAccess,
  request: Request,
  admission: AssetAdmission,
  poolFactory?: PersistencePoolFactory,
): Promise<RequestListener> {
  const { ownerId } = principal;
  const { pool, runtimeStore, assetStore, withTransaction, assetStoreIn } =
    await getServerPersistenceProvider(connectionString, poolFactory);
  const hooks = getPersistenceHooks();
  const documentStore = createOwnerBoundDocumentStore({
    pool,
    ownerId,
    principal,
    validateScene: validateAppScene,
    validateStage: validateAppStage,
  });
  const beforeAssetAllocate = hooks.beforeAssetAllocate;
  // One identity for all three contracts, resolved server-side by the owner
  // identity seam (lib/server/identity/) for this request:
  //
  // - Documents are only read here, by whoever has the id of the course.
  // - Runtime sessions are partitioned by learner key, and the learner key IS
  //   the owner id. Nothing the client sends chooses it: a request that names
  //   another learner's partition in its path or body answers 403
  //   FORBIDDEN_LEARNER from the handler, and a session another learner holds
  //   answers 404. The browser learns its key from GET /api/persistence/learner-key.
  // - Assets are partitioned per owner (lib/persistence/owner-assets.ts), so
  //   quota is per owner and replace/delete reach only the owner's own entries
  //   (plus legacy shared entries only their courses reference). Reads stay
  //   capability-by-id for committed media a live course references, so
  //   viewers of a course keep loading its media.
  //
  // Reclamation is not scheduled from here, and must not be: a route module
  // has no once-per-process guarantee and no shutdown hook. AssetCollector
  // runs from instrumentation.ts instead, over the byte store this same
  // lib/persistence/asset-byte-store selection produces, so the collector
  // always deletes through the layer the request path wrote through. The
  // document store this handler mounts is the other half of that mechanism:
  // createOwnerBoundDocumentStore builds it with reference tracking on, which
  // is what gives the entry pass something to read.
  const assetPrincipal = assetPrincipalForOwner(ownerId);
  const byteEgress = indirectEgressWithinGrace(
    configuredAssetByteEgress(process.env.ASSET_BYTE_EGRESS),
  );
  const guardedRuntimeStore = mergeThroughClaim(
    // The header is only there once `withRequestOwner` has checked its binding.
    runtimeForPersistenceHttp(runtimeStore, pool, {
      importing: request.headers.has(LEGACY_IMPORT_HEADER),
    }),
    principal,
  );
  return createStorageHttpHandler(guardedRuntimeStore, documentStore, {
    authenticate: async (request) => {
      if (request.url?.startsWith('/assets')) return assetPrincipal;
      return { learnerKey: ownerId };
    },
    // Upload admission. The package calls this after it has matched the asset
    // route and method and before it reads the body. POST is accepted only on
    // the collection route and PUT only on the content route, so the method
    // alone says which byte-storing operation this is -- by the package's own
    // routing, whatever spelling the path used -- and nothing has been stored
    // or counted against the quota yet.
    ...(beforeAssetAllocate === undefined
      ? {}
      : {
          authorizeAssets: async (_assetPrincipal: unknown, req: IncomingMessage) => {
            const operation =
              req.method === 'POST' ? 'create' : req.method === 'PUT' ? 'replace' : undefined;
            if (operation === undefined) return true;
            const assetId = operation === 'replace' ? routedAssetId(req.url) : undefined;
            const refusal: unknown = await beforeAssetAllocate(principal, {
              operation,
              ...(assetId === undefined ? {} : { assetId }),
              method: request.method,
              url: request.url,
              headers: request.headers,
            });
            if (refusal === undefined) return true;
            if (!(refusal instanceof Response)) {
              throw new Error(
                `Persistence hooks ${hooks.name}: beforeAssetAllocate must resolve undefined or a Response`,
              );
            }
            admission.refusal = refusal;
            return false;
          },
        }),
    // The runtime contract's learner merge is a claim: it is allowed only
    // from the anonymous owner this request presents beside a non-anonymous
    // one (its pendingClaim) into that owner, and it moves everything the
    // anonymous owner holds, not only runtime sessions (see
    // `mergeThroughClaim` below and lib/persistence/owner-claims.ts).
    authorizeMerge: async (_runtimePrincipal, fromLearnerKey, toLearnerKey) =>
      mayMergeLearner(principal, request, fromLearnerKey, toLearnerKey),
    authorizeAdmin: async () => false,
    authorizeDocuments: async () => access === 'allow',
    validateScene: validateAppScene,
    validateStage: validateAppStage,
    payloadValidators: APP_RUNTIME_PAYLOAD_VALIDATORS,
    assetStore: createOwnerAssetStore(assetStore, {
      ownerId,
      reader: principal,
      queryable: pool,
      transactions: { withTransaction, storeIn: assetStoreIn },
    }),
    ...(byteEgress === undefined ? {} : { byteEgress }),
    maxAssetBytes: MAX_ASSET_BYTES,
    // With room for the metadata and the multipart framing.
    maxRequestBytes: MAX_ASSET_BYTES + 1024 * 1024,
  });
}

function isDocumentPath(path: string): boolean {
  return path === '/documents' || path.startsWith('/documents/');
}

function routeRelativePath(request: Request): string {
  const pathname = new URL(request.url).pathname;
  return pathname.startsWith(ROUTE_PREFIX) ? pathname.slice(ROUTE_PREFIX.length) || '/' : pathname;
}

function nodeRequest(request: Request): IncomingMessage {
  const url = new URL(request.url);
  const pathname = url.pathname.startsWith(ROUTE_PREFIX)
    ? url.pathname.slice(ROUTE_PREFIX.length) || '/'
    : url.pathname;
  const body = request.body
    ? Readable.fromWeb(
        request.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
      )
    : Readable.from([]);
  return Object.assign(body, {
    method: request.method,
    url: `${pathname}${url.search}`,
    headers: Object.fromEntries(request.headers.entries()),
  }) as IncomingMessage;
}

function setHeaders(target: Headers, source: Record<string, string | number | string[]>): void {
  for (const [name, value] of Object.entries(source)) {
    if (Array.isArray(value)) {
      for (const item of value) target.append(name, item);
    } else {
      target.set(name, String(value));
    }
  }
}

type ResponseCallback = () => void;

function responseEncoding(encodingOrCallback?: BufferEncoding | ResponseCallback): BufferEncoding {
  const encoding = typeof encodingOrCallback === 'string' ? encodingOrCallback : 'utf8';
  if (!Buffer.isEncoding(encoding)) {
    // Let Buffer produce Node's ERR_UNKNOWN_ENCODING TypeError.
    Buffer.from('', encoding);
  }
  return encoding;
}

function responseCallback(
  encodingOrCallback?: BufferEncoding | ResponseCallback,
  callback?: ResponseCallback,
): ResponseCallback | undefined {
  return typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
}

function suppressesResponseBody(request: Request, status: number): boolean {
  return request.method === 'HEAD' || status === 204 || status === 205 || status === 304;
}

function runNodeHandler(handler: RequestListener, request: Request): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let status = 200;
    const headers = new Headers();
    let headersSent = false;
    // Buffered as bytes rather than as a string. A handler may end with a
    // `Uint8Array`, which `ServerResponse.end` accepts and which is not
    // necessarily valid UTF-8; decoding it would replace every unpaired byte
    // with U+FFFD and silently corrupt the response.
    const body: Buffer[] = [];

    const appendChunk = (chunk: string | Uint8Array, encoding: BufferEncoding) => {
      body.push(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : Buffer.from(chunk));
    };

    const response = {
      get headersSent() {
        return headersSent;
      },
      writeHead(
        statusCode: number,
        statusMessageOrHeaders?: string | Record<string, string | number | string[]>,
        outgoingHeaders?: Record<string, string | number | string[]>,
      ) {
        status = statusCode;
        headersSent = true;
        const values =
          typeof statusMessageOrHeaders === 'string' ? outgoingHeaders : statusMessageOrHeaders;
        if (values) setHeaders(headers, values);
        return this;
      },
      write(
        chunk: string | Uint8Array,
        encodingOrCallback?: BufferEncoding | ResponseCallback,
        callback?: ResponseCallback,
      ) {
        // `write` is part of the `ServerResponse` surface this object claims to
        // implement. Omitting it made any chunked handler a runtime TypeError
        // that the `as unknown as ServerResponse` cast hid from the compiler.
        headersSent = true;
        appendChunk(chunk, responseEncoding(encodingOrCallback));
        const done = responseCallback(encodingOrCallback, callback);
        if (done) process.nextTick(done);
        return true;
      },
      end(
        chunkOrCallback?: string | Uint8Array | ResponseCallback,
        encodingOrCallback?: BufferEncoding | ResponseCallback,
        callback?: ResponseCallback,
      ) {
        headersSent = true;
        const chunk = typeof chunkOrCallback === 'function' ? undefined : chunkOrCallback;
        const done =
          typeof chunkOrCallback === 'function'
            ? chunkOrCallback
            : responseCallback(encodingOrCallback, callback);
        if (chunk !== undefined) appendChunk(chunk, responseEncoding(encodingOrCallback));
        resolve(
          new Response(
            suppressesResponseBody(request, status) || body.length === 0
              ? undefined
              : Buffer.concat(body),
            {
              status,
              headers,
            },
          ),
        );
        if (done) process.nextTick(done);
        return this;
      },
      destroy(error?: Error) {
        reject(error ?? new Error('Persistence HTTP handler destroyed the response'));
        return this;
      },
    } as unknown as ServerResponse;

    try {
      handler(nodeRequest(request), response);
    } catch (error) {
      reject(error);
    }
  });
}

interface PersistenceRequestDeps {
  poolFactory?: PersistencePoolFactory;
}

function persistenceRequestId(request: Request): string {
  const upstream = request.headers.get('x-request-id')?.trim();
  return upstream && REQUEST_ID_PATTERN.test(upstream) ? upstream : randomUUID();
}

async function responseErrorCode(response: Response): Promise<string> {
  if (!response.headers.get('content-type')?.includes('application/json')) return '-';
  const payload = (await response
    .clone()
    .json()
    .catch(() => undefined)) as { error?: { code?: unknown } } | undefined;
  return typeof payload?.error?.code === 'string' ? payload.error.code : '-';
}

export async function handlePersistenceRequest(
  request: Request,
  deps: PersistenceRequestDeps = {},
): Promise<Response> {
  const requestId = persistenceRequestId(request);
  const response = await handlePersistenceRequestInner(request, deps);
  if (response.status >= 500) {
    const path = new URL(request.url).pathname;
    const code = await responseErrorCode(response);
    log.error(`${request.method} ${path} -> ${response.status} ${code} (requestId=${requestId})`);
  }
  response.headers.set('x-request-id', requestId);
  return response;
}

async function handlePersistenceRequestInner(
  request: Request,
  deps: PersistenceRequestDeps,
): Promise<Response> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    return jsonError(404, 'PERSISTENCE_NOT_CONFIGURED', 'server persistence not configured');
  }

  return withRequestOwner(request, async (principal, responseHeaders) => {
    const { ownerId } = principal;
    try {
      const path = routeRelativePath(request);
      if (path === LEARNER_KEY_PATH) {
        return request.method === 'GET'
          ? learnerKeyResponse(ownerId, responseHeaders)
          : withHeaders(
              jsonError(405, 'METHOD_NOT_ALLOWED', 'learner-key accepts GET only'),
              responseHeaders,
            );
      }
      if (path === LEARNER_MERGE_PATH && request.method === 'POST') {
        return await handleLearnerMerge(request, principal, responseHeaders);
      }
      if (isDocumentPath(path) && !READ_METHODS.has(request.method)) {
        const refused = jsonError(
          405,
          'METHOD_NOT_ALLOWED',
          'courses are read here and written through /api/v1/courses',
        );
        refused.headers.set('allow', 'GET');
        return withHeaders(refused, responseHeaders);
      }
      // A request that still presents an identity a claim retired writes
      // nothing: its work lives in the account now. What makes that exact is
      // the fence inside every create transaction (documents, folders, asset
      // allocations, runtime sessions), which answers `403 OWNER_RETIRED`
      // itself. This check only answers the common case up front with the
      // same status for every write, including writes by id to rows that
      // moved (which would otherwise read as not found). It costs nothing for
      // an owner that cannot be retired (see `isOwnerRetired`).
      if (!READ_METHODS.has(request.method)) {
        const { pool } = await getServerPersistenceProvider(connectionString, deps.poolFactory);
        if (await isOwnerRetired(pool as unknown as Queryable, ownerId)) {
          return withHeaders(ownerRetiredResponse(), responseHeaders);
        }
      }
      // Refused unless it is a read this route answers: the storage handler
      // behind it would also write.
      let access: DocumentAccess = 'forbid';
      if (isDocumentPath(path)) {
        const { pool } = await getServerPersistenceProvider(connectionString, deps.poolFactory);
        const courseId = documentRead(request.method, path);
        let courseOwnerId: string | undefined;
        access = await decideDocumentAccess(courseId, async (stageId) => {
          const meta = await readStageMeta(pool, stageId);
          courseOwnerId = meta?.ownerId;
          return meta;
        });
        // The store refuses too, but a page it does not find answers otherwise
        // than a course that does not exist.
        if (access === 'allow' && courseId !== undefined && courseOwnerId !== undefined) {
          const course = { courseId, ownerId: courseOwnerId };
          if (!(await hostAllowsCourseRead(principal, course))) access = 'not-found';
        }
      }

      const admission: AssetAdmission = {};
      const handled =
        access === 'not-found'
          ? jsonError(404, 'DOCUMENT_NOT_FOUND', '@openmaic/storage: document not found')
          : await runNodeHandler(
              await createPersistenceHandler(
                connectionString,
                principal,
                access,
                request,
                admission,
                deps.poolFactory,
              ),
              request,
            );
      const answered = admission.refusal ?? handled;
      // A write the fence refused inside its transaction: drop the retired
      // credential, as the up-front answer above does.
      if (answered.status === 403 && (await responseErrorCode(answered)) === OWNER_RETIRED) {
        for (const cookie of retiredCredentialCookies())
          responseHeaders.append('Set-Cookie', cookie);
      }
      return withHeaders(answered, responseHeaders);
    } catch (error) {
      console.error('Embedded persistence route initialization failed', error);
      return withHeaders(
        jsonError(500, 'PERSISTENCE_INIT_FAILED', 'server persistence initialization failed'),
        responseHeaders,
      );
    }
  });
}

export const GET = (request: Request) => handlePersistenceRequest(request);
export const POST = (request: Request) => handlePersistenceRequest(request);
export const PUT = (request: Request) => handlePersistenceRequest(request);
export const PATCH = (request: Request) => handlePersistenceRequest(request);
export const DELETE = (request: Request) => handlePersistenceRequest(request);
