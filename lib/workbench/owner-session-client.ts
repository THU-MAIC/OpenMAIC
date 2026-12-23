import {
  watchOwnerNotifications,
  type OwnerNotificationsWatch,
} from '@/lib/owner-notifications-client';
import { newestFirst, type ProHomeSessionItem } from '@/lib/workbench/pro-home-data';

export const SESSION_RECONCILE_MIN_MS = 60_000;
export const SESSION_RECONCILE_JITTER_MS = 15_000;

type SessionListState = 'loading' | 'ready' | 'error';

interface OwnerSessionClientOptions {
  readonly fetchSessions: () => Promise<ProHomeSessionItem[]>;
  /** `snapshot` publishes a list as the server answered it. */
  readonly onSessions: (
    sessions: readonly ProHomeSessionItem[],
    source?: 'incremental' | 'snapshot',
  ) => void;
  readonly onState: (state: SessionListState) => void;
  readonly watch?: typeof watchOwnerNotifications;
  readonly random?: () => number;
}

/**
 * The owner's conversation list: read whole when the page opens, whenever the
 * page's notification stream names a conversation or catches up, and every
 * 60-75 seconds. The stream only says when to read, so a dead one delays the
 * list and never makes it wrong. After a claim the stream comes back for the
 * account, and the list read then replaces the one of the retired identity.
 *
 * The minute-scale read also covers a rolling deploy: a server from before the
 * notifications named conversations changes them without a word.
 */
export class OwnerSessionClient {
  private sessions: readonly ProHomeSessionItem[] = [];
  private notifications: OwnerNotificationsWatch | null = null;
  private epoch = 0;
  private stopped = true;
  private requestInFlight = false;
  private requestPending = false;
  private titleMutationRevision = 0;
  private titleMutations = new Map<
    string,
    { readonly revision: number; readonly title: string | null; readonly settled: boolean }
  >();
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: OwnerSessionClientOptions) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.requestFullFetch(true);
    this.notifications = (this.options.watch ?? watchOwnerNotifications)({
      onCaughtUp: () => this.requestFullFetch(),
      onChange: ({ type }) => {
        if (type === 'session') this.requestFullFetch();
      },
    });
    this.scheduleReconciliation();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.epoch += 1;
    this.notifications?.close();
    this.notifications = null;
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = null;
    this.titleMutationRevision = 0;
    this.titleMutations.clear();
  }

  requestFullFetch(showLoading = false): void {
    if (this.stopped) return;
    if (showLoading) this.options.onState('loading');
    if (this.requestInFlight) {
      this.requestPending = true;
      return;
    }
    this.runFullFetch();
  }

  updateSessions(
    update: (sessions: readonly ProHomeSessionItem[]) => readonly ProHomeSessionItem[],
  ): void {
    const next = update(this.sessions);
    if (next === this.sessions) return;
    this.sessions = next;
    this.options.onSessions(next);
  }

  /** A local title decision retained until a post-settlement snapshot confirms it. */
  updateSessionTitle(sessionId: string, title: string | null, settled: boolean): number {
    const revision = (this.titleMutationRevision += 1);
    this.titleMutations.set(sessionId, {
      revision,
      title,
      settled,
    });
    this.updateSessions((sessions) =>
      sessions.map((session) => (session.id === sessionId ? { ...session, title } : session)),
    );
    return revision;
  }

  isSessionTitleRevisionCurrent(sessionId: string, revision: number): boolean {
    return this.titleMutations.get(sessionId)?.revision === revision;
  }

  /**
   * The local title decision a full owner snapshot has not confirmed yet.
   * The wrapper is intentional: `null` is a real decision (clear the manual
   * title), while a null return means this client has no decision to preserve.
   */
  getUnconfirmedSessionTitle(sessionId: string): { readonly title: string | null } | null {
    const mutation = this.titleMutations.get(sessionId);
    return mutation ? { title: mutation.title } : null;
  }

  private runFullFetch(): void {
    this.requestInFlight = true;
    const epoch = this.epoch;
    // Only a list read that began after the rename settled confirms it.
    const settledBefore = new Map(
      [...this.titleMutations].filter(([, mutation]) => mutation.settled),
    );
    void this.options
      .fetchSessions()
      .then((snapshot) => {
        if (this.stopped || epoch !== this.epoch) return;
        for (const [sessionId, mutation] of settledBefore) {
          if (this.titleMutations.get(sessionId) === mutation)
            this.titleMutations.delete(sessionId);
        }
        this.sessions = newestFirst(snapshot).map((session) => {
          const mutation = this.titleMutations.get(session.id);
          return mutation ? { ...session, title: mutation.title } : session;
        });
        this.options.onSessions(this.sessions, 'snapshot');
        this.options.onState('ready');
      })
      .catch(() => {
        if (!this.stopped && epoch === this.epoch) this.options.onState('error');
      })
      .finally(() => {
        this.requestInFlight = false;
        if (!this.stopped && this.requestPending) {
          this.requestPending = false;
          this.runFullFetch();
        }
      });
  }

  private scheduleReconciliation(): void {
    const random = this.options.random ?? Math.random;
    const delay = SESSION_RECONCILE_MIN_MS + random() * SESSION_RECONCILE_JITTER_MS;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      if (this.stopped) return;
      this.requestFullFetch();
      this.scheduleReconciliation();
    }, delay);
  }
}
