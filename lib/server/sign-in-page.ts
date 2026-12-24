/**
 * The page a browser shows when an account provider sends it back to this
 * server after a sign-in. It takes the code and state out of the address bar
 * and the history, and sends no referrer.
 */
import { randomBytes } from 'node:crypto';

import { LOCALE_COOKIE, resolveRequestLocale } from '@/lib/i18n/resolve-locale';
import type { Locale } from '@/lib/i18n/types';

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );

export function requestLocale(request: {
  headers: Headers;
  cookies: { get(name: string): { value: string } | undefined };
}): Locale {
  return resolveRequestLocale({
    cookie: request.cookies.get(LOCALE_COOKIE)?.value,
    acceptLanguage: request.headers.get('accept-language'),
  });
}

export interface SignInPage {
  locale: Locale;
  ok: boolean;
  title: string;
  message: string;
  /** A way back to the page the sign-in started from. */
  link?: { origin: string; label: string };
  /** Close the tab after a moment. */
  close?: boolean;
}

export function signInPage({ locale, ok, title, message, link, close }: SignInPage): Response {
  const nonce = randomBytes(16).toString('base64');
  const back = link
    ? `<p><a href="${escapeHtml(link.origin)}/">${escapeHtml(link.label)}</a></p>`
    : '';
  const html = `<!doctype html>
<html lang="${locale}" dir="${locale === 'ar-SA' ? 'rtl' : 'ltr'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · OpenMAIC</title>
<style nonce="${nonce}">
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;color:#1f2328;background:#f6f7f9}
main{max-width:28rem;padding:2rem;margin:1rem;background:#fff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:.5rem 0}a{color:#0969da}
@media (prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}main{background:#161b22}a{color:#4493f8}}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
${back}
</main>
<script nonce="${nonce}">history.replaceState(null, '', location.pathname);${close ? 'setTimeout(function(){window.close()},1500);' : ''}</script>
</body>
</html>`;
  return new Response(html, {
    status: ok ? 200 : 400,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
  });
}
