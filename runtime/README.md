# Runtime

The OpenMAIC Runtime kernel: one Node process that serves every client (the
web app, the `openmaic` CLI, later desktop and embedded clients) through one
public contract. See [#2605](https://github.com/THU-MAIC/OpenMAIC/issues/2605)
for the plan.

```
runtime/
├── main.ts          The process entry
├── run.mjs          `pnpm runtime`: starts the build of it
├── bundle.mjs       Which build that is; builds again when the sources changed
├── start.ts         startRuntime({ identity }): workers + HTTP + connection file
├── extensions.ts    The type of a host's identity
├── server/          Transport and authentication
│   ├── http.ts      Node HTTP listener: authenticate, route, call the handler
│   ├── request.ts   Reads and checks the body, the query, the Idempotency-Key and the cursor
│   ├── sse.ts       Writes a handler's frames as server-sent events
│   ├── router.ts    Method + path → operation, from the contract's table
│   ├── handler.ts   The transport-independent handler interface
│   ├── auth.ts      Local token first, then the registered identity
│   ├── service-key.ts  The default identity: the service key plus a forwarded principal
│   ├── local-owner.ts  Who the local token acts as
│   ├── config.ts    Listen address, port, connection file
│   └── connection-file.ts
├── handlers/        One module per resource (capabilities, generations, courses, folders, sessions, materials, imports, exports, model settings, sandbox settings, skills, agents, usage, plans, notifications, profile and preferences)
└── contract/        The public contract: TypeBox schemas → OpenAPI + TypeScript SDK
    ├── schema/      One module per area
    ├── routes.ts    Every operation: method, path, parameters, body, answer
    ├── codegen.ts   Builds the OpenAPI document and the SDK from routes.ts
    ├── build.ts     `pnpm gen:runtime-contract` / `pnpm check:runtime-contract`
    └── generated/   openapi.json and sdk.ts; committed, never edited by hand
```

Business logic stays in `lib/server/**` for now; handlers call it directly and
only convert between it and the contract's shapes.

The `openmaic` command line lives in [`cli/`](../cli/README.md). It is a client:
it imports the generated SDK and nothing else from here.

## The web app

The web app is a client too. Its pages use the generated SDK against
`/api/v1/*`, and the web server forwards those requests to a Runtime over HTTP
(`lib/server/runtime-forward/`, `app/api/v1/[...path]/route.ts`). The web server
does not start without `OPENMAIC_RUNTIME_URL` and `OPENMAIC_RUNTIME_SERVICE_KEY`:

- **By default the launcher sets them.** `pnpm dev`, `pnpm start` and the Docker
  image start the Runtime, then the web server with its address and a key that
  exists in memory only ([`launcher/`](../launcher/README.md)).
- **With `OPENMAIC_RUNTIME_URL` in the configuration** they start the web server
  alone, and the operator runs `pnpm runtime`.

Hot reloads of `next dev` do not reach the Runtime: restart it after a change to
what it runs.

What the forwarder does:

- It resolves the owner with the web app's own identity methods, as every other
  route does, and sends that owner as principal with the service key. A session
  cookie the resolution mints or renews is on every answer.
- It passes the contract's operations only, with their own parameters and
  headers (`accept`, `idempotency-key`, `last-event-id`), and the body up to the
  operation's limit. A `POST` from another site's page is refused (`403`),
  and so is reading a plan or its shop, which spends the owner's credential.
- For commands that consult a host's admission hooks (`authorizeStart`,
  `authorizeExport`, `authorizeSessionTurn`, `authorizePblTeaching`,
  `authorizeUpload`) or synchronous service-call hooks, it also passes the
  browser's other headers except `authorization`, `proxy-authorization`,
  `cookie`, `x-openmaic-principal`, hop-by-hop headers and what describes the
  browser's own connection (`host`, `content-length`, `content-encoding`,
  `accept-encoding`, `expect`).
- It answers `503 RUNTIME_UNAVAILABLE` with `Retry-After` while the Runtime
  cannot be reached or refuses the key, and works again as soon as it is back.
- Streams are passed on as they arrive, and closing the page closes the stream
  at the Runtime. A stream also ends within about 30 seconds after the browser is
  signed out or signed in as another owner.

The headless `POST /api/generate-classroom` and its poll call the Runtime too, and
answer in an envelope of their own (`lib/server/generate-classroom-job.ts`).

The course list, and renaming, moving and deleting courses and folders, go
through one client, `lib/course-library-client.ts`. It reads every page of the
list before it answers, and sends a command whose answer was lost once more with
the same `Idempotency-Key`. Opening a course still uses
`/api/persistence/**` and `/api/stages/{id}/**`; saving one goes through
`POST /v1/courses/{id}/edit` and adding one with its content through
`POST /v1/courses/{id}/create` (`lib/course-saving`). There is no other way to
write what is in a course over HTTP: `/api/persistence/documents/**` answers reads
and 405 to everything else.

