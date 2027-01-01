'use client';

/**
 * Brand context.
 *
 * Defaults to the built-in brand with chrome branding shown; a host may wrap
 * the app in `BrandProvider` to supply a custom brand or hide duplicate brand
 * chrome when an outer shell already renders it.
 */

import { createContext, useContext } from 'react';
import { DEFAULT_BRAND, type BrandConfig } from './brand-config';

interface BrandContextValue {
  brand: BrandConfig;
  /** Whether an outer shell already renders the product brand chrome. */
  hideChromeBrand: boolean;
}

const BrandContext = createContext<BrandContextValue>({
  brand: DEFAULT_BRAND,
  hideChromeBrand: false,
});

export function BrandProvider({
  brand = DEFAULT_BRAND,
  hideChromeBrand = false,
  children,
}: {
  brand?: BrandConfig;
  hideChromeBrand?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <BrandContext.Provider value={{ brand, hideChromeBrand }}>{children}</BrandContext.Provider>
  );
}

export function useBrand(): BrandConfig {
  return useContext(BrandContext).brand;
}

export function useHideChromeBrand(): boolean {
  return useContext(BrandContext).hideChromeBrand;
}
