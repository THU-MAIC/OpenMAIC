/** How wide text is in a terminal: Chinese, Japanese, Korean and emoji take two columns. */

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The East Asian Wide and Fullwidth blocks (Unicode UAX #11). Emoji are told by their property. */
const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff01, 0xff60],
  [0xffe0, 0xffe6],
  [0x16fe0, 0x1b2ff],
  [0x1f200, 0x1f2ff],
  [0x20000, 0x3fffd],
];

/** One character as a reader sees it, such as a family emoji of seven code points. */
function graphemeColumns(grapheme: string): number {
  if (/^[\p{M}\p{Default_Ignorable_Code_Point}]/u.test(grapheme)) return 0;
  // U+FE0F asks for the emoji form of a character that is also text.
  if (/\p{Emoji_Presentation}|\ufe0f/u.test(grapheme)) return 2;
  const code = grapheme.codePointAt(0)!;
  return WIDE.some(([first, last]) => code >= first && code <= last) ? 2 : 1;
}

export function columns(text: string): number {
  let width = 0;
  for (const { segment } of graphemes.segment(text)) width += graphemeColumns(segment);
  return width;
}

/** `text`, cut between characters to at most `max` columns. */
export function fitted(text: string, max: number): string {
  if (columns(text) <= max) return text;
  let kept = '';
  let width = 3;
  for (const { segment } of graphemes.segment(text)) {
    width += graphemeColumns(segment);
    if (width > max) break;
    kept += segment;
  }
  return `${kept}...`;
}

/** Rows as lines with aligned columns. The columns in `right` hold numbers. */
export function table(rows: readonly (readonly string[])[], right: readonly number[] = []): string {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => columns(row[column]!))),
  );
  return rows
    .map((row) =>
      row
        .map((cell, column) => {
          const padding = ' '.repeat(widths[column]! - columns(cell));
          return right.includes(column) ? padding + cell : cell + padding;
        })
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}
