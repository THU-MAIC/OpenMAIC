/**
 * Keeps values of a browser store the same as the owner's on the server.
 *
 * The store stays what the page shows, at once and while the Runtime is away.
 * Next to its values it keeps the server's last known ones (`OwnerCopy`), and
 * a field that differs from those is a change of the user's that is not saved.
 * Everything follows from that: a read takes each other field from the server,
 * a save sends exactly these fields, and a change made while the server is
 * away is still known as one after a reload.
 *
 * A browser that has no copy yet does not know which of its values are
 * changes. The server's win then, except over what the user changes from here
 * on; a server that has none is given this browser's, once.
 */
import { isEqual, pickBy } from 'lodash';

import type { OwnerCopy } from '@/lib/store/owner-copy';
import { newCommandId } from '@/lib/utils/command-id';
import { isAnswerLost, sendCommand } from '@/lib/utils/runtime-command';
import { RuntimeApiError, type CommandReceipt } from '@/runtime/contract/generated/sdk';

/** How long typing or a slider settles before the change is saved. */
export const SAVE_DELAY_MS = 500;
/** The pause after a failure, doubled up to the limit while it goes on. */
const RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;
/** A single failure is usually over by the next try; the user hears of the second. */
const FAILURES_BEFORE_NOTICE = 2;
/** Conflicts in a row that are read and saved again at once. */
const MAX_CONFLICTS = 5;

/** A store's values as the contract names them. */
export interface OwnerValuesStore<Values extends object> {
  resource: 'profile' | 'preferences';
  defaults: Values;
  /** The values now. One that is absent has nothing to save, whatever the server has. */
  read: () => Values;
  copy: () => OwnerCopy<Values> | undefined;
  /** Take over `values` for `fields`, and remember `copy`, in one change of the store. */
  write: (values: Values, fields: (keyof Values)[], copy: OwnerCopy<Values>) => void;
  /** Back to the defaults, without a copy. What belongs to the device stays. */
  reset: () => void;
  subscribe: (listener: () => void) => () => void;
  fetch: () => Promise<{ seq: number; values: Values }>;
  send: (
    idempotencyKey: string,
    change: Partial<Values>,
    baseSeq: number,
  ) => Promise<CommandReceipt>;
}

export interface OwnerValuesSync {
  /** Read the server's again, unless `seq` is one that is known already. */
  refresh: (seq?: number) => void;
  /** Save what is waiting, without its delay. */
  flush: () => void;
  close: () => void;
}

const refusal = (error: unknown) => (error instanceof RuntimeApiError ? error : undefined);

/** Whether the same request may succeed later without anything being changed. */
function isPassing(error: unknown): boolean {
  const refused = refusal(error);
  return !refused || refused.status >= 500 || refused.status === 429 || isAnswerLost(error);
}

