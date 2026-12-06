import { describe, expect, it } from 'vitest';

import {
  courseLanguageHint,
  withCourseLanguageHint,
} from '@/lib/server/generation/steps/outline-language';

describe('courseLanguageHint', () => {
  it('asks for Hong Kong Chinese and Cantonese for a zh-HK interface', () => {
    const hint = courseLanguageHint('zh-HK');
    expect(hint).toBeTruthy();
    expect(hint).toContain('Hong Kong');
    expect(hint).toContain('Cantonese');
    expect(hint).toContain('Traditional Chinese');
    // An explicit request must still win over the interface language.
    expect(hint).toMatch(/explicit language request/i);
  });

  it('leaves every other interface language alone', () => {
    for (const locale of ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', '', undefined]) {
      expect(courseLanguageHint(locale)).toBeUndefined();
    }
  });
});

describe('withCourseLanguageHint', () => {
  const prompts = { system: 'system copy', user: 'user copy' };

  it('appends the hint to the user prompt and never touches the system prompt', () => {
    const result = withCourseLanguageHint(prompts, 'zh-HK');
    expect(result.system).toBe(prompts.system);
    expect(result.user.startsWith(prompts.user)).toBe(true);
    expect(result.user).toContain('## Learner Language');
    expect(result.user).toContain('Cantonese');
  });

  it('returns the prompts unchanged when there is nothing to say', () => {
    expect(withCourseLanguageHint(prompts, 'en-US')).toBe(prompts);
    expect(withCourseLanguageHint(prompts, undefined)).toBe(prompts);
  });
});
