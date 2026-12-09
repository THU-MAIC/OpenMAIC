import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import resourcesToBackend from 'i18next-resources-to-backend';
import { supportedLocales } from './locales';
import { defaultLocale } from './types';
import { loadLocaleResource } from './load-resource';

i18n
  .use(initReactI18next)
  .use(resourcesToBackend(loadLocaleResource))
  .init({
    lng: defaultLocale,
    // A Hong Kong learner reads Traditional Chinese; the default locale is the
    // last resort for keys a locale has not translated yet.
    fallbackLng: {
      'zh-HK': ['zh-TW', defaultLocale],
      default: [defaultLocale],
    },
    supportedLngs: supportedLocales.map((l) => l.code),
    interpolation: {
      escapeValue: false,
    },
  });

export default i18n;
