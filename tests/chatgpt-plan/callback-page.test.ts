import enUS from '@/lib/i18n/locales/en-US.json';
import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';
import { callbackPage } from '@/lib/server/chatgpt-plan/route';

vi.mock('server-only', () => ({}));

describe('loopback callback page', () => {
  it('prefers the original sign-in language across hosts, then the callback cookie, then the browser', async () => {
    const request = new NextRequest('http://127.0.0.1/auth/callback', {
      headers: { cookie: 'locale=de-DE', 'accept-language': 'en-US' },
    });
    const carried = await callbackPage(request, { outcome: 'connected', locale: 'ja-JP' });
    expect(await carried.text()).toContain('lang="ja-JP"');
    const local = await callbackPage(request, {});
    expect(await local.text()).toContain('lang="de-DE"');
  });
  it('reports a Runtime outage without blaming the provider', async () => {
    const request = new NextRequest('http://127.0.0.1/auth/callback', {
      headers: { 'accept-language': 'en-US' },
    });
    const response = await callbackPage(request, { code: 'RUNTIME_UNAVAILABLE' });
    expect(await response.text()).toContain(enUS.errors.RUNTIME_UNAVAILABLE);
  });
  it('explains a sign-in that did not grant plan usage instead of announcing a connection', async () => {
    const request = new NextRequest('http://127.0.0.1/auth/callback', {
      headers: { 'accept-language': 'en-US' },
    });
    const response = await callbackPage(request, { outcome: 'sharing-disabled' });
    const html = await response.text();
    expect(html).toContain('Plan usage wasn&#39;t allowed');
    expect(html).not.toContain('ChatGPT is connected');
    expect(html).not.toContain('window.close()');
  });
  it('shows how to switch accounts when the signed-in account differs from the saved registration', async () => {
    const request = new NextRequest('http://127.0.0.1/auth/callback');
    const response = await callbackPage(request, {
      outcome: 'account-mismatch',
      locale: 'zh-CN',
    });
    expect(await response.text()).toContain('使用其他账号');
  });
  it('uses the preferred supported language and keeps callback parameters out of the response', async () => {
    const request = new NextRequest(
      'http://localhost/auth/callback?code=private-code&state=private-state',
      {
        headers: { 'accept-language': 'zh-TW, en;q=0.5' },
      },
    );
    const response = await callbackPage(request, { outcome: 'expired' });
    const html = await response.text();
    expect(html).toContain('lang="zh-TW"');
    expect(html).toContain('未能完成 ChatGPT 登入');
    expect(html).not.toMatch(/private-code|private-state/);
    expect(html).toContain('history.replaceState');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
  });
});
