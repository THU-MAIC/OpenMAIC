/**
 * The Runtime's listener as a process of its own, serving previews. A spec answers
 * for the sandbox service at the address in the first argument, and for the
 * application at the port in the second.
 */
import { once } from 'node:events';
import { connect } from 'node:net';
import { Readable } from 'node:stream';

import { SandboxError } from '@/lib/sandbox/errors';
import { listen } from '@/runtime/server/http';
import { serviceKeyIdentity } from '@/runtime/server/service-key';

const [service, applicationPort, port] = process.argv.slice(2);

void listen(
  {
    authenticator: {
      localToken: 'unused-local-token',
      localOwner: () => {
        throw new Error('Only previews are served');
      },
      identity: serviceKeyIdentity(undefined),
    },
    handlers: {},
    previews: {
      async previewTarget(ticket, host, activity, document, bootstrap) {
        const response = await fetch(service, {
          method: 'POST',
          body: JSON.stringify({ ticket, host, activity, document, bootstrap }),
        });
        if (!response.ok)
          throw new SandboxError('SANDBOX_PREVIEW_FORBIDDEN', response.status, 'Refused.');
        return response.json();
      },
      async openPreviewConnection(_ticket, _host, signal) {
        const socket = connect(Number(applicationPort), '127.0.0.1');
        await once(socket, 'connect');
        signal.addEventListener('abort', () => socket.destroy(), { once: true });
        return {
          output: Readable.toWeb(socket) as ReadableStream<Uint8Array>,
          write: (data) =>
            new Promise((resolve, reject) =>
              socket.write(data, (error) => (error ? reject(error) : resolve())),
            ),
          close: async () => void socket.destroy(),
        };
      },
    },
  },
  '127.0.0.1',
  Number(port),
).then(() => console.log('listening'));
