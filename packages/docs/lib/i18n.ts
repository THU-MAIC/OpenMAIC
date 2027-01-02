import { defineI18n } from 'fumadocs-core/i18n';
import { defaultTranslations, uiTranslations } from 'fumadocs-ui/i18n';
import { DEFAULT_LANGUAGE, LANGUAGES, LOCALE_LABELS, RTL_LOCALES } from './locales.mjs';

export const i18n = defineI18n({
  defaultLanguage: DEFAULT_LANGUAGE,
  languages: LANGUAGES,
  // Default locale (en) has NO path prefix: /docs/getting-started.
  // Other locales are prefixed: /docs/zh-cn/getting-started.
  hideLocale: 'default-locale',
});

export const rtlLocales = new Set(RTL_LOCALES);
export const localeLabels = LOCALE_LABELS;

// Italian labels for the built-in Fumadocs UI (not only the page contents).
const italianUI = {
  displayName: LOCALE_LABELS.it,
  search: 'Cerca',
  searchNoResult: 'Nessun risultato trovato',
  toc: 'In questa pagina',
  tocNoHeadings: 'Nessun titolo',
  lastUpdate: 'Ultimo aggiornamento',
  chooseLanguage: 'Scegli una lingua',
  nextPage: 'Pagina successiva',
  previousPage: 'Pagina precedente',
  chooseTheme: 'Tema',
  editOnGithub: 'Modifica su GitHub',
  themeLight: 'Chiaro',
  themeDark: 'Scuro',
  themeSystem: 'Sistema',
  codeBlockCopy: 'Copia testo',
  codeBlockCopied: 'Testo copiato',
  accordionCopyAnchor: 'Copia collegamento',
  headingCopyAnchor: 'Copia collegamento a questa sezione',
  pageActionsCopyMarkdown: 'Copia Markdown',
  pageActionsOpen: 'Apri',
  pageActionsOpenGitHub: 'Apri su GitHub',
  pageActionsViewMarkdown: 'Visualizza come Markdown',
  pageActionsOpenScira: 'Apri in Scira AI',
  pageActionsOpenChatGPT: 'Apri in ChatGPT',
  pageActionsOpenClaude: 'Apri in Claude',
  pageActionsOpenCursor: 'Apri in Cursor',
  pageActionsOpenInLLMPrompt: 'Leggi {url}, vorrei fare delle domande al riguardo.',
  bannerClose: 'Chiudi banner',
  searchOpen: 'Apri ricerca',
  searchClose: 'Chiudi ricerca',
  menuToggle: 'Mostra o nascondi il menu',
  themeToggle: 'Cambia tema',
  sidebarOpen: 'Apri barra laterale',
  sidebarCollapse: 'Comprimi barra laterale',
  tocInline: 'Indice',
  typeTableProp: 'Proprietà',
  typeTableType: 'Tipo',
  typeTableDefault: 'Valore predefinito',
  typeTableParameters: 'Parametri',
  typeTableReturns: 'Valore restituito',
  notFoundTitle: 'Pagina non trovata',
  notFoundDescription: 'La pagina che stai cercando potrebbe essere stata rimossa, rinominata o essere temporaneamente non disponibile.',
  notFoundLink: 'Torna alla pagina iniziale',
} satisfies typeof defaultTranslations;

// Translations API with the built-in fumadocs-ui namespace. `displayName` drives
// the labels in the language switcher; build it from the single locale source.
export const translations = i18n
  .translations()
  .extend(uiTranslations())
  .add(
    'ui',
    {
      ...Object.fromEntries(
        LANGUAGES.map((lang) => [lang, { displayName: LOCALE_LABELS[lang] }]),
      ),
      it: italianUI,
    },
  );
