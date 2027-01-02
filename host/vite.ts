import type { ExtendViteConfig } from '../lib/host/vite-types';

/**
 * Change the configuration of the web app's build and development server, such as
 * `experimental.renderBuiltUrl` to load its files from a CDN.
 */
export const extendViteConfig: ExtendViteConfig = (config) => config;
