/**
 * What core puts in the `<head>` of the page: used by the Runtime, and by
 * Vite's development server (`vite.config.ts`).
 */
const DEFAULTS: readonly { readonly html: string; readonly replacedBy: RegExp }[] = [
  { html: '<title>OpenMAIC</title>', replacedBy: /<title[\s>]/i },
  {
    html: '<meta name="description" content="The open-source AI interactive classroom. Upload a PDF to instantly generate an immersive, multi-agent learning experience." />',
    replacedBy: /<meta\s[^>]*\bname=["']?description\b/i,
  },
  {
    // Keep the browser's default cutout avoidance: full-screen pages such as the
    // classroom do not yet pad their controls for edge-to-edge rendering.
    html: '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    replacedBy: /<meta\s[^>]*\bname=["']?viewport\b/i,
  },
  {
    html: '<link rel="icon" href="/favicon.ico" />',
    replacedBy: /<link\s[^>]*\brel=(?:icon\b|(["'])(?:shortcut )?icon\1)/i,
  },
  {
    html: '<link rel="apple-touch-icon" href="/apple-icon.png" />',
    replacedBy: /<link\s[^>]*\brel=["']?apple-touch-icon\b/i,
  },
];

/** The host's own HTML, and each of core's tags it does not have itself. */
export function pageHead(hostHtml = ''): string {
  return [
    ...DEFAULTS.filter(({ replacedBy }) => !replacedBy.test(hostHtml)).map(({ html }) => html),
    ...(hostHtml ? [hostHtml] : []),
  ].join('\n    ');
}
