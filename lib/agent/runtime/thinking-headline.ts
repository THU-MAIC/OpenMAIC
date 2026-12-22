// A reserved prefix in public assistant text immediately after a thinking block.
const prefix = '[[topic:';
const limit = 96;

export type ThinkingHeadline = { text: string; locale: string };

export function headlineInstruction(
  locale: string,
  mode: 'direct' | 'step' | 'after-tool',
): string {
  const language = locale === 'zh-CN' ? 'Simplified Chinese (zh-CN)' : locale;
  const start =
    mode === 'after-tool'
      ? 'The tool returned. The previous topic covers only the earlier step. Even when continuing the same explanation, start this step’s public text with'
      : 'Begin every assistant response, including tool continuations, with';
  const instruction = `${start} ${prefix}TITLE]]. Replace TITLE with a short one-line topic for this specific step in ${language}. Keep square brackets in TITLE balanced. Then give the normal teaching response. The UI removes this header. It does not count as an introduction or replace any spoken text. For speech followed by drawing, emit header, full speech, then native tools. For a silent tool step, emit header then native tools.`;
  return mode === 'direct'
    ? `${instruction} A direct reply with no thinking block needs no header.`
    : instruction;
}

/** Read a single optional header at a segment boundary. Ordinary prose passes immediately. */
export function createHeadlineReader(locale: string) {
  let preamble: string | undefined = '';
  let title: string | undefined = '';
  let depth = 0;
  let closing = false;
  return (
    delta: string,
    final = false,
  ): { rest: string; headline?: ThinkingHeadline } | undefined => {
    if (preamble !== undefined) {
      preamble += delta;
      const text = preamble.trimStart();
      if (!text.startsWith(prefix)) {
        if (!final && prefix.startsWith(text) && preamble.length <= limit) return;
        return { rest: preamble };
      }
      delta = text.slice(prefix.length);
      preamble = undefined;
    }
    // Only a top-level ]] closes the header. A code example like rows[ids[0]]
    // can span arbitrary chunks, even after we stop storing an overlong title.
    for (let i = 0; i < delta.length; i++) {
      const char = delta[i]!;
      if (/[\r\n\u2028\u2029]/.test(char)) return { rest: delta.slice(i + 1) };
      if (closing) {
        if (char === ']') return finishHeadline(title?.trim() ?? '', locale, delta.slice(i + 1));
        // A missing bracket in "items[0]]Answer" makes the header invalid.
        // Keep the answer once the next character rules out a third bracket.
        if (title?.endsWith(']')) return { rest: delta.slice(i) };
        // An unmatched closing bracket invalidates the title, not the following reply.
        title = undefined;
        closing = false;
      }
      if (char === '[') depth++;
      if (char === ']') {
        if (!depth) {
          closing = true;
          continue;
        }
        depth--;
      }
      if (title !== undefined)
        title = prefix.length + title.length < limit ? title + char : undefined;
    }
    if (final) return { rest: '' };
  };
}

// Reject clear script mismatches only. Short headings can share a script
// (including Kanji-only Japanese) or contain identifiers in another language.
function matchesScript(title: string, locale: string) {
  const prose = title.replace(/`[^`]+`/g, '').trim() || title;
  switch (locale.split('-')[0]?.toLowerCase()) {
    case 'zh':
      return (
        /\p{Script=Han}/u.test(prose) &&
        !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(prose)
      );
    case 'ja':
      return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(prose);
    case 'ko':
      return /\p{Script=Hangul}/u.test(prose);
    case 'ar':
      return /\p{Script=Arabic}/u.test(prose);
    case 'ru':
      return /\p{Script=Cyrillic}/u.test(prose);
    default:
      return (
        /\p{Script=Latin}/u.test(prose) &&
        !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}]/u.test(
          prose,
        )
      );
  }
}

function finishHeadline(title: string, locale: string, rest: string) {
  return {
    rest,
    ...(title && matchesScript(title, locale) && { headline: { text: title, locale } }),
  };
}
