import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { groupOf } from '@/components/settings/capability-groups';
import { ProviderForm } from '@/components/settings/provider-form';
import type { ModelSettingsView } from '@/lib/model-settings/client';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en-US' }),
}));
it('shows the shared-key hint beside editable provider credentials', () => {
  const group = groupOf('web');
  const html = renderToStaticMarkup(
    createElement(ProviderForm, {
      view: {
        allowUserKeys: true,
        slots: [],
        providers: [],
        presets: [
          {
            id: 'kimi',
            name: 'Kimi',
            kind: 'single',
            capabilities: { webFetch: { models: [] } },
            requiresBaseUrl: false,
            customEndpoint: false,
            recommended: {},
          },
        ],
        webFetchProviders: [
          {
            id: 'kimi',
            name: 'Kimi',
            requiresApiKey: true,
            credentialPresets: ['kimi', 'kimi-coding-plan'],
          },
        ],
        revision: null,
      } as ModelSettingsView,
      apply: vi.fn(),
      group,
      part: group.parts[1],
      entryId: 'kimi',
      onBack: vi.fn(),
      onMain: vi.fn(),
    }),
  );
  expect(html).toContain('settings.webFetchSharedKeyHint');
  expect(html).toContain('webFetch-api-key-kimi');
});
