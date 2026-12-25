'use client';

/** The browser side of buying from a plan's account: what is on sale, and one order at a time. */
import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  PaymentMethod,
  PlanAgreement,
  PlanOffer,
  PlanOrder,
  PlanProduct,
  PlanShop,
  PurchaseRefusal,
} from './purchase';

/** The provider looks for a payment no more often than this. */
const CHECK_MS = 4000;

const REFUSALS: readonly PurchaseRefusal[] = [
  'RECONNECT',
  'PHONE_REQUIRED',
  'AGREEMENTS_CHANGED',
  'NOT_ON_SALE',
];

type Answer<T> =
  | { value: T; refusal?: undefined }
  | { value?: undefined; refusal: PurchaseRefusal };

async function post<T>(path: 'shop' | 'order', body: object): Promise<Answer<T>> {
  try {
    const response = await fetch(`/api/plan-accounts/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const answer = await response.json();
    if (response.ok) return { value: answer as T };
    const code = answer?.error?.code;
    return { refusal: REFUSALS.includes(code) ? code : 'UNAVAILABLE' };
  } catch {
    return { refusal: 'UNAVAILABLE' };
  }
}

/** What the plan of a provider sells; asked again whenever `state` changes. */
export function usePlanShop(provider: string, state: string | undefined) {
  const [answer, setAnswer] = useState<Answer<PlanShop> | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!state) return;
    let active = true;
    void post<PlanShop>('shop', { provider }).then((next) => {
      if (active) setAnswer(next);
    });
    return () => {
      active = false;
    };
  }, [provider, state, round]);
  const reload = useCallback(() => setRound((current) => current + 1), []);
  /** The open orders listed with the shop are finished or given up. */
  const forgetOrders = useCallback(
    () =>
      setAnswer((current) =>
        current?.value ? { value: { ...current.value, orders: [] } } : current,
      ),
    [],
  );
  return { shop: answer?.value, refusal: answer?.refusal, reload, forgetOrders };
}

export interface PlanChoice {
  offer: PlanOffer;
  method: PaymentMethod;
  agreements: PlanAgreement[];
}

/**
 * The order behind the code on screen. `choose` orders (the server cancels an
 * open order for something else first), `choose(null)` gives the order up, and
 * while there is one the payment is looked for. `onCredited` is told once.
 */
export function usePlanOrder(
  provider: string,
  open: PlanOrder | undefined,
  onCredited: (product: PlanProduct) => void,
) {
  const [order, setOrder] = useState<PlanOrder | undefined>(open);
  const [refusal, setRefusal] = useState<PurchaseRefusal>();
  /** The last order known, also while it is being replaced. */
  const known = useRef(open);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const latest = useRef(0);
  /** The orders already told of: a check and a cancellation can both find one paid. */
  const told = useRef(new Set<string>());
  const latestOnCredited = useRef(onCredited);
  useEffect(() => {
    latestOnCredited.current = onCredited;
  });

  const show = useCallback((next: PlanOrder) => {
    known.current = next;
    setOrder(next);
    if (next.state !== 'credited' || told.current.has(next.id)) return;
    told.current.add(next.id);
    latestOnCredited.current(next.product);
  }, []);

  /** One request after another, so that an order is known before it is replaced; only the last choice counts. */
  const choose = useCallback(
    (choice: PlanChoice | null) => {
      const request = ++latest.current;
      setOrder(undefined);
      setRefusal(undefined);
      const run = async () => {
        if (latest.current !== request) return;
        const before = known.current;
        if (!choice && before?.state !== 'pending') return;
        const answer = await post<{ order: PlanOrder }>(
          'order',
          choice
            ? {
                provider,
                product: choice.offer.product,
                offerId: choice.offer.id,
                method: choice.method,
                agreements: choice.agreements.map(({ type, version }) => ({ type, version })),
              }
            : { provider, orderId: before!.id, cancel: true },
        );
        const next = answer.value?.order;
        if (next) known.current = next;
        const paid = next?.state === 'paid' || next?.state === 'credited';
        // Paid at the last moment: that is what happened, whatever was chosen since.
        if (paid) {
          latest.current += 1;
          setRefusal(undefined);
          show(next);
        } else if (choice && latest.current === request) {
          if (next) show(next);
          else setRefusal(answer.refusal);
        }
      };
      queue.current = queue.current.then(run);
    },
    [provider, show],
  );

  const waiting = order?.state === 'pending' || order?.state === 'paid' ? order.id : undefined;
  useEffect(() => {
    if (!waiting) return;
    let active = true;
    let timer = setTimeout(check, CHECK_MS);
    async function check() {
      const answer = await post<{ order: PlanOrder }>('order', { provider, orderId: waiting });
      if (!active) return;
      if (answer.value) show(answer.value.order);
      else if (answer.refusal === 'RECONNECT') return setRefusal('RECONNECT');
      // Anything else passes: the code on screen can still be paid.
      const state = answer.value?.order.state;
      if (!state || state === 'pending' || state === 'paid') timer = setTimeout(check, CHECK_MS);
    }
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [waiting, provider, show]);

  return { order, refusal, choose };
}
