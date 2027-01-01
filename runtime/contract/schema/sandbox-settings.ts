/** The sandbox of this installation, which its administrator sets up. */
import { Type, type Static } from 'typebox';

const fields = {
  enabled: Type.Boolean(),
  provider: Type.Literal('e2b-compatible'),
  connectionId: Type.String(),
  apiUrl: Type.String(),
  domain: Type.String(),
  template: Type.String(),
  desktopTemplate: Type.String(),
  lifetimeMs: Type.Number(),
  maxActive: Type.Number(),
  maxActivePerOwner: Type.Number(),
};

export const SandboxSettings = Type.Object({
  revision: Type.Integer({ minimum: 0 }),
  source: Type.Union([Type.Literal('deployment'), Type.Literal('settings')]),
  locked: Type.Boolean(),
  hasOverrides: Type.Boolean(),
  fields: Type.Object(fields),
  keySet: Type.Boolean(),
  keyUnreadable: Type.Boolean(),
  configured: Type.Boolean(),
  activeEnvironments: Type.Number(),
  previewConfigured: Type.Boolean(),
  checkpointConfigured: Type.Boolean(),
});
export type SandboxSettings = Static<typeof SandboxSettings>;

export const UpdateSandboxSettingsBody = Type.Union(
  [
    Type.Object(
      {
        revision: Type.Integer({ minimum: 0 }),
        fields: Type.Object(fields, { additionalProperties: false }),
        apiKey: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 4096,
            writeOnly: true,
            description: 'Left out: the stored key stays.',
          }),
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      { revision: Type.Integer({ minimum: 0 }), reset: Type.Literal(true) },
      { additionalProperties: false },
    ),
  ],
  { description: 'The settings with the `revision` they were read at, or back to the defaults.' },
);
export type UpdateSandboxSettingsBody = Static<typeof UpdateSandboxSettingsBody>;
