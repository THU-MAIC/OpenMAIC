import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import {
  legacySandboxConfiguration,
  sandboxConfigurationSchema,
} from '@/lib/sandbox/config-schema';
import { sandboxSettingsInput } from '@/lib/server/sandbox/settings';
import { parsed } from '../helpers/parse-schema';

const fields = {
  enabled: true,
  provider: 'e2b-compatible',
  connectionId: 'test',
  apiUrl: 'https://api.e2b.dev',
  domain: 'e2b.app',
  template: 'code',
  desktopTemplate: '',
  lifetimeMs: 300_000,
  maxActive: 5,
  maxActivePerOwner: 1,
};

describe('the legacy sandbox variables', () => {
  const legacy = (env: Record<string, string>) =>
    parsed(
      sandboxConfigurationSchema,
      legacySandboxConfiguration({ OPENMAIC_SANDBOX_PROVIDER: 'e2b-compatible', ...env }),
    );

  it('names each problem as the start-up failure shows it', () => {
    expect(legacy({ OPENMAIC_SANDBOX_LIFETIME_MS: '5m', OPENMAIC_SANDBOX_MAX_ACTIVE: '1.5' }))
      .toMatchInlineSnapshot(`
      [
        "connectionId: invalid connection ID",
        "lifetimeMs: Invalid input: expected number, received NaN",
        "maxActive: Invalid input: expected number, received NaN",
      ]
    `);
    expect(legacy({ OPENMAIC_SANDBOX_CONNECTION_ID: 'mine' })).toMatchInlineSnapshot(`
      [
        "template: required when sandbox.enabled is true",
        "apiKey: required when sandbox.enabled is true",
      ]
    `);
  });

  it('become a whole configuration', () => {
    expect(
      legacy({
        OPENMAIC_SANDBOX_CONNECTION_ID: 'mine',
        OPENMAIC_SANDBOX_TEMPLATE: 'code',
        OPENMAIC_SANDBOX_API_KEY: 'key',
        OPENMAIC_SANDBOX_MAX_ACTIVE: '3',
      }),
    ).toMatchInlineSnapshot(`
      {
        "apiKey": "key",
        "apiUrl": "https://api.e2b.dev",
        "connectionId": "mine",
        "desktopTemplate": "",
        "domain": "e2b.app",
        "enabled": true,
        "lifetimeMs": 300000,
        "maxActive": 3,
        "maxActivePerOwner": 1,
        "provider": "e2b-compatible",
        "template": "code",
      }
    `);
  });
});

describe('the sandbox settings a browser saves', () => {
  const accepted = (value: unknown) => !Array.isArray(parsed(sandboxSettingsInput, value));

  it('trims every text field and the key', () => {
    expect(
      parsed(sandboxSettingsInput, {
        revision: 0,
        fields: {
          ...fields,
          connectionId: ' test ',
          apiUrl: ' https://api.e2b.dev ',
          domain: ' e2b.app ',
          template: ' code ',
          desktopTemplate: ' ',
        },
        apiKey: ' key ',
      }),
    ).toEqual({ revision: 0, fields, apiKey: 'key' });
    expect(parsed(sandboxSettingsInput, { revision: 3, reset: true })).toEqual({
      revision: 3,
      reset: true,
    });
  });

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['a negative revision', { revision: -1, fields }],
    ['a fractional revision', { revision: 0.5, fields }],
    ['an unsafe revision', { revision: 2 ** 53, reset: true }],
    ['a missing field', { revision: 0, fields: { ...fields, template: undefined } }],
    ['an unknown field', { revision: 0, fields: { ...fields, region: 'eu' } }],
    ['an unknown key', { revision: 0, fields, force: true }],
    ['a blank key', { revision: 0, fields, apiKey: ' ' }],
    ['more per owner than in all', { revision: 0, fields: { ...fields, maxActivePerOwner: 6 } }],
    ['fields and reset together', { revision: 0, fields, reset: true }],
    ['reset: false', { revision: 0, reset: false }],
    ['a __proto__ key', JSON.parse('{"revision":0,"reset":true,"__proto__":{}}')],
  ])('refuses %s', (_name, value) => {
    expect(accepted(value)).toBe(false);
  });
});
