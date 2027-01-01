import type { HostProxy } from '@/lib/host/types';

/** Answer a request, or change its cookies, before core handles it. */
export const hostProxy: HostProxy = () => undefined;
