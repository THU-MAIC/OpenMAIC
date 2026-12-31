/**
 * Brand configuration.
 *
 * OpenMAIC ships with its own default brand; a host may supply another through
 * `BrandProvider` so surfaces that read the brand (home hero, workspace rail,
 * page rail) keep one source of truth.
 */

export interface BrandConfig {
  /** Full product name (page titles, logo alt text). */
  productName: string;
  /** Short name for space-constrained spots. */
  shortName: string;
  /** Horizontal logo asset under `public/`. */
  logoSrc: string;
  /** Whether `logoSrc` already carries the product wordmark. */
  logoHasWordmark: boolean;
  /** Square brand mark under `public/` (favicon, workspace header). */
  markSrc: string;
  /** Browser theme color (`<meta name="theme-color">` / PWA). */
  themeColor: string;
}

/** The default brand: OpenMAIC itself. */
export const DEFAULT_BRAND: BrandConfig = {
  productName: 'OpenMAIC',
  shortName: 'OpenMAIC',
  logoSrc: '/logo-horizontal.png',
  logoHasWordmark: true,
  markSrc: '/openmaic-mark.png',
  themeColor: '#722ed1',
};
