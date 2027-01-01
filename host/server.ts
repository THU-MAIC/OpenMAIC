import type { HostServer, RegisterHost } from '@/lib/host/types';

/** Register auth methods and hooks here. Runs once at the start of the Runtime. */
export const registerHost: RegisterHost = () => {};

/**
 * Values of your own for `useBootstrap()`, over core's. They are part of the page
 * and of `GET /api/bootstrap`, which need no access code: put nothing private here.
 */
export const renderBootstrap: HostServer['renderBootstrap'] = undefined;

/**
 * HTML for the page's `<head>`. A title, description, viewport or icon in it takes
 * the place of core's. It is put in as it is: escape what comes from a request.
 */
export const renderHtmlHead: HostServer['renderHtmlHead'] = undefined;
