import { createContext, useContext, type ReactNode } from 'react';

import type { Bootstrap } from './types';

const BootstrapContext = createContext<Bootstrap | undefined>(undefined);

export function BootstrapProvider({
  value,
  children,
}: {
  readonly value: Bootstrap;
  readonly children?: ReactNode;
}) {
  return <BootstrapContext.Provider value={value}>{children}</BootstrapContext.Provider>;
}

/** What the page was started with. It does not change until the page is loaded again. */
export function useBootstrap(): Bootstrap {
  const bootstrap = useContext(BootstrapContext);
  if (!bootstrap) throw new Error('useBootstrap must be used within BootstrapProvider');
  return bootstrap;
}
