// Preloaded into the web server's process, before Next listens. Next takes requests before
// `instrumentation.ts` has run, so they wait here for what that puts in front of it
// (`lib/server/web-front.ts`): none passes the checks by being early.
import http from 'node:http';
import https from 'node:https';

const FRONT = Symbol.for('openmaic.web-front');

/**
 * @typedef {(
 *   req: http.IncomingMessage,
 *   res: http.ServerResponse,
 *   toNext: () => void,
 * ) => Promise<void>} WebFront
 */

/** @returns {PromiseWithResolvers<WebFront>} */
function install() {
  /** @type {PromiseWithResolvers<WebFront>} */
  const front = Promise.withResolvers();
  for (const { prototype } of [http.Server, https.Server]) {
    const { emit } = prototype;
    prototype.emit = function (/** @type {string} */ event, /** @type {any[]} */ ...args) {
      const pass = () => emit.call(this, event, ...args);
      if (event !== 'request') return pass();
      void front.promise.then((serve) => serve(args[0], args[1], pass));
      return true;
    };
  }
  return front;
}

// Next bundles a copy of this file for `instrumentation.ts`; both mean the same front.
const process_ = /** @type {Record<symbol, PromiseWithResolvers<WebFront>>} */ (globalThis);
const front = (process_[FRONT] ??= install());

/** @param {WebFront} serve */
export const setWebFront = (serve) => front.resolve(serve);
