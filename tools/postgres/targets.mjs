import { readdirSync } from 'node:fs';

// The release identity. Bump VERSION for every release: PostgreSQL's own version in
// the first two numbers, then our packaging revision. All four packages share it.
export const VERSION = '16.16.0';
// CI also builds and tests win32-x64, which is not released yet.
export const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
export const packageName = (platform) => `@openmaic/pg16-${platform}`;

/** Every path below `root`, named and ordered the same way on every platform. */
export const paths = (root) =>
  readdirSync(root, { recursive: true })
    .map((path) => path.replaceAll('\\', '/'))
    .sort();

/** The complete manifest. Checks compare against it, so nothing else can ship. */
export function manifest(platform) {
  const [os, cpu] = platform.split('-');
  return {
    name: packageName(platform),
    version: VERSION,
    description: `PostgreSQL 16.16 server programs for OpenMAIC local databases on ${platform}`,
    license: 'PostgreSQL',
    repository: {
      type: 'git',
      url: 'git+https://github.com/THU-MAIC/OpenMAIC.git',
      directory: 'tools/postgres',
    },
    os: [os],
    cpu: [cpu],
    ...(os === 'linux' && { libc: ['glibc'] }),
  };
}
