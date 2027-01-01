import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('render-service container contract', () => {
  it('resets HOME and the cache root before dropping privileges', () => {
    const entrypoint = read('docker-entrypoint.sh');
    expect(entrypoint).toContain('export HOME="${RENDER_HOME:-/app}"');
    expect(entrypoint).toContain('export XDG_CACHE_HOME="$HOME/.cache"');

    const dockerfile = read('Dockerfile');
    expect(dockerfile).toContain('HOME=/app');
    expect(dockerfile).toContain('XDG_CACHE_HOME=/app/.cache');
    expect(dockerfile).toMatch(/mkdir -p \/tmp\/openmaic-renders \/app\/\.cache/);
  });

  it('uses the explicit standard single-job profile in Compose', () => {
    const compose = read('../docker-compose.yml');
    expect(compose).toContain('RENDER_MAX_CONCURRENCY=1');
    expect(compose).toContain('RENDER_MAX_CONCURRENT_EXTRACTIONS=1');
    expect(compose).toContain('RENDER_RESOURCE_PROFILE=${RENDER_RESOURCE_PROFILE:-standard}');
    expect(compose).toContain('PRODUCER_HEADLESS_SHELL_PATH=/usr/bin/chromium-headless-shell');
    expect(compose).toContain('PRODUCER_PUPPETEER_PROTOCOL_TIMEOUT_MS=900000');
    expect(compose).toContain('HF_STATIC_DEDUP=false');
    expect(compose).toContain('RENDER_PREVIEW_TIMEOUT_MS=${RENDER_PREVIEW_TIMEOUT_MS:-20000}');
    expect(compose).toContain('RENDER_PREVIEW_WAIT_MS=${RENDER_PREVIEW_WAIT_MS:-2000}');
    expect(compose).toContain(
      'RENDER_INTERACTIVE_RUNTIME_WAIT_MS=${RENDER_INTERACTIVE_RUNTIME_WAIT_MS:-2000}',
    );
    expect(compose).toContain('RENDER_PREVIEW_MAX_IN_FLIGHT=${RENDER_PREVIEW_MAX_IN_FLIGHT:-8}');
    expect(compose).toContain('RENDER_PREVIEW_MAX_PER_USER=${RENDER_PREVIEW_MAX_PER_USER:-2}');
    expect(compose).toContain('mem_limit: ${RENDER_SERVICE_MEMORY_LIMIT:-8g}');
  });

  it('configures a beginFrame-capable capture profile in the image', () => {
    const dockerfile = read('Dockerfile');
    expect(dockerfile).toContain('chromium-headless-shell');
    expect(dockerfile).toContain('PRODUCER_HEADLESS_SHELL_PATH=/usr/bin/chromium-headless-shell');
    expect(dockerfile).toContain('RENDER_RESOURCE_PROFILE=standard');
  });

  it('pins the browser, encoder, fonts, Node image, and producer dependency', () => {
    const dockerfile = read('Dockerfile');
    expect(dockerfile).toContain(
      'node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202',
    );
    expect(dockerfile).toContain('CHROMIUM_VERSION=151.0.7922.71-1~deb12u1');
    expect(dockerfile).toContain('"chromium-common=${CHROMIUM_VERSION}"');
    expect(dockerfile).toContain('FFMPEG_VERSION=7:5.1.9-0+deb12u1');
    expect(dockerfile).toContain('FONTS_NOTO_CORE_VERSION=20201225-1');
    expect(dockerfile).toContain('DEBIAN_SNAPSHOT=20260731T162426Z');
    expect(dockerfile).toContain('http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}');
    expect(dockerfile).toContain(
      'http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}',
    );

    const packageJson = read('package.json');
    expect(packageJson).toContain('"@hyperframes/producer": "^0.7.107"');
  });

  it('runs an init process as PID 1 so exited Chromium processes are reaped', () => {
    const dockerfile = read('Dockerfile');

    expect(dockerfile).toContain('TINI_VERSION=0.19.0-1+b3');
    expect(dockerfile).toContain('"tini=${TINI_VERSION}"');
    expect(dockerfile).toContain(
      'ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]',
    );
  });

  it('prewarms the slide bundle before the server starts accepting requests', () => {
    const main = read('src/main.ts');
    expect(main.indexOf('await buildSlideClientBundle()')).toBeGreaterThan(0);
    expect(main.indexOf('await buildSlideClientBundle()')).toBeLessThan(
      main.indexOf('serve({ fetch:'),
    );
  });

  it.each([
    ['installed', {}, 'true'],
    ['disabled', { RENDER_EGRESS_LOCKDOWN: 'false' }, ''],
    [
      'disabled, ignoring an inherited marker',
      {
        RENDER_EGRESS_LOCKDOWN: 'false',
        RENDER_EGRESS_LOCKDOWN_ACTIVE: 'true',
      },
      '',
    ],
  ] as const)(
    'tells the service whether the egress lockdown is %s',
    (_case, env, expected) => {
      const root = mkdtempSync(join(tmpdir(), 'entrypoint-'));
      try {
        const bin = join(root, 'bin');
        const stub = (name: string, body: string) => {
          writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
          chmodSync(join(bin, name), 0o755);
        };
        execFileSync('mkdir', [bin]);
        stub('id', 'echo 0');
        stub('chown', 'exit 0');
        stub('iptables', 'exit 0');
        // Never let the test reach the host's IPv6 firewall either.
        stub('ip6tables', 'exit 0');
        // The entrypoint execs the service through setpriv; report what it would see.
        stub('setpriv', 'printf "%s" "${RENDER_EGRESS_LOCKDOWN_ACTIVE:-}"');
        const seen = execFileSync('sh', [resolve(process.cwd(), 'docker-entrypoint.sh')], {
          cwd: root,
          env: { PATH: `${bin}:/usr/bin:/bin`, RENDER_HOME: join(root, 'home'), ...env },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        expect(seen.trim().split('\n').at(-1) ?? '').toBe(expected);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
      // Spawning freshly written stub executables is slow on some hosts.
    },
    20_000,
  );

  const LO = '00000000000000000000000000000001 01 80 10 80 lo';
  const ETH = 'fe800000000000000042acfffe110002 02 40 20 80 eth0';
  it.each([
    ['IPv6 rules apply', [LO, ETH], 'exit 0', true],
    ['IPv6 rules fail on a container with IPv6', [LO, ETH], 'exit 1', false],
    ['only the IPv6 DROP policy fails', [LO, ETH], '[ "$1" != "-P" ]', false],
    ['IPv6 rules would fail but only loopback has IPv6', [LO], 'exit 1', true],
    ['IPv6 rules would fail but there is no IPv6 stack', [], 'exit 1', true],
  ] as const)(
    'IPv6 egress lockdown: %s',
    (_case, addresses, ip6tables, starts) => {
      const root = mkdtempSync(join(tmpdir(), 'entrypoint-v6-'));
      try {
        const bin = join(root, 'bin');
        execFileSync('mkdir', [bin]);
        const stub = (name: string, body: string) => {
          writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
          chmodSync(join(bin, name), 0o755);
        };
        stub('id', 'echo 0');
        stub('chown', 'exit 0');
        stub('iptables', 'exit 0');
        stub('ip6tables', ip6tables);
        // The entrypoint reads /proc/net/if_inet6 through cat.
        stub(
          'cat',
          addresses.length
            ? `printf '%s\\n' ${addresses.map((a) => `'${a}'`).join(' ')}`
            : 'exit 1',
        );
        stub('setpriv', 'printf "%s" "started:${RENDER_EGRESS_LOCKDOWN_ACTIVE:-}"');
        const result = spawnSync('sh', [resolve(process.cwd(), 'docker-entrypoint.sh')], {
          cwd: root,
          env: { PATH: `${bin}:/usr/bin:/bin`, RENDER_HOME: join(root, 'home') },
          encoding: 'utf8',
        });
        if (starts) {
          expect(result.status).toBe(0);
          expect(result.stdout).toContain('started:true');
        } else {
          expect(result.status).toBe(1);
          expect(result.stdout).not.toContain('started:');
          expect(result.stderr).toContain('Refusing to start unisolated');
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it('documents the complete preview API and admission contract', () => {
    const readme = read('README.md');
    for (const expected of [
      'POST /preview',
      'RENDER_PREVIEW_TIMEOUT_MS',
      'RENDER_PREVIEW_WAIT_MS',
      'RENDER_PREVIEW_MAX_IN_FLIGHT',
      'RENDER_PREVIEW_MAX_PER_USER',
      'RENDER_PREVIEW_MAX_JSON_BYTES',
      'preview_queue_full',
      'preview_per_user_limit',
      'capacity_busy',
      'reflects the render queue only',
      'hosted-library references',
      'return `422` instead of a misleading PNG',
    ]) {
      expect(readme).toContain(expected);
    }
  });
});
