import { describe, expect, it } from 'vitest';
import type { CompleteProjectSource } from '@/lib/server/pbl-v3/generation/source';
import { publicationImpact } from '@/lib/server/pbl-v3/publication-impact';
import { authorSource, javaDraft } from './author-fixture';

describe('publication impact', () => {
  it('classifies by learning consequences even when the standalone frontend is rewritten', () => {
    const before = authorSource();
    const after = authorSource();
    after.application.starter['steps.html'] =
      '<main><canvas></canvas></main><script>draw()</script>';
    after.preview.checks[0]!.actions[0]!.selector = '#new';
    after.assessment.checks[0]!.references[0]!.method = 'Use a formula.';
    expect(publicationImpact(before, after)).toBe('preview');
    after.assessment.checks[0]!.check += '\n# Exercise a new boundary';
    expect(publicationImpact(before, after)).toBe('assessment');
    after.lesson.milestones[0]!.decisions[0]!.prompt = 'Which strategy is easier to verify?';
    expect(publicationImpact(before, after)).toBe('decision');
    expect(before).toEqual(authorSource());
  });

  it('invalidates earlier verdicts for new test cases including Java projects', () => {
    const before = authorSource(javaDraft());
    const after = authorSource(javaDraft(), false);
    after.design.behaviors[0]!.cases.push({ label: 'One', stdin: '1', stdout: 'AM\\n' });
    expect(publicationImpact(before, after)).toBe('assessment');
    after.design.behaviors[0]!.acceptance.push('Solve a different task');
    expect(publicationImpact(before, after)).toBe('decision');
  });

  it('requires a compatible workspace even when the learning requirements change', () => {
    const edits: ((source: CompleteProjectSource) => void)[] = [
      (s) => {
        s.application.application.port++;
      },
      (s) => {
        s.application.starter['serve.py'] += '\n# Changed';
      },
      (s) => {
        s.application.starter['blocks.py'] = 'def count(n): return 42';
      },
      (s) => {
        s.design.model = true;
      },
      (s) => {
        s.assessment.checks[0]!.references[0]!.files = { 'other.py': 'pass' };
      },
      (s) => {
        s.lesson.milestones[0]!.id = 'replacement';
      },
    ];
    for (const edit of edits) {
      const after = authorSource();
      after.lesson.milestones[0]!.contract = 'Different learning goal';
      expect(publicationImpact(authorSource(), after)).toBe('decision');
      edit(after);
      expect(publicationImpact(authorSource(), after)).toBe('incompatible');
    }
  });
});
