// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClassicHomePage } from '@/app/classic-home';
import { BrandProvider } from '@/lib/brand/brand-context';
import { DEFAULT_BRAND, type BrandConfig } from '@/lib/brand/brand-config';
import { I18nProvider } from '@/lib/hooks/use-i18n';
import { ThemeProvider } from '@/lib/hooks/use-theme';
import {
  WorkbenchShellExtensionsProvider,
  type ClassicHomeExtensions,
} from '@/lib/workbench/shell-extensions';

const layout = vi.hoisted(() => ({ mobile: false }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/adaptive/adaptive-provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/adaptive/adaptive-provider')>()),
  useMobileLayout: () => layout.mobile,
}));
vi.mock('@/components/agent/agent-bar', () => ({ AgentBar: () => null }));

let root: Root | undefined;

beforeEach(() => {
  layout.mobile = false;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal('fetch', () => new Promise(() => {}));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function Host(props: {
  brand: BrandConfig;
  classicHome?: ClassicHomeExtensions;
  children?: ReactNode;
}) {
  // `children` is a required prop of the provider.
  // eslint-disable-next-line react/no-children-prop
  return createElement(BrandProvider, {
    brand: props.brand,
    children: createElement(
      WorkbenchShellExtensionsProvider,
      { value: { classicHome: props.classicHome } },
      props.children,
    ),
  });
}

async function render(classicHome?: ClassicHomeExtensions, brand = DEFAULT_BRAND) {
  const wrap = (children: ReactNode) =>
    createElement(
      ThemeProvider,
      null,
      createElement(I18nProvider, null, createElement(Host, { brand, classicHome }, children)),
    );
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root!.render(wrap(createElement(ClassicHomePage, { maxDocumentBytes: 50 * 1024 * 1024 }))),
  );
}

const slots: ClassicHomeExtensions = {
  corner: createElement('a', { id: 'corner' }),
  tools: createElement('button', { id: 'tools' }),
  badge: createElement('span', { id: 'badge' }),
  footer: 'Our school',
};

describe('the host slots of the classic home', () => {
  it('shows the built-in logo and footer without a host', async () => {
    await render();
    expect(document.querySelector('.home-brand img')?.getAttribute('src')).toBe(
      DEFAULT_BRAND.logoSrc,
    );
    expect(document.querySelector('.home-footer')?.textContent).toBe(
      'OpenMAIC Open Source Project',
    );
  });

  it('puts the content of the host in its places', async () => {
    await render(slots);
    expect(document.querySelector('#corner')).not.toBeNull();
    expect(document.querySelector('.home-top-tools #tools')).not.toBeNull();
    expect(document.querySelector('.home-brand #badge')).not.toBeNull();
    expect(document.querySelector('.home-footer')?.textContent).toBe('Our school');
  });

  it('leaves the corner to the course list on phones', async () => {
    layout.mobile = true;
    await render(slots);
    expect(document.querySelector('#corner')).toBeNull();
    expect(document.querySelector('.home-top-tools #tools')).not.toBeNull();
  });

  it('writes the name beside a brand mark without a wordmark', async () => {
    await render(undefined, {
      ...DEFAULT_BRAND,
      productName: 'Our school',
      markSrc: '/school.png',
      logoHasWordmark: false,
    });
    expect(document.querySelector('.home-brand img')?.getAttribute('src')).toBe('/school.png');
    expect(document.querySelector('.home-brand')?.textContent).toBe('Our school');
  });
});
