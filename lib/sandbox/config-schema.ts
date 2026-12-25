import { Type, type StaticDecode, type TSchema } from 'typebox';

import { integer, text, withFieldIssues } from '@/lib/utils/typebox';

/** A further rule for a trimmed text. */
const rule = <T extends TSchema>(schema: T, holds: (value: string) => boolean, message: string) =>
  Type.Refine(
    schema,
    (value: string) => holds(value.trim()),
    () => message,
  );

const endpoint = rule(
  text({ trim: true, max: 2048 }),
  (value) => {
    if (!value) return true;
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        url.pathname === '/'
      );
    } catch {
      return false;
    }
  },
  'expected an HTTPS origin without credentials, path, query or fragment',
);
const template = rule(
  text({ trim: true, max: 256 }),
  (value) => /^[^\s\x00-\x1f]*$/.test(value),
  'invalid template ID',
);

/** One shape for deployment defaults and installation web overrides. */
export const sandboxFieldsSchema = Type.Object(
  {
    enabled: Type.Boolean(),
    provider: Type.Literal('e2b-compatible'),
    connectionId: rule(
      text({ trim: true }),
      (value) => /^[A-Za-z0-9._-]{1,128}$/.test(value),
      'invalid connection ID',
    ),
    apiUrl: endpoint,
    domain: rule(
      text({ trim: true, max: 253 }),
      (value) =>
        /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value),
      'expected a runtime domain without a scheme or path',
    ),
    template,
    desktopTemplate: template,
    lifetimeMs: integer({ min: 60_000, max: 3_600_000 }),
    maxActive: integer({ min: 1, max: 100 }),
    maxActivePerOwner: integer({ min: 1, max: 20 }),
  },
  { additionalProperties: false },
);

export const sandboxDefaults = {
  enabled: false,
  provider: 'e2b-compatible' as const,
  connectionId: 'my-installation',
  apiUrl: 'https://api.e2b.dev',
  domain: 'e2b.app',
  template: '',
  desktopTemplate: '',
  lifetimeMs: 300_000,
  maxActive: 5,
  maxActivePerOwner: 1,
};

export const sandboxConfigurationSchema = withFieldIssues(
  Type.Decode(
    Type.Object(
      {
        ...Type.Partial(sandboxFieldsSchema).properties,
        apiKey: Type.Optional(text({ trim: true, max: 4096 })),
      },
      { additionalProperties: false },
    ),
    (input) => ({
      ...sandboxDefaults,
      ...input,
      apiUrl:
        input.apiUrl ?? (input.domain && input.domain !== 'e2b.app' ? '' : sandboxDefaults.apiUrl),
      apiKey: input.apiKey ?? '',
    }),
  ),
  (config) => [
    ...(config.maxActivePerOwner > config.maxActive
      ? [{ path: ['maxActivePerOwner'], message: 'must not exceed maxActive' }]
      : []),
    ...(['apiUrl', 'template', 'apiKey'] as const)
      .filter((field) => config.enabled && !config[field])
      .map((field) => ({ path: [field], message: 'required when sandbox.enabled is true' })),
  ],
);
export type SandboxConfiguration = StaticDecode<typeof sandboxConfigurationSchema>;

/** No YAML means the existing variables feed the same deployment shape. */
export function legacySandboxConfiguration(env: Readonly<Record<string, string | undefined>>) {
  const mapping = {
    provider: 'PROVIDER',
    connectionId: 'CONNECTION_ID',
    apiUrl: 'API_URL',
    domain: 'DOMAIN',
    template: 'TEMPLATE',
    desktopTemplate: 'DESKTOP_TEMPLATE',
    apiKey: 'API_KEY',
    lifetimeMs: 'LIFETIME_MS',
    maxActive: 'MAX_ACTIVE',
    maxActivePerOwner: 'MAX_ACTIVE_PER_OWNER',
  } as const;
  if (!env.OPENMAIC_SANDBOX_PROVIDER?.trim()) return undefined;
  const value: Record<string, unknown> = { enabled: true };
  for (const [key, suffix] of Object.entries(mapping)) {
    const raw = env[`OPENMAIC_SANDBOX_${suffix}`]?.trim();
    if (raw)
      value[key] = ['lifetimeMs', 'maxActive', 'maxActivePerOwner'].includes(key)
        ? /^\d+$/.test(raw)
          ? Number(raw)
          : NaN
        : raw;
  }
  // Preserve the requirement for a stable account identifier on legacy deployments.
  value.connectionId ??= '';
  return value;
}
