import { afterEach, describe, expect, it, vi } from 'vitest';

import viteConfig from '@/vite.config';

const FLAG = 'NEXT_PUBLIC_PI_CHAT_ENABLED';

async function loadConfig(command: 'build' | 'serve', flagValue: string | undefined) {
  vi.stubEnv(FLAG, flagValue);
  return viteConfig({ command, mode: command === 'build' ? 'production' : 'development' });
}

describe('Legacy Pi chat flag build check', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(['false', '0', 'FALSE', 'no', ' true'])(
    'fails a production build when the flag is %j',
    async (flagValue) => {
      const build = loadConfig('build', flagValue);

      await expect(build).rejects.toThrow(`NEXT_PUBLIC_PI_CHAT_ENABLED is set to "${flagValue}"`);
      await expect(build).rejects.toThrow('legacy director-graph classroom chat has been removed');
      await expect(build).rejects.toThrow('Remove NEXT_PUBLIC_PI_CHAT_ENABLED');
      await expect(build).rejects.toThrow('Settings → Course Model Config');
      await expect(build).rejects.toThrow('`classroom` slot in openmaic.yml');
      await expect(build).rejects.toThrow('native `google` preset');
      await expect(build).rejects.toThrow('administrator');
    },
  );

  it.each([undefined, '', 'true', '1'])(
    'builds normally when the flag is %j',
    async (flagValue) => {
      const config = await loadConfig('build', flagValue);
      expect(config.build?.outDir).toMatch(/dist.web$/);
    },
  );

  // Current policy: only the production build checks the flag.
  it('does not check the flag outside a production build', async () => {
    const config = await loadConfig('serve', 'false');
    expect(config.server?.port).toBe(3000);
  });
});
