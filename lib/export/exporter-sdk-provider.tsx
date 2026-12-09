'use client';

import { createContext, useContext, type ReactNode } from 'react';

const ExporterSdkContext = createContext(false);

export function ExporterSdkProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  return <ExporterSdkContext.Provider value={enabled}>{children}</ExporterSdkContext.Provider>;
}

export function useExporterSdk(): boolean {
  return useContext(ExporterSdkContext);
}
