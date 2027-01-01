import {
  FONT_ALIASES,
  FONT_FAMILIES,
  LEGACY_FONT_ALIASES,
  fontUrl,
} from '../../packages/@openmaic/renderer/fonts.config.mjs';

/**
 * The files behind the Chinese font names a slide can use, as the stylesheets
 * of the renderer declare them. A video's package carries the files of the
 * fonts its slides name.
 */
export const SLIDE_FONT_FILES: Readonly<Record<string, string>> = Object.fromEntries([
  ...FONT_FAMILIES.map((family) => [family, fontUrl(family)]),
  ...Object.entries(LEGACY_FONT_ALIASES).map(([legacy, family]) => [legacy, fontUrl(family)]),
  ...Object.entries(FONT_ALIASES).map(([alias, family]) => [alias, fontUrl(family)]),
]);

/** The font files `slides` name anywhere: in rich text, a theme or a table cell. */
export function slideFontFiles(slides: unknown[]): string[] {
  const text = JSON.stringify(slides).toLowerCase();
  return [
    ...new Set(
      Object.entries(SLIDE_FONT_FILES)
        .filter(([family]) => text.includes(family.toLowerCase()))
        .map(([, url]) => url),
    ),
  ];
}
