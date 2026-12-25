import http from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';

import type { PreviewConnection } from '@/lib/server/sandbox/preview-connection';

const MAX_INPUT = 17 * 1024 * 1024;
const IDLE_MS = 30_000;
/** What the sandbox may be ahead of a slow browser. One connection carries 16 MiB at most. */
const READ_AHEAD = 4 * 1024 * 1024;

/** One authorized connection as the socket Node's HTTP client expects. */
function socketOf(connection: PreviewConnection, idle: NodeJS.Timeout, end: () => void): Socket {
  const reader = connection.output.getReader();
  let sent = 0;
  const socket = new Duplex({
    readableHighWaterMark: READ_AHEAD,
    read() {
      reader.read().then(
        ({ done, value }) => {
          idle.refresh();
          socket.push(done ? null : value);
        },
        () => socket.destroy(new Error('Preview disconnected.')),
      );
    },
    write(chunk: Buffer, _encoding, done) {
      idle.refresh();
      sent += chunk.length;
      if (sent > MAX_INPUT) done(new Error('Preview input limit'));
      else connection.write(chunk).then(() => done(), done);
    },
    destroy(error, done) {
      end();
      connection.close().catch(() => {});
      done(error);
    },
  });
  // The idle limit above stands in for the timeouts of a real socket.
  const unchanged = () => socket;
  return Object.assign(socket, {
    setNoDelay: unchanged,
    setKeepAlive: unchanged,
    setTimeout: unchanged,
  }) as unknown as Socket;
}

/** One authorized TCP connection carried by the host's SDK channel, without app-facing credentials. */
export function previewAgent(open: (signal: AbortSignal) => Promise<PreviewConnection>) {
  const agent = new http.Agent({ keepAlive: false, maxSockets: 1 });
  agent.createConnection = (_options, callback) => {
    const abort = new AbortController();
    let socket: Socket | undefined;
    const idle = setTimeout(() => {
      abort.abort();
      socket?.destroy(new Error('Preview disconnected.'));
    }, IDLE_MS);
    const end = () => {
      clearTimeout(idle);
      abort.abort();
    };
    const unanswered = new Promise<never>((_resolve, reject) =>
      abort.signal.addEventListener('abort', () => reject(new Error('Preview disconnected.')), {
        once: true,
      }),
    );
    Promise.race([open(abort.signal), unanswered]).then(
      (connection) => {
        socket = socketOf(connection, idle, end);
        callback!(null, socket);
      },
      (error: Error) => {
        end();
        callback!(error, undefined as unknown as Socket);
      },
    );
    return undefined;
  };
  return agent;
}
