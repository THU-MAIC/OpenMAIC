# Runtime

The OpenMAIC Runtime kernel: one Node process that serves every client (the
web app, the `openmaic` CLI, later desktop and embedded clients) through one
public contract. See [#2605](https://github.com/THU-MAIC/OpenMAIC/issues/2605)
for the plan.

```
runtime/
└── contract/        The public contract: TypeBox schemas → OpenAPI + TypeScript SDK
    ├── schema/      One module per area (common, capabilities, generations, notifications)
    ├── routes.ts    Every operation: method, path, parameters, body, answer
    ├── codegen.ts   Builds the OpenAPI document and the SDK from routes.ts
    ├── build.ts     `pnpm gen:runtime-contract` / `pnpm check:runtime-contract`
    └── generated/   openapi.json and sdk.ts; committed, never edited by hand
```

Business logic stays in `lib/server/**` for now; the kernel's handlers call it
directly.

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
