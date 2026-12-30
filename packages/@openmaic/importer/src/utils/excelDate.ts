import type { SafeXmlNode } from '../parser/XmlParser';

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS =
  'January February March April May June July August September October November December';
const WEEKDAYS = 'Sunday Monday Tuesday Wednesday Thursday Friday Saturday';

const TOKENS =
  /"[^"]*"|\[[^\]]*\]|[\\_*][^]|am\/pm|a\/p|上午\/下午|y+|m+|d+|h+|s+(?:\.0{1,3})?|[^]/gi;
const AM_PM = /^(?:am\/pm|a\/p|上午\/下午)$/i;
// Digit placeholders, letters that are no date code, an open quote, durations such as [h]
// and conditions such as [<1].
const NOT_A_DATE = /^(?:[\p{Lu}\p{Ll}\d#?@%"]|\[(?:h+|m+|s+|[<=>].*)\])$/iu;

/** Whether the chart that holds `node` counts its days from 1904, as older Macs did. */
export function usesDate1904(node: SafeXmlNode): boolean {
  const root = node.element?.ownerDocument?.documentElement;
  const flag = Array.from(root?.children ?? []).find((el) => el.localName === 'date1904');
  return !!flag && !['0', 'false'].includes(flag.getAttribute('val') ?? '1');
}

/** The date code of each token ('' for text), or null if the section shows a number or a text value. */
function dateCodes(tokens: string[]): string[] | null {
  const codes = tokens.map((token) =>
    AM_PM.test(token) ? 'a' : (/^[ymdhs]/i.exec(token)?.[0].toLowerCase() ?? ''),
  );
  return tokens.some((token, i) => !codes[i] && NOT_A_DATE.test(token)) ? null : codes;
}

/**
 * Excel stores a date as a day number and shows it by a number format. Numbers with any
 * other format are returned unchanged. Names of months and weekdays are always English.
 */
export function formatExcelSerialDate(raw: string, formatCode: string, date1904 = false): string {
  const serial = Number(raw);
  // 2958465 is 31 December 9999, the last day Excel can show.
  if (raw.trim() === '' || !(serial >= 0 && serial < 2958466)) return raw;

  const sections: string[][] = [[]];
  for (const token of formatCode.match(TOKENS) ?? []) {
    if (token === ';') sections.push([]);
    else sections[sections.length - 1].push(token);
  }
  const codes = dateCodes(sections[0]);
  if (!codes) {
    // A Chinese or Japanese date with an unsupported era or weekday keeps its month and day.
    return /m.*月.*d.*日/i.test(formatCode) ? formatExcelSerialDate(raw, 'm月d日', date1904) : raw;
  }
  if (!codes.some(Boolean)) return raw;

  // Zero has a section of its own if there are three, often only a text such as "-".
  const zero = serial === 0 && !sections[2]?.includes('@') ? sections[2] : undefined;
  const tokens = zero ?? sections[0];
  const parts = zero ? dateCodes(zero) : codes;
  if (!parts) return raw;

  const time = Math.round((serial + (date1904 ? 1462 : 0)) * DAY_MS);
  const day = Math.floor(time / DAY_MS);
  // Excel's day 60 is a 29 February 1900 that never existed, so the dates before it are one day off.
  const date = new Date(Date.UTC(1899, 11, day < 60 ? 31 : 30) + time);
  const isMinute = (i: number) =>
    parts.slice(0, i).filter(Boolean).at(-1) === 'h' || parts.slice(i + 1).find(Boolean) === 's';

  const text = tokens
    .map((token, i) => {
      const n = token.length;
      const pad = (value: number, digits = n) => String(value).padStart(Math.min(digits, 2), '0');
      switch (parts[i]) {
        case 'y':
          return String(date.getUTCFullYear()).slice(n > 2 ? 0 : -2);
        case 'm': {
          if (n < 3) return pad(isMinute(i) ? date.getUTCMinutes() : date.getUTCMonth() + 1);
          const name = MONTHS.split(' ')[date.getUTCMonth()];
          return n === 3 ? name.slice(0, 3) : n === 5 ? name[0] : name;
        }
        case 'd': {
          if (n < 3) return pad(day === 60 ? 29 : date.getUTCDate());
          const name = WEEKDAYS.split(' ')[(day + 6) % 7];
          return n === 3 ? name.slice(0, 3) : name;
        }
        case 'h':
          return pad(parts.includes('a') ? date.getUTCHours() % 12 || 12 : date.getUTCHours());
        case 's': {
          const whole = token.search(/\.|$/);
          return pad(date.getUTCSeconds(), whole) + date.toISOString().slice(19, 19 + n - whole);
        }
        case 'a':
          return token.toUpperCase().split('/')[date.getUTCHours() < 12 ? 0 : 1];
      }
      if (token.startsWith('"')) return token.slice(1, -1);
      if (token.startsWith('[')) return /^\[\$([^-\]]*)/.exec(token)?.[1] ?? '';
      if (n > 1) return token.startsWith('\\') ? token.slice(1) : '';
      return token;
    })
    .join('')
    .trim();
  // "m/d/yyyy;;" hides zero, but an empty label would move the labels after it.
  return text || raw;
}
