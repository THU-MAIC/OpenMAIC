# Restricted classroom access PoC (#2407)

Register `configureClassroomAccessPolicy` once in `instrumentation.ts`, alongside
`configureOwnerAuthentication`, before serving requests. No policy means the
existing document, asset, and runtime paths are unchanged. No tables or built-in
membership store are added.

```ts
import { configureClassroomAccessPolicy } from '@/lib/server/classroom-access';

configureClassroomAccessPolicy({
  name: 'deployment-membership',
  async authorize({ principal, stageId, surface, assetId }) {
    // Implement using your authoritative publication/membership source.
    // Return true for existing public courses and owners as appropriate too.
    const publication = await schoolPublications.find(stageId);
    if (!publication) return false;
    if (publication.ownerId === principal.ownerId) return true;
    if (publication.archived) return false;
    if (!(await schoolMembership.includes(publication.id, principal.ownerId))) return false;
    // A document read includes its stage, scenes and outline. The host must
    // explicitly approve that whole representation for learners.
    // assetId allows exclusion of referenced assets that are not learner-visible.
    return surface !== 'media' || await schoolPublications.includesAsset(publication.id, assetId);
  },
});
```

The example's `schoolPublications` / `schoolMembership` are deployment services,
not core APIs. Keep OAuth, student-number mapping, roster administration, and
reporting authorization there. The hook receives a server-resolved
`OwnerPrincipal`; user-supplied membership/learner IDs never grant identity.
Shared-owner deployments must explicitly reject cases requiring distinct people.
Background work uses the durable owner identity (`channel: stored`), without
inventing request roles. Host rules must account for that difference.

The policy is an additional read/participation boundary, not document editing
permission. Existing owner checks still govern all edits, deletion, publication,
and private runtime state. An allow decision cannot bypass those checks.
Policy errors and malformed decisions fail closed; results are not cached.
Configure a policy on every replica before traffic, using a shared membership
source. Reconfiguration after first use is rejected; update membership in that
source instead.

## Entry points

| Surface | Enforcement |
| --- | --- |
| Whole documents, stage rows, scenes, manifest and freshness | Owner-bound document store on every read; freshness polls retain the request principal |
| Metadata/status | Stage access resolver |
| Allocated asset metadata and bytes | Existing owner asset store plus live classroom-reference policy; any authorized live reference may permit shared media |
| Legacy classroom media | Authenticate and evaluate policy before filesystem access |
| Quiz, playback, whiteboard and persisted PBL runtime | Guarded runtime store on creation, reads, record appends and status changes; existing learner isolation retained |
| PBL v3 | Study lookup/create/resume and project admission, with content owner kept separate from the study owner |
| Stateless quiz grading / legacy PBL v2 | Refused when a policy is configured: client-owned inputs have no authoritative classroom binding |

Unreferenced assets remain owner-only when a policy is configured, including
legacy shared assets. Referenced asset access is checked even for the asset
owner; hosts normally allow the classroom owner themselves. PBL project packages
remain excluded from general foreign asset reads and are resolved through the
PBL project admission path.

Policy-controlled media are proxied rather than issuing new signed object-store
URLs, and policy-scoped HTTP responses use `private, no-store` where the request
wrapper is used. Already downloaded content, previously issued signed URLs,
in-flight responses and running provider/sandbox operations cannot be recalled.
Revocation blocks subsequent guarded reads/mutations and is rechecked on
freshness/learning stream polls; it does not terminate an external sandbox or
reverse an operation already admitted. Deletion/cleanup remains possible through
existing owner/learner checks.

## Boundaries for review

This is an authorization PoC, not a complete publication contract. A host must
only admit classrooms whose complete document representation is learner-visible;
there is no learner-specific document/outline projection in this slice. Do not
publish authoring secrets inside that representation. Assets require a valid
server-side classroom reference; client query parameters do not establish one.

Sharing/version pinning, observation ingestion, reporting rights, retention,
identity changes and revocation of already-running external work remain separate
contracts coordinated with #1919/#1920. No reporting consent or cohort membership
is inferred from access membership. No migration of school tables is provided.

Before deployment, verify the host's matrix against its actual routes and media
transport, and migrate or expire any previously issued public/signed media URLs.
The school fork is prior art; its direct session reads and student-number rules
are intentionally not imported.
