import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import './globals.css';
import '@openmaic/renderer/fonts.css';
import 'animate.css';
import 'katex/dist/katex.min.css';
// The stylesheets of @fontsource declare one face per subset, with its
// `unicode-range`: a single file would leave Cyrillic and Vietnamese text to an
// arbitrary font of the system.
import '@fontsource-variable/inter';
import '@fontsource-variable/geist-mono';
// Every font the slide font picker offers, by the names it writes (see configs/font.ts),
// on every page: a slide renders its picked font outside the editor too.
import './slide-fonts';

import { readBootstrap } from '@/lib/bootstrap/read';
import { loadLocaleResource } from '@/lib/i18n/load-resource';

import { App } from './app';

async function start() {
  const bootstrap = await readBootstrap();
  // Before the first render, so that no page is ever shown untranslated.
  const resources = await loadLocaleResource(bootstrap.locale);
  document.documentElement.lang = bootstrap.locale;
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App bootstrap={bootstrap} resources={resources} />
    </StrictMode>,
  );
}

void start();
