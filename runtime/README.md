# Runtime

The OpenMAIC Runtime kernel: one Node process that serves every client (the
web app, the `openmaic` CLI, later desktop and embedded clients) through one
public contract. See [#2605](https://github.com/THU-MAIC/OpenMAIC/issues/2605)
for the plan.

```
runtime/
├── main.ts          `pnpm runtime`: the process entry
├── start.ts         startRuntime({ identity, admission, models, events }): workers + HTTP + connection file
├── extensions.ts    The extension point types and their open-source defaults
├── server/          Transport and authentication
│   ├── http.ts      Node HTTP listener: authenticate, route, call the handler
│   ├── router.ts    Method + path → operation, from the contract's table
│   ├── handler.ts   The transport-independent handler interface
│   ├── auth.ts      Local token first, then the registered identity
│   ├── service-key.ts  The default identity: the service key plus a forwarded principal
│   ├── local-owner.ts  Who the local token acts as
│   ├── config.ts    Listen address, port, connection file
│   └── connection-file.ts
├── handlers/        One module per resource (capabilities so far)
└── contract/        The public contract: TypeBox schemas → OpenAPI + TypeScript SDK
    ├── schema/      One module per area
    ├── routes.ts    Every operation: method, path, parameters, body, answer
    ├── codegen.ts   Builds the OpenAPI document and the SDK from routes.ts
    ├── build.ts     `pnpm gen:runtime-contract` / `pnpm check:runtime-contract`
    └── generated/   openapi.json and sdk.ts; committed, never edited by hand
```

Business logic stays in `lib/server/**` for now; handlers call it directly.

## Running and connecting

`pnpm runtime` starts the background workers and the HTTP listener in one
process. It needs the same configuration as the web server (database, data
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
with the correct key, and refuses a malformed one. The web app does not
forward requests yet.

**Extension points.** `startRuntime({ identity, admission, models, events })`
takes a host's implementations; each defaults to the open-source one in
`extensions.ts`. `identity` decides every request that does not carry the
local token. `admission`, `models` and `events` are typed placeholders that no
handler consults yet.

Handlers only see a transport-independent context (`server/handler.ts`), so
another transport can be added without touching them. Operations the contract
defines but no handler serves yet answer `501 NOT_IMPLEMENTED`, and
`GET /v1/capabilities` lists only the features that are served.

## The contract

Each business area is a resource (`generations` first). Every resource
follows the same pattern:

| Operation | Shape |
| --- | --- |
| `GET /v1/capabilities` | Contract and runtime versions, enabled features, the caller's principal |
| Commands | One `POST` per action, each with its own body schema. Every command takes an `Idempotency-Key` header: a key is accepted once, and repeating it answers the original receipt with `duplicate: true`. All commands answer the same `CommandReceipt` (`idempotencyKey`, `duplicate`, `resource`, `seq`) |
| `GET /v1/{resource}/{id}/snapshot` | The current state, with its sequence number |
| `GET /v1/{resource}/{id}/events?afterSeq=N` | Server-sent events after `N`, a `caught_up` frame, then live events. A cursor behind compacted events gets a `resync` frame |
| `GET /v1/notifications?afterSeq=N` | One stream per client. It says only which resource changed (`type` + `id`) and its latest `seq` |

Errors are `{ "error": { "code", "message" } }` with a stable `code`.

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

The contract lives here rather than in `packages/@openmaic/` because it
changes with every step of v1.8.0 and nothing outside this repository
consumes it yet. Every directory under `packages/@openmaic/` is published to
npm. Whether to publish the SDK will be decided once the contract settles; the
generated SDK already has no dependencies, so it can move into a package
unchanged.

### Generation runs in the contract

The `generations` resource is the existing generation run
(`lib/server/generation/run/**`, `app/api/generation-runs/**`):

| Existing | Contract |
| --- | --- |
| `POST /api/generation-runs` | `POST /v1/generations` (`StartGenerationBody`, same fields and limits) |
| `POST …/:id/confirm-outline` `{ commandId, outlineRevision, outlines? }` | `POST /v1/generations/{id}/confirm-outline`, `Idempotency-Key: <commandId>`, `{ outlineRevision, outlines? }` |
| `POST …/:id/hold-outline` `{ commandId }` | `POST /v1/generations/{id}/hold-outline`, `Idempotency-Key` |
| `POST …/:id/retry` `{ commandId, media? }` | `POST /v1/generations/{id}/retry`, `Idempotency-Key`, `{ media? }` |
| `DELETE …/:id` (discard) | `POST /v1/generations/{id}/cancel`, `Idempotency-Key` |
| `GET …/:id` | `GET /v1/generations/{id}/snapshot` (`GenerationSnapshot`, same fields) |
| `GET …/:id/events?after=N` | `GET /v1/generations/{id}/events?afterSeq=N`; frames keep their names and fields, with `runId` renamed `generationId` |
| `GET /api/generation-runs/events` (owner run frames) | `GET /v1/notifications` (references and sequence numbers only) |
| `CommandResult { state, seq, outlineRevision? }` | `CommandReceipt { idempotencyKey, duplicate, resource, seq }`; state and outline revision are read from the snapshot |
