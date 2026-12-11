// A reserved prefix in public assistant text immediately after a thinking block.
const prefix = '[[topic:';
const limit = 96;
// Retain only the delimiter overlap once a reserved, overlong title is invalid.
const discarded = prefix + '\u0000';

export type ThinkingHeadline = { text: string; locale: string };

export function headlineInstruction(locale: string, directReply: boolean): string {
  const language = locale === 'zh-CN' ? 'Simplified Chinese (zh-CN)' : locale;
  const instruction = `Begin every assistant response, including tool continuations, with ${prefix}TITLE]]. Replace TITLE with a short topic for this specific step in ${language}. Then give the normal teaching response. The UI removes this header. It does not count as an introduction or replace any spoken text. For speech followed by drawing, emit header, full speech, then native tools. For a silent tool step, emit header then native tools.`;
  return directReply
    ? `${instruction} A direct reply with no thinking block needs no header.`
    : instruction;
}

/** Buffer only a possible title at a segment boundary. Pass ordinary prose immediately. */
export function readHeadline(
  buffer: string,
  locale: string,
  final = false,
):
  | { pending: true; buffer: string }
  | { pending: false; rest: string; headline?: ThinkingHeadline } {
  const text = buffer.trimStart();
  if (!text.startsWith(prefix)) {
    if (!final && prefix.startsWith(text) && buffer.length <= limit)
      return { pending: true, buffer };
    return { pending: false, rest: buffer };
  }
  const end = text.indexOf(']]', prefix.length);
  const newline = text.search(/[\r\n\u2028\u2029]/);
  if (end < 0 || (newline >= 0 && newline < end)) {
    if (!final && newline < 0)
      return {
        pending: true,
        buffer: buffer.length <= limit ? buffer : discarded + (text.endsWith(']') ? ']' : ''),
      };
    return { pending: false, rest: newline < 0 ? '' : text.slice(newline + 1) };
  }
  const title = text.slice(prefix.length, end).trim();
  const sameLanguage = locale.startsWith('zh')
    ? /\p{Script=Han}/u.test(title)
    : !locale.startsWith('en') || (/[a-z]/i.test(title) && !/\p{Script=Han}/u.test(title));
  return {
    pending: false,
    rest: text.slice(end + 2),
    ...(title &&
      !text.startsWith(discarded) &&
      end <= limit &&
      sameLanguage && { headline: { text: title, locale } }),
  };
}
