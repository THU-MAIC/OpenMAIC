'use client';

// Buying from a connected plan's account: a subscription in place of the
// credits when it has none, and extra credits below them. What is on sale, the
// prices and the agreements are the provider's. Accepting the agreements
// orders and shows a code to scan; nothing is charged from here.

import { Fragment, useState, type ReactNode } from 'react';
import { Check, ExternalLink, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { identifyRequestDevice } from '@/lib/adaptive/request-device';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { PaymentMethod, PlanOffer, PlanProduct, PlanShop } from '@/lib/plan-accounts/purchase';
import { usePlanOrder, usePlanShop } from '@/lib/plan-accounts/purchase-client';
import { cn } from '@/lib/utils';

import { PaymentCode } from './payment-code';
import { PlanQuotaCard, type QuotaEntry } from './plan-quota';

const PP = 'settings.planPurchase';

/** A phone cannot scan its own screen, and there is no other way to pay yet. */
const onPhone = () => identifyRequestDevice(navigator.userAgent).deviceType === 'mobile';

function PurchaseCard({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose?: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section className="space-y-3 rounded-xl border bg-background p-4">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <h5 className="text-[13px] font-semibold">{title}</h5>
        {onClose && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 text-xs text-muted-foreground"
            onClick={onClose}
          >
            {t('common.cancel')}
          </Button>
        )}
      </div>
      {children}
    </section>
  );
}

