export function createSemaphore(size: number) {
  let available = Math.max(1, Math.floor(size) || 1);
  const waiting: Array<() => void> = [];
  return {
    async run<R>(fn: () => Promise<R>): Promise<R> {
      if (available > 0) available--;
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        return await fn();
      } finally {
        // Transfer the slot directly so new arrivals cannot jump the queue.
        const next = waiting.shift();
        if (next) next();
        else available++;
      }
    },
  };
}

interface MapOptions {
  shouldContinue?: () => boolean;
}

export function lazyBoundedMap<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  options?: MapOptions,
): Array<Promise<R | undefined>> {
  const slots = createSemaphore(Math.min(limit, items.length));
  return items.map((item, index) =>
    slots.run(async () => {
      if (options?.shouldContinue && !options.shouldContinue()) return undefined;
      return fn(item, index);
    }),
  );
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  options?: MapOptions,
): Promise<Array<R | undefined>> {
  return Promise.all(lazyBoundedMap(items, limit, fn, options));
}
