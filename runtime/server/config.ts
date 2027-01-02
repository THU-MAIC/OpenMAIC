/**
 * Where the runtime listens and writes its connection file, from the
 * environment. Every setting is optional; the defaults listen on loopback
 * only.
 */
import { isIP } from 'node:net';
import path from 'node:path';

/** The environment the settings are read from. */
export type RuntimeEnv = Readonly<Record<string, string | undefined>>;

export const HOST_ENV = 'OPENMAIC_RUNTIME_HOST';
export const PORT_ENV = 'OPENMAIC_RUNTIME_PORT';
/** What hosting platforms set. Read where {@link PORT_ENV} is not set. */
const PLATFORM_PORT_ENV = 'PORT';
export const CONNECTION_FILE_ENV = 'OPENMAIC_RUNTIME_CONNECTION_FILE';
export const PUBLIC_ENV = 'OPENMAIC_RUNTIME_PUBLIC';
export const ROLE_ENV = 'OPENMAIC_RUNTIME_ROLE';

export const DEFAULT_HOST = '127.0.0.1';

export interface RuntimeListenConfig {
  readonly host: string;
  /** 0 picks a free port; the connection file names the one chosen. */
  readonly port: number;
  readonly connectionFile: string;
}

export function readListenConfig(env: RuntimeEnv = process.env): RuntimeListenConfig {
  const host = env[HOST_ENV]?.trim() || DEFAULT_HOST;
  const rawPort = env[PORT_ENV]?.trim() || env[PLATFORM_PORT_ENV]?.trim() || undefined;
  const port = rawPort ? Number(rawPort) : 0;
  if (!/^\d{1,5}$/.test(rawPort ?? '0') || port > 65535) {
    throw new Error(
      `${PORT_ENV} must be a port number from 0 to 65535, got ${JSON.stringify(rawPort)}.`,
    );
  }
  const connectionFile = path.resolve(
    env[CONNECTION_FILE_ENV]?.trim() ||
      path.join(process.cwd(), 'data', 'runtime', 'connection.json'),
  );
  return { host, port, connectionFile };
}

/** `api`: only the HTTP server. `worker`: only the background workers. */
export type RuntimeRole = 'all' | 'api' | 'worker';

export function readRole(env: RuntimeEnv = process.env): RuntimeRole {
  const role = env[ROLE_ENV]?.trim() || 'all';
  if (role !== 'all' && role !== 'api' && role !== 'worker') {
    throw new Error(`${ROLE_ENV} must be all, api or worker, got ${JSON.stringify(role)}.`);
  }
  return role;
}

/** Whether the operator said that browsers reach this process directly. */
export function readPublic(env: RuntimeEnv = process.env): boolean {
  const value = env[PUBLIC_ENV]?.trim().toLowerCase() || 'false';
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  // A typo must not leave a public process in its private mode.
  throw new Error(`${PUBLIC_ENV} must be true or false, got ${JSON.stringify(value)}.`);
}

/** Whether an address only accepts connections from this machine. */
export function isLoopbackAddress(host: string): boolean {
  const address = host.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (address === 'localhost') return true;
  switch (isIP(address)) {
    case 4:
      return address.split('.')[0] === '127';
    case 6:
      return address === '::1' || /^::ffff:127\./.test(address);
    default:
      return false;
  }
}

/** The address a client on this machine connects to for a bound address. */
export function connectUrl(address: string, port: number): string {
  if (address === '0.0.0.0') return `http://127.0.0.1:${port}`;
  if (address === '::') return `http://[::1]:${port}`;
  return isIP(address) === 6 ? `http://[${address}]:${port}` : `http://${address}:${port}`;
}
