import type { SafeXmlNode } from '../parser/XmlParser';

// ---------------------------------------------------------------------------
// Wingdings / Symbol Font → Unicode Mapping
// ---------------------------------------------------------------------------

const SYMBOL_FONTS = new Set(['wingdings', 'wingdings 2', 'wingdings 3', 'symbol', 'webdings']);

export function isSymbolFont(fontName: string | undefined): boolean {
  return !!fontName && SYMBOL_FONTS.has(fontName.toLowerCase());
}

const WINGDINGS: Record<number, string> = {
  0x66: '●',
  0x67: '●',
  0x6c: '●',
  0x6d: '○',
  0x6e: '■',
  0x6f: '□',
  0x71: '✕',
  0x72: '✓',
  0x73: '☐',
  0x74: '⬥',
  0x75: '◆',
  0x76: '❖',
  0x77: '⬜',
  0x9c: '●',
  0x9d: '○',
  0x9e: '■',
  0x9f: '□',
  0xa1: '✡',
  0xa7: '✺',
  0xab: '⇨',
  0xfc: '✓',
  0xa8: '✶',
  0xaa: '⇦',
  0xac: '⇧',
  0xad: '⇩',
  // Arrows
  0xe0: '→',
  0xe1: '←',
  0xe2: '↑',
  0xe3: '↓',
  0xe4: '↔',
  0xe5: '↕',
  0xe6: '⇒',
  0xe7: '⇐',
  0xe8: '⇑',
  0xe9: '⇓',
  0xea: '⇔',
  0xeb: '⇕',
  0xef: '➔',
  // Miscellaneous
  0xd5: '✉',
  0xd6: '☛',
  0xd7: '☞',
  0xd8: '➢',
  0xfb: '⚫',
};

const WINGDINGS2: Record<number, string> = {
  0x9e: '◉',
  0x9f: '⊙',
  0x62: '①',
  0x63: '②',
  0x64: '③',
  0x65: '④',
  0x66: '⑤',
  0x67: '⑥',
  0x68: '⑦',
  0x69: '⑧',
  0x6a: '⑨',
  0x6b: '⑩',
  0x98: '⬥',
  0x99: '◇',
  0xa3: '✦',
  0xf0: '●',
  0xf1: '○',
  0xf2: '◉',
  0xf3: '◎',
};

const WINGDINGS3: Record<number, string> = {
  0x7d: '▶',
  0x7e: '◀',
  0x7b: '◥', // Upper-right right-angle triangle, also used by U+F07B.
  0x7c: '▼',
  0x75: '►',
  0x76: '◄',
  0x77: '▸',
  0x78: '◂',
};

const SYMBOL: Record<number, string> = {
  0xb7: '•',
  0xd8: '≠',
  0xb3: '≥',
  0xa3: '≤',
  0xae: '®',
  0xa9: '©',
  0xc6: '…',
};

export function symbolFontCharToUnicode(char: string, fontName: string): string {
  if (!char || char.length === 0) return char;
  const font = fontName.toLowerCase();
  let code = char.codePointAt(0) ?? 0;
  if (code >= 0xf000 && code <= 0xf0ff) code -= 0xf000;

  let table: Record<number, string> | undefined;
  if (font === 'wingdings') table = WINGDINGS;
  else if (font === 'wingdings 2') table = WINGDINGS2;
  else if (font === 'wingdings 3') table = WINGDINGS3;
  else if (font === 'symbol') table = SYMBOL;

  if (table && table[code]) return table[code];
  return '•';
}

/** a:sym selects the font for symbol-private-use characters, not the whole run.
 * Office can leave it attached to ordinary dates/punctuation after a font edit.
 */
export function mapRunSymbols(text: string, properties: SafeXmlNode | undefined): string {
  const font = properties?.child('sym').attr('typeface');
  if (!isSymbolFont(font)) return text;
  const legacySymbolRun = isSymbolFont(properties?.child('latin').attr('typeface'));
  return Array.from(text)
    .map((char) => {
      const code = char.codePointAt(0)!;
      return (code >= 0xf000 && code <= 0xf0ff) || (legacySymbolRun && code <= 0xff)
        ? symbolFontCharToUnicode(char, font!)
        : char;
    })
    .join('');
}