/** Sync one store for the owner this page has now, until it is closed. */
export function syncOwnerValues<Values extends object>(
  store: OwnerValuesStore<Values>,
  options: {
    owner: () => Promise<string>;
    /** The server answered for this owner: its changes are announced from now on. */
    onSaved: () => void;
    /** Whether a change of the user's could not be saved, with the code of the refusal. */
    onUnsaved: (unsaved: boolean, code?: string) => void;
  },
): OwnerValuesSync {
  let closed = false;
  let owner: string | undefined;
  /** What this browser had before anything was read: not known to be changes. */
  let initial = store.read();
  let base: { seq: number; values: Values } | undefined;
  /** The server has none, and is offered what this browser has. */
  let uploading = false;
  /** This owner has none on the server: everything stays here. */
  let localOnly = false;
  let stale = true;
  let due = false;
  let running = false;
  let failures = 0;
  let conflicts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { key: string; change: Partial<Values>; seq: number } | undefined;
  let seen = initial;

  /** The fields the user changed since `values`. */
  const changes = (values: Values): Partial<Values> =>
    pickBy(
      store.read(),
      (value, field) => value !== undefined && !isEqual(value, values[field as keyof Values]),
    ) as Partial<Values>;
  const hasChanges = () => Object.keys(changes(base?.values ?? initial)).length > 0;

  async function read(): Promise<void> {
    owner ??= await options.owner();
    if (closed) return;
    let copy = store.copy();
    if (copy && copy.owner !== owner) {
      store.reset();
      initial = store.read();
      copy = undefined;
    }
    base ??= copy?.saved;
    const server = await store.fetch();
    if (closed) return;
    // What was only offered to the server is not known to be changes.
    if (server.seq === 0 || uploading) base = undefined;
    const known = base?.values ?? (server.seq === 0 ? store.defaults : initial);
    const changed = changes(known);
    uploading = server.seq === 0 && Object.keys(changed).length > 0;
    base = server;
    // A field is taken over whole; the user's changes stay as they are.
    const fields = (Object.keys({ ...known, ...server.values }) as (keyof Values)[]).filter(
      (field) => !(field in changed) && !isEqual(server.values[field], known[field]),
    );
    // Until they are uploaded, a reload has to find these values unsaved.
    store.write(server.values, fields, uploading ? { owner } : { owner, saved: server });
    options.onSaved();
  }

  async function save(change: Partial<Values>): Promise<void> {
    const { seq, values } = base!;
    if (!pending || pending.seq !== seq || !isEqual(pending.change, change)) {
      pending = { key: newCommandId(`save-${store.resource}`), change, seq };
    }
    let receipt: CommandReceipt;
    try {
      receipt = await sendCommand(
        `save-${store.resource}`,
        (key) => {
          // The next one to use this browser is not to be sent these.
          if (closed) throw new Error('The owner of this page changed');
          return store.send(key, change, seq);
        },
        pending.key,
      );
    } catch (error) {
      if (refusal(error)?.code !== 'CONFLICT' || closed) throw error;
      if (++conflicts > MAX_CONFLICTS) throw error;
      pending = undefined;
      stale = true;
      return;
    }
    if (closed) return;
    pending = undefined;
    conflicts = 0;
    uploading = false;
    base = { seq: receipt.seq, values: { ...values, ...change } };
    // Something else was saved in between.
    if (receipt.duplicate || receipt.seq !== seq + 1) stale = true;
    store.write(base.values, [], { owner: owner!, saved: base });
  }

  function schedule(delay: number): void {
    clearTimeout(timer);
    timer = setTimeout(() => {
      due = true;
      void run();
    }, delay);
  }

  function fail(error: unknown): void {
    const code = refusal(error)?.code;
    if (code === 'NOT_FOUND') {
      localOnly = true;
      store.write(store.defaults, [], { owner: owner! });
      options.onUnsaved(false);
      return;
    }
    failures += 1;
    const passing = isPassing(error);
    if (hasChanges() && (!passing || failures >= FAILURES_BEFORE_NOTICE)) {
      options.onUnsaved(true, code);
    }
    if (passing) schedule(Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS));
  }

  /** One request at a time, so changes are saved in the order they were made. */
  async function run(): Promise<void> {
    if (running || closed || localOnly) return;
    running = true;
    try {
      while (!closed) {
        if (stale) {
          // First, so that a change announced while it is read is read as well.
          stale = false;
          await read().catch((error) => {
            stale = true;
            throw error;
          });
          continue;
        }
        const change = changes(base!.values);
        if (Object.keys(change).length === 0) {
          due = false;
          failures = 0;
          options.onUnsaved(false);
          break;
        }
        if (!due && !uploading) {
          schedule(SAVE_DELAY_MS);
          break;
        }
        due = false;
        await save(change);
        failures = 0;
      }
    } catch (error) {
      if (!closed) fail(error);
    } finally {
      running = false;
    }
  }

  const unsubscribe = store.subscribe(() => {
    const now = store.read();
    if (isEqual(now, seen)) return;
    seen = now;
    if (!localOnly && hasChanges()) schedule(SAVE_DELAY_MS);
  });
  void run();

  return {
    refresh: (seq) => {
      if (seq !== undefined && base && seq <= base.seq) return;
      stale = true;
      void run();
    },
    flush: () => {
      if (localOnly || !base || !hasChanges()) return;
      due = true;
      void run();
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
      unsubscribe();
    },
  };
}