The skills (`lib/workbench/agent-skills-client.ts`), the custom agents
(`lib/orchestration/registry/client.ts`), the usage page and what a generation can
use are read and changed through the SDK as well. Two routes beside them stay:
`/api/agents/import` takes the agents an earlier build kept in the browser, once,
and `/api/generate-classroom/capabilities` is the headless API's form of
`GET /v1/generation-options`, and asks the Runtime for it.

A page holds one notification stream (`lib/owner-notifications-client.ts`), and
the course lists, the open course, the generation that produces it and the model
settings share it. The model settings hold it on every page that has read them,
for as long as the page is visible.
An open course that is named reads its snapshot and then only the scenes whose
`seq` moved; its generation, when named, reads its events up to `caught_up` and
closes them again. Only the generation preview holds the event stream of its
generation instead. Whatever the stream says, the courses and the generation are
also read at least every 30 seconds, which is all that is left while the stream
is refused or the Runtime is away.

The learner's profile and the settings that belong to a person rather than to a
device (`PERSON_FIELDS` of `lib/store/settings.ts`) are the `profile` and the
`preferences` (`lib/owner-settings/`). Their stores show the browser's copy at
once and while the Runtime is away, and remember what the server had, so a field
that differs is a change not saved yet: a read never overwrites one, and a save
sends nothing else. An owner without them (`404`) keeps them in the browser.

## The build

`pnpm runtime` and `pnpm openmaic serve` run a bundle, `dist/runtime/`, not the
sources: loading some 3000 modules one by one took 5 to 45 seconds.
`scripts/build-runtime.mjs` (`pnpm build:runtime`, also part of `pnpm build`)
writes it with esbuild.

- **After a change** the next start builds again first, so there is no command to
  remember: restart it. It compares the time and size of every file of this
  repository the build read, and the content where those differ, together with
  `package.json`, the lock file and the installed packages. As before, a change in
  `packages/*/src` counts once that package is built.
- **Without esbuild or the sources** (an image, an installation of the production
  dependencies) it runs the build there is, and names the command when there is
  none.
- **Each build is a directory of its own**, named in `current.json` once it is
  whole. A later build removes the ones no process uses.
- **Not in the bundle**: the packages in `EXTERNAL_PACKAGES`, loaded from
  `node_modules`, and what is read from the project directory (`skills/`,
  `lib/prompts/`, the document parser, `openmaic.yml`).
- **Worker threads** are built beside it. Start one as
  `new Worker(join(process.cwd(), 'lib/….mjs'), …)`, which this build and Next's
  both recognize; any other form fails the build.
