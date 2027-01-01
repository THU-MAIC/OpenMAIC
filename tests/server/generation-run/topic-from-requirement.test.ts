import { describe, expect, it } from 'vitest';
import { topicFromRequirement } from '@/lib/server/generation/run/engine';

describe('topicFromRequirement', () => {
  it('keeps a short plain requirement as the name', () => {
    expect(topicFromRequirement('  Learn photosynthesis  ')).toBe('Learn photosynthesis');
  });
  it('takes the first line that carries text, without Markdown decoration', () => {
    expect(topicFromRequirement('\n\n# **Intro to plants**\n- leaves\n')).toBe('Intro to plants');
    expect(topicFromRequirement('> A course on | tables |')).toBe('A course on tables');
    expect(topicFromRequirement('1. Fractions\n2. Decimals')).toBe('Fractions');
  });
  it('skips lines that carry no text, like a table rule', () => {
    expect(topicFromRequirement('| --- | --- |\n| 学段 | 要求 |')).toBe('学段 要求');
  });
  it('caps a long first line to a title-sized name', () => {
    const name = topicFromRequirement('a'.repeat(200));
    expect(name.length).toBeLessThanOrEqual(60);
    expect(name.endsWith('...')).toBe(true);
  });
  it('returns an empty name when the requirement has no text', () => {
    expect(topicFromRequirement('   \n| --- | --- |\n')).toBe('');
  });
});
