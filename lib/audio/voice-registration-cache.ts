import { createHash } from 'node:crypto';

import type { VoiceRegistrationConfig } from './voice-registration';

/** Connection and policy isolation shared by agent and adapter registration caches. */
export function voiceRegistrationConfigKey(cfg: VoiceRegistrationConfig): string {
  return createHash('sha256')
    .update(cfg.baseUrl)
    .update('\0')
    .update(cfg.apiKey || '')
    .update('\0')
    .update(cfg.model || '')
    .update('\0')
    .update(cfg.publicOnly ? 'public-only' : cfg.managed ? 'managed' : 'server-policy')
    .digest('hex');
}

/** Identity of the provider request: wire name and decoded audio, never display metadata. */
export function voiceRegistrationKey(
  configKey: string,
  wireName: string,
  audio: Uint8Array,
): string {
  return createHash('sha256')
    .update(configKey)
    .update('\0')
    .update(wireName)
    .update('\0')
    .update(audio)
    .digest('hex');
}

/** Cancel only this caller's wait; the shared registration keeps its own lifetime. */
export function waitForVoiceRegistration<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
    // Observe the shared operation even when this caller has already left.
    pending.then(
      (voiceId) => {
        signal.removeEventListener('abort', aborted);
        resolve(voiceId);
      },
      (error) => {
        signal.removeEventListener('abort', aborted);
        reject(error);
      },
    );
  });
}

interface PendingRegistration {
  controller: AbortController;
  promise: Promise<string>;
  waiters: number;
}

/** Share only concurrent calls for the same personal account, sample and enrollment name. */
export function personalVoiceRegistrations() {
  const inFlight = new Map<string, PendingRegistration>();
  return async (
    cfg: VoiceRegistrationConfig,
    name: string,
    audio: Uint8Array,
    signal: AbortSignal | undefined,
    create: (signal?: AbortSignal) => Promise<string>,
  ): Promise<string> => {
    // A deployment key spans owners. Each managed registration creates its own voice.
    if (cfg.managed) return create(signal);
    const key = voiceRegistrationKey(voiceRegistrationConfigKey(cfg), name, audio);
    signal?.throwIfAborted();
    let pending = inFlight.get(key);
    if (!pending) {
      const controller = new AbortController();
      const registrationSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
      const promise = create(registrationSignal).finally(() => {
        if (inFlight.get(key)?.controller === controller) inFlight.delete(key);
      });
      pending = { controller, promise, waiters: 0 };
      inFlight.set(key, pending);
    }
    pending.waiters++;
    if (!signal) return pending.promise;

    const leave = () => {
      pending.waiters--;
      if (pending.waiters === 0 && inFlight.get(key) === pending) {
        // An immediate retry must start a fresh upload, even if this one settles late.
        inFlight.delete(key);
        pending.controller.abort(signal.reason);
      }
    };
    signal.addEventListener('abort', leave, { once: true });
    try {
      return await waitForVoiceRegistration(pending.promise, signal);
    } finally {
      signal.removeEventListener('abort', leave);
    }
  };
}
