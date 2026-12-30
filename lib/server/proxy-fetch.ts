import { ProxyAgent, fetch as undiciFetch, type RequestInit as UndiciInit } from 'undici';
import { createLogger } from '@/lib/logger';
import { serviceFetch } from './service-calls/fetch';

export interface ProxyFetchOptions {
  proxy?: string;
  timeouts?: { connectTimeout: number; headersTimeout: number; bodyTimeout: number };
}

const log = createLogger('ProxyFetch');
const agents = new Map<string, ProxyAgent>();
const PROXY_AGENT_CACHE_LIMIT = 8;

export function shouldBypassProxy(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    host === '::1' ||
    /^127(\.\d{1,3}){3}$/.test(host)
  )
    return true;
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const list = process.env.no_proxy || process.env.NO_PROXY || '';
  return list.split(',').some((value) => {
    const entry = value.trim().toLowerCase();
    if (entry === '*') return true;
    const [name, requiredPort] =
      entry.indexOf(':') === entry.lastIndexOf(':') ? entry.split(':') : [entry];
    if (requiredPort && requiredPort !== port) return false;
    const suffix = name.replace(/^\./, '');
    return Boolean(suffix) && (host === suffix || host.endsWith('.' + suffix));
  });
}

function agentFor(uri: string, timeouts: ProxyFetchOptions['timeouts']) {
  const key = JSON.stringify([
    uri,
    timeouts ? [timeouts.connectTimeout, timeouts.headersTimeout, timeouts.bodyTimeout] : null,
  ]);
  let agent = agents.get(key);
  if (agent) agents.delete(key);
  else {
    agent = new ProxyAgent(
      timeouts
        ? {
            uri,
            requestTls: { timeout: timeouts.connectTimeout },
            proxyTls: { timeout: timeouts.connectTimeout },
            headersTimeout: timeouts.headersTimeout,
            bodyTimeout: timeouts.bodyTimeout,
          }
        : { uri },
    );
  }
  agents.set(key, agent);
  if (agents.size > PROXY_AGENT_CACHE_LIMIT) {
    const [oldKey, oldAgent] = agents.entries().next().value!;
    agents.delete(oldKey);
    void oldAgent.close().catch(() => log.warn('Could not close evicted proxy agent'));
  }
  return agent;
}

export function proxyFetch(
  input: string | URL,
  init?: RequestInit,
  options?: ProxyFetchOptions,
): Promise<Response> {
  return serviceFetch(input, init, (url, sentInit) => {
    const env = process.env;
    const proxy =
      options?.proxy ?? (env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY);
    if (!proxy) return fetch(url, sentInit);
    if (!options?.proxy) {
      const target = URL.parse(url);
      if (target && shouldBypassProxy(target)) return fetch(url, sentInit);
    }
    return undiciFetch(url, {
      ...sentInit,
      dispatcher: agentFor(proxy, options?.timeouts),
    } as UndiciInit) as unknown as Promise<Response>;
  });
}
