import type { UserConfig } from 'vite';

/** `host/vite.ts`: core's Vite configuration in, the one to use out. */
export type ExtendViteConfig = (config: UserConfig) => UserConfig;
