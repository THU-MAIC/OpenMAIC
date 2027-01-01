/**
 * How many bytes of large request bodies the process holds at once. A body that
 * does not fit waits unread, in the order the requests came, so it takes no
 * memory here while it waits.
 */
export class BodyBudget {
  private free: number;
  private readonly waiting: { readonly bytes: number; readonly start: () => void }[] = [];

  /** `total` must be at least the largest body, which could never start otherwise. */
  constructor(total: number) {
    this.free = total;
  }

  /** Resolves once `bytes` fit, with what gives them back. Rejects when `signal` aborts first. */
  hold(bytes: number, signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const leave = () => {
        this.waiting.splice(this.waiting.indexOf(entry), 1);
        reject(signal.reason);
        this.startWaiting();
      };
      const entry = {
        bytes,
        start: () => {
          signal.removeEventListener('abort', leave);
          resolve(() => {
            this.free += bytes;
            this.startWaiting();
          });
        },
      };
      signal.addEventListener('abort', leave, { once: true });
      this.waiting.push(entry);
      this.startWaiting();
    });
  }

  private startWaiting(): void {
    while (this.waiting.length > 0 && this.waiting[0].bytes <= this.free) {
      const next = this.waiting.shift()!;
      this.free -= next.bytes;
      next.start();
    }
  }
}
