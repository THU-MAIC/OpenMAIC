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
export const CONNECTION_FILE_ENV = 'OPENMAIC_RUNTIME_CONNECTION_FILE';

export const DEFAULT_HOST = '127.0.0.1';

export interface RuntimeListenConfig {
  readonly host: string;
  /** 0 picks a free port; the connection file names the one chosen. */
  readonly port: number;
  readonly connectionFile: string;
}

export function readListenConfig(env: RuntimeEnv = process.env): RuntimeListenConfig {
  const host = env[HOST_ENV]?.trim() || DEFAULT_HOST;
  const rawPort = env[PORT_ENV]?.trim() || undefined;
  const port = rawPort ? Number(rawPort) : 0;
  if (!/^\d{1,5}$/.test(rawPort ?? '0') || port > 65535) {
    throw new Error(
      `${PORT_ENV} must be a port number from 0 to 65535, got ${JSON.stringify(rawPort)}.`,
    );
  }
  // The web server's build includes this file (../embedded.ts): without the
  // comment its tracer takes the unknown path for a reason to ship the whole
  // repository in the standalone output.
  const connectionFile = path.resolve(
    /* turbopackIgnore: true */ env[CONNECTION_FILE_ENV]?.trim() ||
      path.join(process.cwd(), 'data', 'runtime', 'connection.json'),
  );
  return { host, port, connectionFile };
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
