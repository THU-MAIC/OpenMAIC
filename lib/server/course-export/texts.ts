/** The words of the app in a file made on the server, in the language of who asks for it. */
import { createInstance } from 'i18next';

import { loadLocaleResource } from '@/lib/i18n/load-resource';
import { matchLocale } from '@/lib/i18n/resolve-locale';
import { defaultLocale, type Locale } from '@/lib/i18n/types';

export type Translate = (key: string, values?: Record<string, unknown>) => string;

export interface ExportTexts {
  locale: Locale;
  t: Translate;
}

async function load(locale: Locale): Promise<ExportTexts> {
  const instance = createInstance();
  await instance.init({
    lng: locale,
    fallbackLng: defaultLocale,
    interpolation: { escapeValue: false },
    resources: Object.fromEntries(
      await Promise.all(
        [...new Set([locale, defaultLocale])].map(async (code) => [
          code,
          { translation: await loadLocaleResource(code) },
        ]),
      ),
    ),
  });
  return { locale, t: (key, values) => instance.t(key, values ?? {}) };
}

const loaded = new Map<Locale, Promise<ExportTexts>>();

export function exportTexts(language: string | undefined): Promise<ExportTexts> {
  const locale = matchLocale(language) ?? 'en-US';
  let texts = loaded.get(locale);
  if (!texts) {
    texts = load(locale);
    loaded.set(locale, texts);
  }
  return texts;
}
