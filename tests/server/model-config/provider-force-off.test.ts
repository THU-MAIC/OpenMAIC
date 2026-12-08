/**
 * The operator force-off switch (`<CAP>_<VENDOR>_ENABLED=false`, #665) and the
 * retired `server-providers.yml` `enabled: false` entries it replaces, as seen
 * by slot resolution and the model settings (#2275).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: {} }),
}));
vi.mock('@/lib/persistence/owner-merges', () => ({
  isOwnerRetired: async () => false,
  canonicalizeStoredOwner: async (ownerId: string) => ownerId,
}));

const DEPLOYMENT = {
  providers: { speech: { preset: 'openai-tts', apiKey: 'server-key' } },
  slots: { tts: 'speech:gpt-4o-mini-tts' },
};
const YAML_DISABLE = 'tts:\n  openai-tts: { enabled: false }\n';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmaic-provider-force-off-'));
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.stubEnv('DATABASE_URL', 'postgres://test');
  vi.stubEnv('TTS_OPENAI_ENABLED', '');
});

afterEach(async () => {
  const runtime = await import('@/lib/server/model-config/runtime');
  runtime.setDeploymentConfigForTests();
  runtime.setWorkspaceLayerLoaderForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Fresh modules: the switch is read once per module load. */
async function load() {
  vi.resetModules();
  const runtime = await import('@/lib/server/model-config/runtime');
  // The deployment configuration lives on globalThis and survives a module reset.
  runtime.setDeploymentConfigForTests({
    layer: { source: 'deployment', config: DEPLOYMENT },
    legacy: false,
    notices: [],
  });
  runtime.setWorkspaceLayerLoaderForTests(async () => null);
  const { resolveMediaSlot } = await import('@/lib/server/model-config/media');
  const { modelSettingsView } = await import('@/lib/server/model-config/settings');
  return { SlotDisabledError: runtime.SlotDisabledError, resolveMediaSlot, modelSettingsView };
}

describe('provider force-off in slot resolution and the model settings', () => {
  it.each([
    { name: 'TTS_OPENAI_ENABLED=false', yaml: null, env: 'false', off: true },
    { name: 'an un-migrated YAML entry', yaml: YAML_DISABLE, env: '', off: true },
    {
      name: 'a YAML entry with TTS_OPENAI_ENABLED=true',
      yaml: YAML_DISABLE,
      env: 'true',
      off: false,
    },
    {
      name: 'a YAML entry with an empty TTS_OPENAI_ENABLED',
      yaml: YAML_DISABLE,
      env: '  ',
      off: true,
    },
    { name: 'TTS_OPENAI_ENABLED=true alone', yaml: null, env: 'true', off: false },
  ])('$name', async ({ yaml, env, off }) => {
    if (yaml) fs.writeFileSync(path.join(dir, 'server-providers.yml'), yaml);
    vi.stubEnv('TTS_OPENAI_ENABLED', env);
    const { SlotDisabledError, resolveMediaSlot, modelSettingsView } = await load();

    const slot = resolveMediaSlot('tts', { workspaceId: null });
    if (off) await expect(slot).rejects.toBeInstanceOf(SlotDisabledError);
    else await expect(slot).resolves.toMatchObject({ providerId: 'openai-tts' });

    const preset = modelSettingsView(null).presets.find((entry) => entry.id === 'openai-tts');
    expect(preset).toBeDefined();
    if (off) expect(preset!.capabilities.tts).toBeUndefined();
    else expect(preset!.capabilities.tts).toBeDefined();
  });
});
