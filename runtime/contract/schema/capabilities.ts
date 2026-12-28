/**
 * `GET /v1/capabilities` and the caller it reports.
 */
import { Type, type Static } from 'typebox';

/** What kind of subject an owner id stands for (as `lib/server/identity` resolves it). */
export const SubjectKind = Type.Union([
  Type.Literal('anonymous'),
  Type.Literal('user'),
  Type.Literal('device'),
  Type.Literal('shared'),
  Type.Literal('service'),
]);
export type SubjectKind = Static<typeof SubjectKind>;

export const Assurance = Type.Union(
  [Type.Literal('verified'), Type.Literal('unverified-legacy'), Type.Literal('minted')],
  { description: 'How much the credential behind the principal proves.' },
);
export type Assurance = Static<typeof Assurance>;

/** The owner a request acts for. */
export const Principal = Type.Object(
  {
    ownerId: Type.String({
      pattern: '^[\\x21-\\x7E]{1,256}$',
      description: 'Opaque and stable: 1-256 printable ASCII characters, no spaces.',
    }),
    kind: SubjectKind,
    roles: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 64 }),
    assurance: Assurance,
  },
  { description: 'The owner a request acts for, as the runtime resolved it.' },
);
export type Principal = Static<typeof Principal>;

/** How the runtime authenticated the caller. */
export const PrincipalChannel = Type.Union([
  Type.Literal('local', {
    description: 'The local token from the connection file: the owner of this installation.',
  }),
  Type.Literal('service', {
    description: 'A trusted service (the web app) with the service key, acting for an owner.',
  }),
  Type.Literal('host', { description: 'An identity a host registered at startup.' }),
]);
export type PrincipalChannel = Static<typeof PrincipalChannel>;

export const CallerPrincipal = Type.Object(
  { ...Principal.properties, channel: PrincipalChannel },
  { description: 'The principal of the request, and how it was authenticated.' },
);
export type CallerPrincipal = Static<typeof CallerPrincipal>;

/**
 * Features a runtime can serve. A client checks for a name before using the
 * endpoints behind it; names a client does not know are ignored.
 */
export const RUNTIME_FEATURES = [
  'generations',
  'courses',
  'folders',
  'sessions',
  'pbl-studies',
  'materials',
  'imports',
  'exports',
  'notifications',
  'classroom-chats',
  'profile',
  'preferences',
  'model-settings',
  'plans',
  'speech',
  'skills',
  'agents',
  'usage',
] as const;
export type RuntimeFeature = (typeof RUNTIME_FEATURES)[number];

export const Capabilities = Type.Object({
  contractVersion: Type.String({
    description: 'The version of this contract the runtime implements.',
  }),
  runtimeVersion: Type.String({ description: 'The OpenMAIC release the runtime runs.' }),
  features: Type.Array(Type.String(), {
    description: `Enabled features. Known names: ${RUNTIME_FEATURES.join(', ')}. Ignore unknown ones.`,
  }),
  principal: CallerPrincipal,
});
export type Capabilities = Static<typeof Capabilities>;

/**
 * A trusted service (the web app) calls with the service key as its bearer
 * token and names the owner it resolved in this header: the JSON of a
 * {@link Principal}, base64url-encoded. The runtime reads it only from a
 * request that carries the service key.
 */
export const PRINCIPAL_HEADER = 'x-openmaic-principal';
