/**
 * The learner's interface language as a course-language signal.
 *
 * The outline prompt infers the teaching language from the requirement text and
 * the learner profile — everything the learner typed. The interface language is
 * the one signal a learner never types, and for Hong Kong it changes the answer:
 * the same Traditional Chinese prose reads naturally in Taiwan or Hong Kong, but
 * only Hong Kong expects Cantonese speech. So a `zh-HK` interface says so; every
 * other interface language adds nothing and leaves the prompt byte-identical.
 */

/** The `<code>` an interface language contributes to the outline prompt. */
export function courseLanguageHint(locale: string | undefined): string | undefined {
  if (locale?.trim() !== 'zh-HK') return undefined;
  return [
    'The learner uses the Hong Kong interface, so Hong Kong Chinese is the natural default.',
    'Unless the requirement above explicitly asks for another language, write `languageDirective` for it:',
    '- written content in Traditional Chinese with Hong Kong vocabulary (網絡, 質素, 軟件, 上載, 用戶);',
    '- narration and dialogue in Cantonese as spoken in Hong Kong, written Cantonese for speech is fine;',
    '- well-known technical terms stay in English, the way they are said in Hong Kong.',
    'An explicit language request in the requirement always wins over this default.',
  ].join('\n');
}

/**
 * Append the hint to an outline prompt. Returns the same object when the
 * interface language has nothing to add, so prompts for other locales do not
 * change.
 */
export function withCourseLanguageHint(
  prompts: { system: string; user: string },
  locale: string | undefined,
): { system: string; user: string } {
  const hint = courseLanguageHint(locale);
  if (!hint) return prompts;
  return { ...prompts, user: `${prompts.user}\n\n## Learner Language\n\n${hint}\n` };
}
