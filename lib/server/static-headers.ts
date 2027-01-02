/**
 * How the files of `public/` are cached and shared, wherever they are served:
 * by the Runtime, and by Vite's development server (`launcher/development.ts`).
 */
const RULES: readonly {
  readonly prefix: string;
  readonly headers: Readonly<Record<string, string>>;
}[] = [
  {
    // Pinned libraries, which a sandboxed frame loads from an origin of its own.
    prefix: '/vendor/interactive/',
    headers: {
      'access-control-allow-origin': '*',
      'cache-control': 'public, max-age=31536000, immutable',
    },
  },
  {
    // The papercraft player is our own file and is edited in place, unlike the
    // pinned libraries next to it. The later rule wins.
    prefix: '/vendor/interactive/popbook@1.0.0/',
    headers: { 'cache-control': 'no-cache' },
  },
  {
    // Provider logos are drawn wherever services are listed, and each tab switch
    // mounts a fresh set of them: revalidated first, every one would stay blank
    // until the server answers. They are not named by their content, so a day.
    prefix: '/logos/',
    headers: { 'cache-control': 'public, max-age=86400, stale-while-revalidate=604800' },
  },
];

export function staticFileHeaders(pathname: string): Record<string, string> {
  const matching = RULES.filter(({ prefix }) => pathname.startsWith(prefix));
  return Object.assign({}, ...matching.map(({ headers }) => headers));
}
