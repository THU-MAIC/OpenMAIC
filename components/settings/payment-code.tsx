'use client';

// The code the user scans to pay. WeChat's is drawn here. Alipay draws its own
// on its payment page, which is shown in a frame; the page also opens by itself.

import { useEffect, useId, useMemo, useRef, useState } from 'react';

import { qrPngDataUrl } from '@/lib/export/qr-png';
import type { PlanOrder } from '@/lib/plan-accounts/purchase';

const ALIPAY_GATEWAY = 'https://openapi.alipay.com/gateway.do';

/** The payment page's address as the form Alipay takes in a frame; undefined for any other page. */
export function alipayForm(address: string): [string, string][] | undefined {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  return url.origin + url.pathname === ALIPAY_GATEWAY ? [...url.searchParams.entries()] : undefined;
}

function WechatCode({ value, label }: { value: string; label: string }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    let active = true;
    void qrPngDataUrl(value).then((next) => {
      if (active) setSrc(next);
    });
    return () => {
      active = false;
    };
  }, [value]);
  return src ? <img src={src} alt={label} className="size-full rounded-lg" /> : null;
}

function AlipayCode({ fields, label }: { fields: [string, string][]; label: string }) {
  const target = `alipay-${useId().replace(/\W/g, '')}`;
  const form = useRef<HTMLFormElement>(null);
  const submitted = useRef(false);
  useEffect(() => {
    if (submitted.current) return;
    submitted.current = true;
    form.current?.submit();
  }, []);
  return (
    <>
      {/* The charset goes in the address: Alipay reads a posted form by it. */}
      <form
        ref={form}
        action={`${ALIPAY_GATEWAY}?charset=utf-8`}
        acceptCharset="UTF-8"
        method="post"
        target={target}
        hidden
      >
        {fields.map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
      </form>
      {/* Alipay draws a 240px code at the frame's corner, with a margin after it. */}
      <iframe
        name={target}
        title={label}
        width={264}
        height={264}
        scrolling="no"
        className="block max-w-none shrink-0 origin-top-left scale-[calc(160/240)] border-0"
      />
    </>
  );
}

export function PaymentCode({ order, label }: { order: PlanOrder; label: string }) {
  const url = order.paymentUrl ?? '';
  const fields = useMemo(
    () => (order.method === 'alipay' ? alipayForm(url) : undefined),
    [order.method, url],
  );
  if (order.method === 'wechat') return <WechatCode value={url} label={label} />;
  return fields ? <AlipayCode key={url} fields={fields} label={label} /> : null;
}
