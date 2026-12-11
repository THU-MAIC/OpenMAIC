// A reserved prefix in public assistant text immediately after a thinking block.
const prefix = '[[topic:';
const limit = 96;
// Retain only the delimiter overlap once a reserved, overlong title is invalid.
const discarded = prefix + '\u0000';

export type ThinkingHeadline = { text: string; locale: string };

export function headlineInstruction(locale: string): string {
  return `After thinking, prefix the reply or tool call with [[topic:TITLE]]. TITLE names this step’s public teaching topic in ${locale}, in a few words. Use only learner-visible material. Skip the prefix for replies without thinking.`;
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
