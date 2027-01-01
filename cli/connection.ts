/**
 * Requests to the runtime that survive its restart: the target is resolved
 * again before each one, a new runtime's capabilities are checked before it is
 * used, and a lost connection is retried with a growing, bounded delay.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import {
  CONTRACT_VERSION,
  createRuntimeClient,
  readFrames,
  RuntimeApiError,
  type GenerationStreamFrame,
  type PblStudyFrame,
  type RequestOptions,
  type RuntimeClient,
  type SessionStreamFrame,
} from '../runtime/contract/generated/sdk';

import { CliError, EXIT } from './errors';
import { refusalText, type Resource } from './refusals';
import { NoTargetError, type ResolveTarget, type RuntimeTarget } from './target';

export interface ConnectionTimings {
  /** An answer has to start within this time. */
  requestTimeoutMs: number;
  firstDelayMs: number;
  maxDelayMs: number;
  /** A runtime that stays away this long is given up. */
  giveUpAfterMs: number;
}

const TIMINGS: ConnectionTimings = {
  requestTimeoutMs: 30_000,
  firstDelayMs: 250,
  maxDelayMs: 5_000,
  giveUpAfterMs: 120_000,
};

/** A connection that held this long was a good one: losing it starts a new outage. */
const STABLE_MS = 10_000;

/**
 * `0.4.0` can serve a client of `0.4.0` and of any earlier `0.x`: a minor
 * version only adds what an existing client can ignore
 * (`runtime/contract/version.ts`).
 */
export function contractProblem(served: string, needed = CONTRACT_VERSION): string | null {
  const [servedMajor, servedMinor] = served.split('.').map(Number);
  const [major, minor] = needed.split('.').map(Number) as [number, number];
  if (servedMajor === major && servedMinor! >= minor) return null;
  const older = servedMajor! < major || (servedMajor === major && servedMinor! < minor);
  return (
    `The runtime serves contract ${served}, but this CLI needs ${needed} or a later ${major}.x. ` +
    (older
      ? 'Restart the runtime from this version of OpenMAIC.'
      : 'Update this CLI to the version of the runtime.')
  );
}

/** The network failed, as fetch reports it, or the runtime did not answer in time. */
export function isUnreachable(error: unknown): boolean {
  return (
    (error instanceof TypeError && 'cause' in error) ||
    (error as Error | null)?.name === 'TimeoutError'
  );
}

const isUnauthorized = (error: unknown) => error instanceof RuntimeApiError && error.status === 401;

/** Whether the runtime may be back later: it went away, or a new one is starting. */
function isLoss(error: unknown): boolean {
  // 401: on a fixed port, a new runtime listens just before it writes its connection file.
  return error instanceof NoTargetError || isUnreachable(error) || isUnauthorized(error);
}

async function readCapabilities(
  client: RuntimeClient,
  target: RuntimeTarget,
  options: RequestOptions,
) {
  const capabilities = await client.getCapabilities({}, options).catch((error: unknown) => {
    if (options.signal?.aborted || isUnreachable(error) || isUnauthorized(error)) throw error;
    return null;
  });
  if (typeof capabilities?.contractVersion === 'string' && Array.isArray(capabilities.features)) {
    return capabilities;
  }
  // Another program took the port of a runtime that is gone.
  throw new NoTargetError(
    `What answers at ${target.url}, the address in ${target.source}, is not an OpenMAIC runtime.\n` +
      'Start one with: openmaic serve',
  );
}

async function connect(
  target: RuntimeTarget,
  resource: Resource,
  options: RequestOptions,
): Promise<RuntimeClient> {
  const client = createRuntimeClient({ baseUrl: target.url, token: target.token });
  const { contractVersion, features } = await readCapabilities(client, target, options);
  const feature =
    resource === 'study' ? 'pbl-studies' : resource === 'profile' ? resource : `${resource}s`;
  const problem =
    contractProblem(contractVersion) ??
    (features.includes(feature)
      ? null
      : `The runtime at ${target.url} does not offer "${feature}", which this command needs.` +
        (resource === 'session' || resource === 'skill' || resource === 'study'
          ? '\nSet OPENMAIC_AGENT_RUNTIME_ENABLED=true for it, then restart it.'
          : ''));
  if (problem) throw new CliError(EXIT.connection, problem);
  return client;
}

export class RuntimeConnection {
  private current?: { target: RuntimeTarget; client: RuntimeClient };
  /** Since when requests succeed; undefined during an outage. */
  private upSince?: number;
  private outage?: { since: number; attempts: number };

  constructor(
    private readonly resolve: ResolveTarget,
    private readonly notice: (text: string) => void,
    private readonly signal: AbortSignal,
    private readonly timings: ConnectionTimings = TIMINGS,
    /** What the command works on. */
    private readonly resource: Resource = 'generation',
  ) {}

