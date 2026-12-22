/**
 * `GET /v1/notifications`: one lightweight stream per client that says which
 * resource changed and its latest sequence number, never what changed. A
 * client follows a resource's own event stream only while it shows it.
 */
import { Type, type Static } from 'typebox';

import { CaughtUpFrame, ResourceRef, ResyncFrame, Seq } from './common';

export const ResourceChanged = Type.Object(
  {
    type: Type.Literal('resource_changed'),
    seq: Type.Integer({
      minimum: 1,
      description:
        "This stream's own cursor (the SSE frame id): reconnect with `afterSeq` set to it.",
    }),
    resource: ResourceRef,
    resourceSeq: Seq,
  },
  { description: 'The resource moved on to `resourceSeq`.' },
);
export type ResourceChanged = Static<typeof ResourceChanged>;

export const NotificationFrame = Type.Union([ResourceChanged, CaughtUpFrame, ResyncFrame]);
export type NotificationFrame = Static<typeof NotificationFrame>;