function PlanCheckout({
  title,
  name,
  provider,
  product,
  shop,
  accountUrl,
  reconnect,
  onReload,
  onCredited,
  onClose,
}: {
  title: string;
  name: string;
  provider: string;
  product: PlanProduct;
  shop: PlanShop;
  accountUrl?: string;
  reconnect: ReactNode;
  onReload: () => void;
  onCredited: (product: PlanProduct) => void;
  onClose?: () => void;
}) {
  const { t, locale } = useI18n();
  const offers = shop.offers.filter((offer) => offer.product === product);
  // An order left open earlier: its agreements were accepted, its code can still be paid.
  const [open] = useState(() =>
    shop.orders.find(
      (order) => order.product === product && offers.some((offer) => offer.id === order.offerId),
    ),
  );
  const [offerId, setOfferId] = useState(open?.offerId);
  const [method, setMethod] = useState(open?.method);
  const [agreed, setAgreed] = useState(!!open);
  const { order, refusal, choose } = usePlanOrder(provider, open, onCredited);

  const offer = offers.find((entry) => entry.id === offerId) ?? offers[0];
  const via = shop.methods.find((entry) => entry === method) ?? shop.methods[0];
  const settled = order?.state === 'paid' || order?.state === 'credited';

  const pick = (next: { offer?: PlanOffer; method?: PaymentMethod; agreed?: boolean }) => {
    const choice = { offer, method: via, agreed, ...next };
    setOfferId(choice.offer.id);
    setMethod(choice.method);
    setAgreed(choice.agreed);
    if (choice.agreed) choose({ ...choice, agreements: shop.agreements });
    else if (agreed) choose(null);
  };

  const money = (fen: number) =>
    new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'CNY',
      minimumFractionDigits: fen % 100 ? 2 : 0,
    }).format(fen / 100);

  if (refusal === 'RECONNECT') {
    return (
      <PurchaseCard title={title} onClose={onClose}>
        {reconnect}
      </PurchaseCard>
    );
  }

  const label = t(via === 'alipay' ? `${PP}.scanAlipay` : `${PP}.scanWechat`);
  const again = (text: string, action: string, run: () => void) => (
    <>
      <p>{text}</p>
      <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={run}>
        {action}
      </Button>
    </>
  );
  const startOver = () => {
    choose(null);
    setAgreed(false);
    onReload();
  };
  const code = settled ? (
    <>
      {order.state === 'paid' ? (
        <Loader2 className="size-5 animate-spin" aria-hidden="true" />
      ) : (
        <Check className="size-5 text-green-600" aria-hidden="true" />
      )}
      <p>{t(order.state === 'paid' ? `${PP}.confirming` : `${PP}.paid`)}</p>
    </>
  ) : !agreed ? (
    <p>{t(`${PP}.agreeFirst`)}</p>
  ) : refusal === 'PHONE_REQUIRED' ? (
    <>
      <p>{t(`${PP}.phoneRequired`, { name })}</p>
      {accountUrl && (
        <a
          href={accountUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2"
        >
          {t(`${PP}.openAccount`, { name })}
          <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 text-xs"
        onClick={() => pick({})}
      >
        {t('common.retry')}
      </Button>
    </>
  ) : refusal === 'AGREEMENTS_CHANGED' ? (
    again(t(`${PP}.agreementsChanged`), t(`${PP}.reload`), startOver)
  ) : refusal === 'NOT_ON_SALE' ? (
    again(t(`${PP}.notOnSale`), t(`${PP}.reload`), startOver)
  ) : refusal ? (
    again(t(`${PP}.unavailable`), t('common.retry'), () => pick({}))
  ) : order?.state === 'closed' ? (
    again(t(`${PP}.expired`), t(`${PP}.refreshCode`), () => pick({}))
  ) : order ? undefined : (
    <Loader2 className="size-5 animate-spin" aria-label={t('common.loading')} />
  );

  return (
    <PurchaseCard
      title={title}
      onClose={
        onClose &&
        (() => {
          choose(null);
          onClose();
        })
      }
    >
      <div className="grid gap-4 @md:grid-cols-[minmax(0,1fr)_10rem]">
        <div className="space-y-3">
          <div className="space-y-2" role="radiogroup" aria-label={title}>
            {offers.map((entry) => {
              const yearly = entry.id === 'year';
              const checked = entry.id === offer.id;
              return (
                <label
                  key={entry.id}
                  className={cn(
                    'flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-3 transition-colors has-focus-visible:ring-2 has-focus-visible:ring-ring',
                    checked ? 'border-primary bg-primary/5' : 'hover:bg-muted/40',
                    settled && 'pointer-events-none opacity-60',
                  )}
                >
                  <input
                    type="radio"
                    className="peer sr-only"
                    name={`${provider}-${product}`}
                    checked={checked}
                    disabled={settled}
                    onChange={() => pick({ offer: entry })}
                  />
                  <span
                    className={cn(
                      'flex size-4 shrink-0 items-center justify-center rounded-full border',
                      checked && 'border-primary',
                    )}
                    aria-hidden="true"
                  >
                    {checked && <span className="size-2 rounded-full bg-primary" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium">
                      {product === 'credits'
                        ? t(`${PP}.credits`, { credits: entry.credits })
                        : t(yearly ? `${PP}.yearly` : `${PP}.monthly`)}
                    </span>
                    {product === 'subscription' && (
                      <span className="block text-xs leading-5 text-muted-foreground">
                        {t(`${PP}.weekly`, { credits: entry.credits })}
                        {entry.laterPrice &&
                          ` · ${t(`${PP}.laterPrice`, { price: money(entry.laterPrice) })}`}
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="text-base font-semibold tabular-nums">
                      {money(entry.price)}
                    </span>
                    {product === 'subscription' && (
                      <span className="ml-1 text-xs text-muted-foreground">
                        {t(
                          entry.laterPrice
                            ? `${PP}.firstMonth`
                            : yearly
                              ? `${PP}.perYear`
                              : `${PP}.perMonth`,
                        )}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
          <label className="flex cursor-pointer items-start gap-2 text-xs leading-5 text-muted-foreground">
            <Checkbox
              className="mt-0.5"
              checked={agreed}
              disabled={settled}
              onCheckedChange={(checked) => pick({ agreed: checked === true })}
            />
            <span>
              {t(`${PP}.agree`)}{' '}
              {shop.agreements.map((agreement, index) => (
                <Fragment key={agreement.type}>
                  {index > 0 && ' '}
                  <a
                    href={agreement.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-foreground underline underline-offset-2"
                  >
                    {t(`${PP}.agreementTitle`, { title: agreement.title })}
                  </a>
                </Fragment>
              ))}
            </span>
          </label>
        </div>

        <div className="mx-auto w-40 space-y-2">
          <div
            className="flex gap-0.5 rounded-lg bg-muted/60 p-0.5"
            role="group"
            aria-label={t(`${PP}.method`)}
          >
            {shop.methods.map((entry) => (
              <button
                key={entry}
                type="button"
                aria-pressed={entry === via}
                disabled={settled}
                onClick={() => entry !== via && pick({ method: entry })}
                className={cn(
                  'flex-1 rounded-md px-2 py-1 text-xs font-medium outline-none transition-all focus-visible:ring-2 focus-visible:ring-ring',
                  entry === via
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground/80',
                )}
              >
                {t(`${PP}.${entry}`)}
              </button>
            ))}
          </div>
          <div
            className={cn(
              'flex size-40 flex-col items-center justify-center gap-2 overflow-hidden rounded-lg text-center text-xs leading-5 text-muted-foreground',
              code ? 'bg-muted/60 p-3' : 'items-start justify-start bg-white',
            )}
            role="status"
          >
            {code ?? <PaymentCode order={order!} label={label} />}
          </div>
          <p className="text-center text-xs text-muted-foreground">
            {code ? t(`${PP}.due`) : label}{' '}
            <span className="text-sm font-semibold tabular-nums text-foreground">
              {money(order?.amount ?? offer.price)}
            </span>
          </p>
          {!code && order?.method === 'alipay' && (
            <a
              href={order.paymentUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-center gap-1 text-xs font-medium hover:underline"
            >
              {t(`${PP}.openAlipay`)}
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          )}
        </div>
      </div>
    </PurchaseCard>
  );
}

/** The credits of a plan connected by signing in, and what its account can buy. */
export function AccountPlanQuota({
  provider,
  name,
  entry,
  onRefresh,
  accountUrl,
  reconnect,
}: {
  provider: string;
  name: string;
  entry: QuotaEntry | undefined;
  onRefresh: () => void;
  accountUrl?: string;
  /** What to show when the account has to be signed in to again before it can buy. */
  reconnect: ReactNode;
}) {
  const { t } = useI18n();
  const status = entry?.quota?.status;
  const product: PlanProduct | undefined =
    status === 'no-subscription' ? 'subscription' : status === 'credits' ? 'credits' : undefined;
  const { shop, refusal, reload, forgetOrders } = usePlanShop(provider, product);
  const [buying, setBuying] = useState<boolean>();

  const sells =
    refusal === 'RECONNECT' ||
    (!!shop?.methods.length &&
      !!shop.agreements.length &&
      shop.offers.some((offer) => offer.product === product));
  const openOrder = !!shop?.orders.some((order) => order.product === product);
  const shown = sells && (product === 'subscription' || (buying ?? openOrder));
  const title = t(product === 'credits' ? `${PP}.creditsTitle` : `${PP}.title`, { name });
  const close = product === 'credits' ? () => setBuying(false) : undefined;

  return (
    <>
      {product === 'subscription' && (shown || (!shop && !refusal)) ? (
        !shown && (
          <div className="h-40 animate-pulse rounded-xl bg-muted/60 motion-reduce:animate-none" />
        )
      ) : (
        <PlanQuotaCard
          name={name}
          entry={entry}
          onRefresh={onRefresh}
          accountUrl={accountUrl}
          onBuyExtra={sells && !shown ? () => setBuying(true) : undefined}
        />
      )}
      {shown &&
        product &&
        (onPhone() ? (
          <PurchaseCard title={title} onClose={close}>
            <p className="text-sm">{t(`${PP}.useComputer`)}</p>
          </PurchaseCard>
        ) : shop ? (
          <PlanCheckout
            key={product}
            title={title}
            name={name}
            provider={provider}
            product={product}
            shop={shop}
            accountUrl={accountUrl}
            reconnect={reconnect}
            onReload={reload}
            onCredited={(bought) => {
              toast.success(t(bought === 'credits' ? `${PP}.creditsDone` : `${PP}.done`));
              forgetOrders();
              setBuying(false);
              onRefresh();
            }}
            onClose={
              close &&
              (() => {
                forgetOrders();
                close();
              })
            }
          />
        ) : (
          <PurchaseCard title={title} onClose={close}>
            {reconnect}
          </PurchaseCard>
        ))}
    </>
  );
}