  /**
   * One request, sent again until the runtime answers it. `send` must be
   * safe to repeat: a command keeps one idempotency key for all its attempts.
   * Only a runtime that answered before is waited for.
   */
  async request<T>(
    send: (client: RuntimeClient, options: RequestOptions) => Promise<T>,
    /** What it asks for, if that is not what the command works on. */
    resource = this.resource,
    /** For an answer that takes longer than others to start. */
    timeoutMs = this.timings.requestTimeoutMs,
  ): Promise<T> {
    for (;;) {
      try {
        const answer = await this.attempt(send, timeoutMs);
        if (this.outage && this.upSince === undefined) this.notice('Connected again.');
        this.upSince ??= Date.now();
        return answer;
      } catch (error) {
        this.signal.throwIfAborted();
        if (this.current && isLoss(error)) await this.waitAfterLoss();
        else throw this.explained(error, resource);
      }
    }
  }

  /**
   * The frames of a stream after `afterSeq`, across disconnects and restarts,
   * each event once and in order. Study streams send replacement snapshots,
   * including changes to a reply at the same revision.
   */
  async *frames<Frame extends GenerationStreamFrame | SessionStreamFrame | PblStudyFrame>(
    open: (client: RuntimeClient, afterSeq: number, options: RequestOptions) => Promise<Response>,
    afterSeq: number,
  ): AsyncGenerator<Frame, void, void> {
    let cursor = afterSeq;
    for (;;) {
      const response = await this.request((client, options) => open(client, cursor, options));
      try {
        for await (const frame of readFrames<Frame>(response)) {
          if ('phase' in frame) {
            if (frame.seq <= cursor) continue;
            cursor = frame.seq;
          } else if ('oldestSeq' in frame) {
            cursor = frame.oldestSeq - 1;
          } else if (frame.type === 'snapshot' && 'view' in frame) {
            cursor = frame.seq;
          }
          yield frame;
        }
      } catch (error) {
        this.signal.throwIfAborted();
        if (!isLoss(error)) throw error;
      }
      await this.waitAfterLoss();
    }
  }

  private async attempt<T>(
    send: (client: RuntimeClient, options: RequestOptions) => Promise<T>,
    timeoutMs: number,
  ): Promise<T> {
    // Until the answer starts; a stream stays open after it.
    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new DOMException('The runtime did not answer', 'TimeoutError')),
      timeoutMs,
    );
    const options = { signal: AbortSignal.any([this.signal, timeout.signal]) };
    try {
      const target = this.resolve();
      const same =
        this.current?.target.url === target.url && this.current.target.token === target.token;
      if (!this.current || !same) {
        this.current = { target, client: await connect(target, this.resource, options) };
      }
      return await send(this.current.client, options);
    } finally {
      clearTimeout(timer);
    }
  }

  private async waitAfterLoss(): Promise<void> {
    const { firstDelayMs, maxDelayMs, giveUpAfterMs } = this.timings;
    const now = Date.now();
    if (!this.outage || (this.upSince !== undefined && now - this.upSince >= STABLE_MS)) {
      this.outage = { since: now, attempts: 0 };
    }
    // Also when the very first request is lost: the wait may be a long one.
    if (this.upSince !== undefined || !this.outage.attempts) {
      this.notice('Lost the runtime; connecting again...');
    }
    this.upSince = undefined;
    if (now - this.outage.since >= giveUpAfterMs) {
      throw new CliError(
        EXIT.connection,
        `The runtime did not come back within ${Math.round(giveUpAfterMs / 1000)} seconds.\n` +
          'Start it with: openmaic serve',
      );
    }
    const delay = Math.min(firstDelayMs * 2 ** this.outage.attempts, maxDelayMs);
    this.outage.attempts += 1;
    await sleep(delay, undefined, { signal: this.signal });
  }

  /** What the user is told about a request that is not tried again. */
  private explained(error: unknown, resource: Resource): unknown {
    if (error instanceof CliError) return error;
    if (this.current) {
      if (!(error instanceof RuntimeApiError)) return error;
      return new CliError(EXIT.refused, refusalText(error, resource));
    }
    const { url, source } = this.resolve();
    if (isUnauthorized(error)) {
      return new CliError(
        EXIT.connection,
        `The runtime at ${url} refused the token in ${source}.\n` +
          'The file is not from the runtime that runs there now; restart it to write a new one.',
      );
    }
    if (!isUnreachable(error)) return error;
    return new CliError(
      EXIT.connection,
      `Cannot reach the runtime at ${url}, the address in ${source}.\n` +
        'If it is not running, start it with: openmaic serve',
    );
  }
}