- **A host's hooks** are in it: `host/server.ts` is part of the start
  ([Hosting](../packages/docs/content/docs/hosting.mdx#the-host-directory)). A host
  that passes options to `startRuntime()` starts it from an entry of its own:
  `node scripts/build-runtime.mjs host/main.ts`. `pnpm runtime` then starts it, and
  builds it again when it changed.

## Running and connecting

`pnpm runtime` starts the background workers and the HTTP listener in one
process; `pnpm openmaic serve` does the same unless one is already running. It needs the same configuration as the web server (database, data
directory, instance secret, model configuration).

| Setting | Default | Meaning |
| --- | --- | --- |
| `OPENMAIC_RUNTIME_HOST` | `127.0.0.1` | Listen address. A non-loopback address needs a credential for remote callers (the service key, or a host identity that checks one); otherwise the runtime refuses to start |
| `OPENMAIC_RUNTIME_PORT` | `0` | Listen port; `0` picks a free one |
| `OPENMAIC_RUNTIME_CONNECTION_FILE` | `data/runtime/connection.json` | Where the connection file is written |
| `OPENMAIC_RUNTIME_SERVICE_KEY` | unset | The service key (at least 32 characters) |

Every request is authenticated before it is routed. A missing or wrong
credential answers `401 UNAUTHENTICATED` with no details.

**Local token.** At startup the runtime generates a fresh token and writes it,
with its address, to the connection file (mode 0600, replaced atomically,
removed on exit). `Authorization: Bearer <token>` acts as the owner of this
installation. That owner is the one `lib/server/identity` already uses for a
personal installation: the single-user owner with `OWNER_SINGLE_USER=true`
(`OWNER_SINGLE_USER_ID`, default `local`), or the shared owner with
`PERSISTENCE_SHARED_OWNER_ID`. Otherwise it is `local`, the single-user default
id, so turning single-user mode on later shows the same library on the web. The
local token is accepted on every listener; treat the connection file as a
secret. A local-token request that also names a principal is refused.

**Service key.** A trusted service (the web app) sends
`Authorization: Bearer <OPENMAIC_RUNTIME_SERVICE_KEY>` and names the owner it
resolved with its own identity methods in `x-openmaic-principal` (base64url
JSON of a contract `Principal`). The runtime trusts that header only together
with the correct key, and refuses a malformed one.

**One file, several runtimes.** Several runtimes on one data directory, each next
to a web server for example, use the same connection file. They serve the
same database, so any of them will do for a client, and the file always names
one that runs: a runtime that starts leaves the file of one that answers alone;
one that stops removes only its own; and every running one checks the file every
5 seconds and writes its own when the file is missing, or when the runtime it
names neither answers nor touched it for 30 seconds (it was killed). A file that
cannot be written is logged and tried again; it does not stop the runtime.

**Extension points.** `startRuntime({ identity })` takes a host's identity,
which decides every request that does not carry the local token; the default is
the service key. Everything else a host adds is a hook it registers at startup:

- the [generation run hooks](../packages/docs/content/docs/hosting.mdx#generation-run-hooks)
  admit a start (`authorizeStart`), surround every execution (`wrapExecution`)
  and hear how a run went (`onRunEvent`). The session (`authorizeSessionTurn`),
  project teaching (`authorizePblTeaching`), upload (`authorizeUpload`)
  and material (`authorizeMaterial`) hooks are
  registered with them;
- the [persistence hooks](../packages/docs/content/docs/hosting.mdx#host-extension-hooks)
  admit the creation of a course and hear of it (`courses`), add to the library
  (`library`), admit asset uploads (`beforeAssetAllocate`) and replace the asset
  byte store (`configureAssetByteStore`).

The generation run hooks (`lib/server/generation-run-hooks`) keep working:
`authorizeStart` is asked for a start through the kernel too, with the origin
`generation-runs`, before the transaction that creates the run, which gets the
`runId` the hook was told, and before a confirmed outline or a Retry puts a run
back to work. Its `request` carries the caller's headers without
`authorization` and `x-openmaic-principal`: the transport removes the
runtime's own credentials before any handler sees the headers.
`authorizeSessionTurn` is asked before each message to the agent,
`authorizePblTeaching` before a learner queues new teaching in a guided project
or role-play and `authorizeUpload` before an upload is registered. Hooks are
registered where both processes run them; [Hosting](../packages/docs/content/docs/hosting.mdx#registering-hooks-in-both-processes)
says which process asks which hook.

**Unattended course creation (the `agent-loop` mode).** Unattended course
creation is the `agent-loop` mode of `/api/generate-classroom`, not a separate
server entry point. The same endpoint also serves the classic generation-run
mode; when the body has no `mode` field or `mode: "classic"`, it behaves as
before.

- `POST /api/generate-classroom` with
  `{ mode: "agent-loop", requirement, operationId, stageId?, timeBudgetMs? }`.
  The request owner is the owner resolved for the request (the same as the
  classic mode). `operationId` is the job id (1–128 letters, digits, `_` or
  `-`); repeating the same submission after a lost reply replays the accepted
  operation and returns the same job. `stageId` is an optional unused course
  id. `timeBudgetMs` is the wall-clock budget of the whole operation: the API
  accepts an integer from 60 000 to 7 200 000 ms and uses 1 800 000 ms when
  the field is omitted. The API stores the deadline in the
  session's immutable `executionPolicy` together with the single-course grant
  (`policy`, `authorizationRef`, `operationId`, `mode: "create"`).
  `materialIds` is refused in this mode; unknown fields are refused too.
  202 answers the agent-loop job view. 400 `INVALID_REQUEST` /
  `MISSING_REQUIRED_FIELD` for a body it cannot accept, 403 `FORBIDDEN` when
  the host grant refuses the operation, 409 `CONFLICT` for a reused operation
  or course id, 503 `RUNTIME_UNAVAILABLE` when the runtime or the host
  authorization check is unavailable.
- `GET /api/generate-classroom/:jobId` polls either mode. A `run-…` id is a
  classic generation run. Any other id is looked up as an agent-loop operation
  of the request owner; a missing or foreign one is the same 404 as an unknown
  job. The agent-loop job view is `{ jobId, mode: "agent-loop", sessionId,
  courseId, status, step, progress, message, pollUrl, pollIntervalMs,
  result?, error?, errorCode?, retryable, done }`. `status` is `queued`,
  `running`, `succeeded` or `failed`; `result` on success is
  `{ classroomId, url, scenesCount, summary }`, where `summary` counts
  `slides`, `quizzes`, `interactive`, `images`, `speech`, `voiced`,
  `imageEnabled` and `ttsEnabled`. Failures carry `errorCode`:
  `COURSE_TASK_TIMEOUT` (the time budget ran out before the course passed
  validation), `COURSE_TASK_INCOMPLETE` (the course still failed validation
  after the feedback rounds), `TASK_CANCELLED` (the session was cancelled),
  `TASK_FORBIDDEN` (the host revoked execution authorization),
  `TASK_AUTHORIZATION_UNAVAILABLE` (the host check failed) or
  `COURSE_TASK_FAILED` (any other termination; a failed session whose recorded
  error is an upper-case code is reported with that code). A queued operation
  past its deadline is reported timed out; a running one is left to the worker,
  whose next check settles it as `COURSE_TASK_TIMEOUT`. `retryable` is always
  false.
- The runner process validates and commits the course (`unattended.ts`,
  reached through the API layer's session). When the agent's turn ends,
  the saved pages are checked structurally (`validateAppScene`), for quiz
  content gaps, interactive restrictions and saved media references. A valid
  course is committed (outline `generationComplete: true`) and the operation
  succeeds with the receipt. An invalid course is fed back to the agent as a
  follow-up prompt listing the problems, up to three rounds inside the same
  session (restricted sessions accept no second user message); after that the
  operation fails with `COURSE_TASK_INCOMPLETE`. Every model request and tool
  call re-checks the host grant and the deadline; a revoked grant fails with
  `TASK_FORBIDDEN`, an exceeded deadline with `COURSE_TASK_TIMEOUT`.
- The host registers `configureCourseTaskHost` (from
  `@/lib/server/agent-loop-job`) before starting the Runtime on each worker
  that should claim agent-loop sessions; other workers keep claiming ordinary
  sessions. The host still owns authentication and authorization:
  `selectPolicy(principal, task)` returns `null` to refuse or
  `{ policy: "single-course-v1", authorizationRef }` (a non-secret reference);
  `authorizeExecution(binding)` must check the current grant for the bound
  owner, operation, session and course on every call, including after a
  worker restart; `authorizeScriptedInteractive(binding)` and
  `authorizeMedia(binding, "image" | "tts")` opt in per binding. The binding
  is `{ ownerId, operationId, sessionId, stageId, mode: "create",
  authorizationRef, policy }`.
- The workbench runner uses direct page authoring and built-in skills.
  Personal skills, libraries, follow-ups and dynamic tools are unavailable.
  Images and synthesized narration require `authorizeMedia` and a configured
  provider. Scripted interactive pages must carry a `Content-Security-Policy`
  meta tag in their head, before any script, style or link element, that blocks
  network access under browser CSP rules
  (`default-src 'none'`, `form-action 'none'`, `base-uri 'none'`, plus e.g.
  `style-src 'unsafe-inline'` for inline styles, no permissive
  duplicate, element-specific or reporting directives); the page is rejected
  otherwise, because any player renders it in an iframe. The workbench
  player additionally loads pages that pass this check inside a wrapper whose
  CSP restricts `frame-src` to inline documents and whose nested sandboxed
  frame omits popups, so a page script cannot navigate the frame to the
  network.
  Only enable `authorizeScriptedInteractive` for isolated playback that runs
  untrusted scripts in an opaque origin, blocks network access and navigation,
  and offers no privileged bridge.

Handlers only see a transport-independent context (`server/handler.ts`), so
another transport can be added without touching them. A stream operation
answers an ordered sequence of frames, and the context carries an abort signal;
only `server/sse.ts` knows how a frame is written. Operations the contract
defines but no handler serves yet answer `501 NOT_IMPLEMENTED`, and
`GET /v1/capabilities` lists only the features that are served.

## The contract

Each business area is a resource: `generations`, `courses`, `folders`,
`sessions`, `materials` with `material-folders`, `imports`, `exports`, `skills`, `agents`,
`profile` and `preferences`. They follow the same pattern
([speech](#speech-in-the-contract) keeps nothing and does not), except that an owner has one
`profile` and one `preferences`: `GET /v1/profile` answers it whole, and
`POST /v1/profile/update` changes the fields it names.

| Operation | Shape |
| --- | --- |
| `GET /v1/capabilities` | Contract and runtime versions, enabled features, the caller's principal |
| Commands | One `POST` per action, each with its own body schema. Every command takes an `Idempotency-Key` header: a key is accepted once, and repeating it answers the original receipt with `duplicate: true`. An edit of a course is the exception (see below). All commands answer the same `CommandReceipt` (`idempotencyKey`, `duplicate`, `resource`, `seq`, `state`) |
| `GET /v1/{resource}` | A list: the active generations and the limits on them, the courses, the conversations and the materials in pages, all folders, skills and agents, exports with video availability |
| `GET /v1/{resource}/{id}/snapshot` | The current state, with its sequence number. A folder and an agent have none: the list holds all there is. Nor has a skill: `GET /v1/skills/{id}` answers its text |
| `GET /v1/{resource}/{id}/events?afterSeq=N` | Only for a resource whose changes are events of their own (`generations`, `sessions`). Server-sent events after `N`, a `caught_up` frame, then live events. A cursor behind compacted events gets a `resync` frame |
| `PUT /v1/{resource}/{id}/…` | Stores its body under its path: the part of a file, a learner's position. The same request again changes nothing, so it needs no key, and the last one sent stands |
| `GET /v1/notifications?afterSeq=N` | One stream per client. It says only which resource changed (`type` + `id`) and its latest `seq`: generations, courses, folders, conversations, materials, material folders, exports, the model settings, skills, agents, the profile and the preferences. With `tail=true` instead of a cursor it skips the backlog |

Errors are `{ "error": { "code", "message" } }` with a stable `code`. The
Runtime's own codes are listed in `contract/schema/error-codes.ts`, the ones a
failed generation or a failed run of the agent reports as `errorCode` included; a
host may add its own.
`message` is English and for diagnosis: a client chooses what to tell its user
by the code, and has a general sentence for a code it does not know.

**Keys.** An `Idempotency-Key` names one command among all of the owner's
commands on one kind of resource, creates and starts included. Repeated with the
same content it answers the original receipt, whatever the limits, the host, the
models or the materials would say by then, and also after the owner was claimed
into an account. Used for another resource, action or content it answers
`409 IDEMPOTENCY_KEY_REUSED`. A refused command does not use its key up. The key
is recorded in the transaction that applies the command: in `runtime_commands`,
which every resource shares, or for generations in `generation_run_commands`.

**Bodies.** At most 32 MiB for an edit of a course and for one added with its
content, 1 MiB for a command on a generation and for a message, 1.5 MiB for a
skill, 257 KiB for an agent, 64 KiB for most others; the limit applies while the
body is read (`413`). A call that carries a recording
takes 36 MiB (see [Speech](#speech-in-the-contract)). The part of a file is
sent as raw bytes, at most 8 MiB. Any other body that is not JSON or does
not match the schema answers `400` and says where, not what it held.

**Streams.** `Last-Event-ID` (a reconnecting `EventSource`) wins over
`afterSeq`. The SDK's `readFrames(response)` reads the frames of a stream. A
frame is read from the database only when the client took the ones before. An
owner may hold as many streams as `OPENMAIC_GENERATION_RUN_STREAMS_PER_OWNER`
allows per process; one more answers `429 TOO_MANY_STREAMS` with
`Retry-After`. A comment every 25 seconds keeps an idle stream open, and one follows a
backlog, whose end WebKit would otherwise hold back until then. When the
runtime stops, it ends the open streams at once, and a client goes on from its
last `seq` when the runtime is back. Other open requests get up to 10 seconds.

**Notifications.** A resource's own `seq`, committed with the change, is the
record that it changed. The `owner_notifications` table keeps the latest
announced `seq` of each resource and the number of that announcement in the
owner's stream. A stream that reads first numbers the owner's resources that
moved past their announced `seq`, in one short transaction at a time per owner,
then sends what is after its cursor. Only committed changes are numbered, so one
that commits late gets a later number and is never skipped. Transactions that
change a resource write nothing here and wait for nothing here, and an outline
that arrives item by item is announced once per read, not once per item. The
numbers are stored, so a cursor is good after a restart and on another process.
A cursor belongs to one owner: after an anonymous owner is claimed into an
account, the account's stream announces what was claimed as new, and a client
that now acts as the account starts from 0. A cursor past the owner's newest
number starts from the beginning.

What an owner had before its first stream is recorded then and not announced,
except its generations: the courses of years are no news, deleted ones least of
all. So a client reads its lists after `caught_up`, and again after every later
`caught_up` unless it connected with a cursor. A deletion is a change like any
other: the resource is named, and is gone when the client reads it. Courses the
host adds to a library are not the owner's and are never named.

Every write of an owner (`OwnerTransaction`) and every claim wakes the owner's
streams when it commits, and so does a run that changes a conversation's summary
and the processing of a material when it begins and ends;
a poll every 5 seconds covers what wakes none. A stream
reads at most four times a second, so an agent that writes page after page
costs no more than that.

**Query parameters** are checked against the operation's schema like a body
(`400`), and a repeated one is refused. One the operation does not have is
ignored.

**Refusals of an owner.** Every course, folder, conversation, material, skill and agent command answers
`403 OWNER_RETIRED` for an anonymous owner that was claimed into an account, with
the `Set-Cookie` that drops that identity, and `503 OWNER_BUSY` with
`Retry-After` while a claim, or another change of the same rows, runs.

The schemas are TypeBox. The contract imports nothing but TypeBox, Node
built-ins and its own files, and nothing under `runtime/` imports zod
(`tests/server/runtime/import-boundary.test.ts`). The generated SDK has no
dependencies, so a client can use it without TypeBox.

### Changing the contract

1. Edit the schemas or `routes.ts`. Add a new named type to `namedSchemas`
   and to the `SdkTypes` list in `tests/kernel/contract/sdk-types.test.ts`.
2. Run `pnpm gen:runtime-contract` and commit `generated/`. CI runs
   `pnpm check:runtime-contract` and fails if the committed files differ.
3. Raise `CONTRACT_VERSION` in `contract/version.ts`.

### Adding a resource's commands

1. Contract: the schemas, the operations (`command: true`, a `202` receipt) and
   the kind in `ResourceType`, as above; its name in `RUNTIME_FEATURES`.
2. The command, in `lib/server/<area>`: open one transaction of the owner
   (`withOwnerTransaction`), and in it call `acceptCommandIn(tx, { type, action,
   target, key, request }, apply)`
   (`lib/persistence/runtime-commands.ts`). `apply` checks that the resource is
   the owner's, makes the change on `tx.db` and answers `{ id, seq }`. It must
   throw to refuse: that rolls the change and the key back. `request` is what the
   command does after normalizing its input. No table, and nothing for claims:
   a key follows its owner.
3. A `seq`: the resource's own revision column if every write raises it, else
   `bumpResourceRevision` (`lib/persistence/resource-revisions.ts`) in every
   transaction that writes the resource, and in the claim participant that moves
   it.
4. The handler: `ownerCommand(type, key, apply, refusalOf)`
   (`handlers/owner-command.ts`) answers the receipt and the refusals every owner
   write has; `refusalOf` maps the resource's own errors.
5. Register the handler in `start.ts` and the feature in
   `handlers/capabilities.ts`.
6. Its notifications: an entry in `lib/server/notifications/sources.ts` that
   selects the owner's resources with their `seq`, deleted ones included. One
   counted in `resource_revisions` needs only `counted('<type>')`.

The contract lives here rather than in `packages/@openmaic/` because it
changes with every step of v1.8.0 and nothing outside this repository
consumes it yet. Every directory under `packages/@openmaic/` is published to
npm. Whether to publish the SDK will be decided once the contract settles; the
generated SDK already has no dependencies, so it can move into a package
unchanged.

### Courses and folders in the contract

`lib/server/courses/access.ts` is the one rule: an owner lists, reads and changes
its own courses, and lists those the host's `library.list` adds. Whoever knows
the id of a course may read it (`owned: false`) and learn in it, listed or not:
reading goes by the same function as the document route the classroom opens a
course through (`decideDocumentAccess`), which a host can narrow with
`courses.authorizeRead`. Changing another owner's course, and a missing or
deleted course, answer `404 NOT_FOUND` without saying why.

- **`seq`.** A course's is its document revision, raised by every write of the
  course or a page of it, whoever writes. The snapshot has one per page as well,
  so a client reads again only the pages that changed. A folder from before
  folders were counted starts at 0.
- **Pages of the list** are ordered by `updatedAt`, newest first, then `id`; a
  host's own order is not kept.
- **`GET /v1/courses/{id}/scenes?ids=`** answers scenes sanitized and in the
  current format, as every document read does. One answer holds about 8 MiB:
  `remaining` names the pages to ask for next, and a single larger page comes
  alone. Loading more than 64 MiB at once is refused (`413 COURSE_TOO_LARGE`):
  one page of that size, or a course in an older format, which is migrated whole.
- **`POST /v1/courses/{id}/create`** adds a course that comes with its content,
  under an id its author chose: the guide course, or one an earlier version kept
  in the browser. It never writes over a course. The refusal says who has the id:
  this owner (`COURSE_EXISTS`), this owner until they deleted it
  (`COURSE_DELETED`), or someone else (`COURSE_ID_TAKEN`).
- **`POST /v1/courses/{id}/edit`** changes pages, the outline and the course's own
  fields together or not at all. For each page it names the fields it changes, and
  they are set on the page as it is stored at that moment: edits of different
  pages, or of different fields of a page, both stay, and of the same field the
  last edit to arrive stands. A page an edit does not name is never removed. An
  edit of a page that was removed meanwhile adds it again, whole, so what its
  author wrote is not lost; a removal of a page changed meanwhile removes it.
- **An edit takes no `Idempotency-Key`.** Sent again after a lost answer it sets
  the same again: a page added twice has the same id, so there is one, and a page
  removed twice is gone. When someone else changed the same thing between the two
  sendings, the second one stands, as with any later edit.
- **Ids** have no length limit: an imported or browser-created course may have
  any.
- **`GET` and `PUT /v1/courses/{id}/progress`** hold where the caller left the
  course, one position per learner and course, in `runtime_sessions` (kind
  `playback`), so a claim moves it with everything else. The last write stands;
  it is no command and no notification names it, since a lecture saves its
  position again and again. The classroom keeps a position in the browser only
  until the Runtime has it (`lib/playback/position.ts`).
- **`/v1/courses/{id}/quizzes`** holds the caller's latest attempt at each quiz
  (`lib/server/quizzes/`), in `runtime_sessions` (kind `quizAttempt`). The
  Runtime marks it: choices when it is handed in, written answers with the model
  afterwards, in this process and for at most 90 seconds. There is no worker
  behind that. What the model did not grade, or a restart cut off, is
  `ungraded`, has no score, and is graded when the learner asks again. The
  questions are kept with the attempt, so editing the course changes no result.
  The writes are `PUT`s the client can repeat: it names the attempt itself.

### Conversations in the contract

The `sessions` resource is the workbench's conversations with the agent
(`lib/server/sessions/**`). It is served, and listed among the features, only
where `OPENMAIC_AGENT_RUNTIME_ENABLED` is on; elsewhere its operations answer
`501`. The conversations of project-based learning share the tables but are not
part of it: they answer `404`, like a missing one, and are never listed or named.

- **The log is the conversation.** Messages, tool calls and questions are events.
  The list and the snapshot hold only the state. The first message is an event
  too, except in a conversation older than this contract that was started with
  text alone: it has it in the `prompt` of its `session_start`.
- **`seq`.** All of them are positions in the log. The snapshot's is its end. A
  list entry's and a notification's is the last `session_updated` event, written
  in the transaction that changed the status, the title, the open question, a
  requested stop or the deletion. So a long reply is announced when it starts and
  when it ends. A conversation that has not changed since those events are
  written has 0. The receipt of a message or an answer has the `seq`
  of its `user_message`; every other receipt has the end of the log.
- **Events** are those of the stored log, which only the types named in
  `SessionEvent` promise to keep. `workerId` and `pid` are left out. A backlog
  holds only some of the `message_update` events, each of which repeats the
  message so far.
- **A stream ends** when the owner no longer has the conversation: a deletion
  ends it after the event that says so, a claim of the owner without one. The
  client's next request answers `404`.
- **The workbench** reads the snapshot for the state, and the log from the start
  for the transcript (`lib/workbench/session-events.ts`). When its stream drops
  it goes on from the last event it had.
- **Checks before the transaction.** The models, the skill and the course are
  looked up before it, and their refusal is thrown in it, after the key: a
  repeated key answers its receipt whatever they say by then. Courses follow
  `lib/server/courses/access.ts`. The host is asked last
  (`authorizeSessionTurn`), and not at all for a key that was accepted.

### Materials in the contract

The `materials` resource is the owner's library (`lib/server/materials/**`).
Material folders are not the course folders.

- **An upload** is a command that registers the file, a `PUT` for each part and a
  command that completes it. Parts are 8 MiB, except the last, come in any order,
  and one sent again takes the place of the one before. The snapshot lists the
  parts received with their SHA-256, so a client goes on after a lost connection,
  or after a restart of either side, with the parts that are missing. It also
  says when an upload that is never completed is given up.
- **What was read** is told once processing is `done`: `textChars`, `pageCount` for
  a file with pages, and `parsedLocally` when the configured service failed and the
  built-in parser stood in for it. An older material may lack them.
- **`seq`** is raised by the database with every change a reader sees, whoever
  makes it. A folder from before they were counted starts at 0.
- **Content** is sent by the Runtime itself, whole and without ranges: images,
  audio and video can be shown in place, anything else is a download. An image
  found in a material has an id of its own and is read as the content of that id.

### Course imports in the contract

The `imports` resource turns a course package (`.maic.zip`) or a PowerPoint file
into a course of the owner (`lib/server/course-import/**`). It is uploaded in 8 MiB parts and
queued in the same table as exports.

- **One course or none.** The course is created in the transaction that ends the
  import, under the id of the import, and appears in `courseId`. An import that
  breaks off is taken up again, by another process too, and goes on with the
  files it has not stored yet. After three attempts it fails.
- **Limits.** A package has at most 1 GiB, 10,000 entries and 2 GiB unpacked, a
  file in it 200 MB, and its manifest 64 MiB. An owner has at most three
  unfinished imports, a deployment 20; a Runtime works on one at a time.
- **The package is checked as a whole** before a file of it is stored: names out
  of the package, duplicates, links and encrypted files are refused, and so is a
  course that could not be saved. Nothing in it is written to disk or run.
- **PowerPoint.** A file named `.pptx` becomes a course with a page for each
  slide, named as the file is, with the speaker notes as narration. It is read in
  the same separate process as a material, may be as large as one
  (`MATERIALS_MAX_DOCUMENT_BYTES`) and has at most 300 slides.
- **Errors.** `errorCode` says why an import failed; the same file would fail
  again, unless it is `ASSET_QUOTA_EXCEEDED` or `IMPORT_FAILED`.

### Course exports in the contract

The `exports` resource makes a file of a course (`lib/server/course-export/**`).
There is nothing to upload: `POST /v1/courses/{id}/exports` names the format, and
the Runtime makes the file from the saved course. For `video` and `video-project`
it packages the course and media once and dispatches the package to the
configured render service. Queued snapshots include the number ahead in
the video queue. Without a service, `subtitles-srt` and `subtitles-vtt` use
media headers and estimated quiz layout.

- **Which course.** Whoever may read a course may export it, as it is when the
  command is accepted: a later change of the course does not reach the file. The
  projects of a course (PBL) go into a package for its owner only.
- **Limits** apply across all export formats. A course package
  is as large as one that can be imported, 1 GiB, with files of up to 200 MB; a
  larger course fails with `EXPORT_TOO_LARGE`. A Runtime makes two files at a
  time, and starts one over that was interrupted.
- **Formats.** `course-package` is the course to import again; `pptx` the slides;
  `resource-pack` a ZIP of these and the interactive pages; `html` a page that
  plays without a network; `script-md` and `script-docx` the narration.
  `language` is that of the words around the course; `placeholders:
  false` leaves out the slides that stand for pages PowerPoint cannot show, and
  `narration: true` puts recorded narration and videos into the page. A page that
  is too large for one file becomes a ZIP, so read `name` once it is done. The
  media of a PowerPoint file can have 400 MB together. A format there is nothing
  for (no slides, no narration) fails with `EXPORT_EMPTY`.
- **What the file lacks** is in `notices`: how much media is not there any more,
  and the hosts interactive pages still load from. What such a page loads is put
  into it where possible, through the SSRF guard: 8 MiB for one file, 32 MiB and
  a minute for all of them.
- **Content** is the file, whole or a range of it, so a broken download goes on.
  It answers `404` until the export has succeeded, and again after `expiresAt`.

### Settings in the contract

- **`model-settings`** is one resource of the owner
  (`lib/server/model-config/settings.ts`), with the revision of the stored
  configuration as its `seq` (0: nothing stored). A change names the `seq` it was
  worked out from and is refused with `CONFLICT` when the settings changed since.
  No answer holds a key, and the record of a command is a hash.
- **The checks of a provider** (`/v1/providers/{id}/...`) resolve it as its real
  use does. When the provider refuses its key the answer is `403`: a `401` of the
  Runtime is about the caller.
- **The sandbox settings** belong to the installation and are only for its
  administrator, so they are neither a listed feature nor in the notifications.
  Each process reads them from the database for every sandbox call.

### Profile and preferences in the contract

Both are one row per owner (`lib/persistence/owner-profiles.ts`), each with its
own `seq`; 0 is before the first change.

- **Who has none**: a `shared` owner, whose people each keep their own in their
  browser, and an owner created for the very request (assurance `minted`). All
  four operations answer them `404 NOT_FOUND`.
- **A change** keeps what it leaves out. `voice: null` removes the chosen voice, and
  `GET /v1/preferences` then leaves it out.
- **A generation** started without `learnerProfile` takes the nickname and the bio
  of the stored profile (`lib/server/generation/run/start.ts`). One that carries
  a `learnerProfile`, an empty one included, keeps that. The host's
  `authorizeStart` sees the result, and a repeated key answers its receipt
  whatever the profile is by then.

### Speech in the contract

Speech, transcription and the voices of the speech service
(`lib/server/audio/**`) are calls, not commands: nothing is stored, so they have
no `Idempotency-Key`, no `seq` and no notification.

- **The service** is the one the owner's model settings chose. A voice belongs to
  one account: a call that names the `provider`, `service` or `expectedSeq` it goes
  by is refused with `409 CONFLICT` when the settings have moved on.
- **Recordings** travel as base64. After decoding one may hold 25 MiB; the speech
  service's own limits on size and length apply too, and a recording over any of
  them is refused before it is sent (`413 ASR_INPUT_TOO_LARGE` for a
  transcription).
- **Memory.** Bodies of these calls that the process holds at once are bounded to
  144 MiB, four of the largest, counted from before a body is read until its
  handler is done (`runtime/server/body-budget.ts`). A call that does not fit waits
  its turn unread. Decoding a recording and sending it on takes a few times its
  size more while the call runs.
- **A host's own fields** go in `metadata` of a speech or transcription call.
  OpenMAIC neither reads nor logs them.
- **A caller that goes away** ends a transcription, a voice call and `resumable`
  speech at the service too. Other speech is finished, and its answer dropped.
- **The log** has neither texts nor recordings: a service's error is cut where it
  repeats what it was sent.

### Plans in the contract

The `plans` resource is the sign-in to the account of a plan and what can be
bought from it (`lib/server/chatgpt-plan/`, `lib/server/plan-accounts/`).

- **Whose plan it is.** The ChatGPT plan is one connection of the installation:
  every operation on it answers `403 PROVIDER_DISABLED` to anyone but the owner of a
  personal installation. Any other plan is connected per owner, as a provider in
  their model settings, where it is also read and disconnected: its connection,
  models, notice, registration and `disconnect` answer `404` here.
- **Where the browser returns to** follows from the `origin` in the body. Only an
  `http` page on this machine (`localhost`, `127.0.0.1`, `[::1]`) is returned to,
  always at `127.0.0.1` and its port. For any other origin, or none, the user
  pastes the address (ChatGPT) or enters a code (other plans).
- **The callback pages** (`/auth/callback`, `/oauth/{plan}/callback`) belong to the
  web app. They pass the address they were opened with to `complete-sign-in`
  without `attemptId`: its single-use `state` says whose sign-in it is, not the
  caller. With `attemptId` the sign-in must also be the caller's.
- **How a sign-in ends** is an `outcome` in a `200`, also when it did not connect.
- **None of them is a command.** An answer may hold an address to sign in or to pay
  at, so nothing of it is recorded, and nothing secret is logged.

### Generation runs in the contract

**Media only.** `POST /v1/generations/media` (`StartMediaGenerationBody`:
`{ courseId, elementIds }`) generates images and videos that an existing course
of the caller is still waiting for, when no generation of it can retry them: a
course generated in the browser by an older version, or a copy with failed media.

- The requests come from the course's stored outline. Nothing else of the course
  changes: it stays editable and finished, and keeps its name.
- An element that a generation of the course is working on is left to it, and one
  that failed there is retried there. The receipt then names that generation;
  otherwise a new one, under the limits and the admission of any start.
- An element that is already in the course, or was removed from it, is left out.
  When none is left, or the outline does not ask for one, the answer is
  `409 RUN_STATE_CONFLICT`. A course the caller does not own is a `404`.
- The new generation is `completed` from the start, with its `media` pending, as a
  generation is while one of its images is retried. It is followed and retried
  like any other (`…/{id}/snapshot`, `…/{id}/events`, `…/{id}/retry`).
- `GET /v1/generations?courseId=` lists the media-only generations of a course
  that still have an element to generate or to retry, the oldest first.
