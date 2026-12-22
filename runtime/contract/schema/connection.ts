/**
 * The connection file a runtime writes when it starts (by default
 * `data/runtime/connection.json`, readable by its owner only). A client on
 * the same machine reads it to find the runtime and authenticate as the owner
 * of this installation.
 */
import { Type, type Static } from 'typebox';

export const ConnectionFile = Type.Object(
  {
    version: Type.Literal(1, { description: 'The format of this file.' }),
    url: Type.String({ description: 'Where to connect, from this machine.' }),
    token: Type.String({
      description: 'The local token: send it as `Authorization: Bearer <token>`. A secret.',
    }),
    pid: Type.Integer({ description: 'The runtime process.' }),
    contractVersion: Type.String(),
    startedAt: Type.String({ format: 'date-time' }),
  },
  { description: 'How a client on this machine reaches the runtime.' },
);
export type ConnectionFile = Static<typeof ConnectionFile>;
