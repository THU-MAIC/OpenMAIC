import type { Cluster, Options } from './files';

/** A server that is ready. `host` is its private socket directory, or 127.0.0.1. */
export interface Running {
  cluster: Cluster;
  pid: number;
  host: string;
  port: number;
}

/** How this computer reaches a managed server, and tells it from any other. */
export interface Transport {
  /** For initdb, and then the rules of pg_hba.conf. */
  auth: string[];
  rules: string[];
  url(server: Pick<Running, 'host' | 'port'>, password: string): string;
  /** SQL that is true when the server only listens where `$1` names it. */
  isLocal: string;
  /** Start the server and wait until it is ready. */
  launch(options: Options, cluster: Cluster): Promise<Running>;
  /** Check the files of a running server before anything connects to it. */
  verify(server: Running): void;
  /** Check that this backend, which accepted our password, belongs to the server's process. */
  owns(server: Running, backend: number): boolean;
  /** The server that an ended launcher left behind, or nothing after removing its leftovers. */
  previous(options: Options, cluster: Cluster, pid: number): Promise<Running | undefined>;
  /** Check, then remove, what a server needed outside its data directory. */
  confirm(options: Options, server: Running): void;
  release(options: Options, server: Running): void;
  /** The same after a failed first start. */
  discard(options: Options): void;
}
