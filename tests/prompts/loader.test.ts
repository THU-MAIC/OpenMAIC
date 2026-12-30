import { describe, test, expect } from 'vitest';
import { loadPrompt, loadSnippet, buildPrompt } from '@openmaic/generation';
import {
  buildPrompt as buildAppPrompt,
  interpolateVariables,
  loadPrompt as loadAppPrompt,
  loadSnippet as loadAppSnippet,
  processConditionalBlocks,
  processSnippets,
} from '@/lib/prompts/loader';

describe('@openmaic/generation prompt loader', () => {
  test('loads a known template + interpolates variables', () => {
    const result = buildPrompt('slide-actions', {
      title: 'Test Slide',
      keyPoints: '1. point one',
      description: 'desc',
      elements: '[]',
      courseContext: '',
      agents: '',
      userProfile: '',
      languageDirective: 'en',
    });
    expect(result).not.toBeNull();
    expect(result!.system.length).toBeGreaterThan(100);
    expect(result!.user).toContain('Test Slide');
  });

  test('loads a snippet', () => {
    const s = loadSnippet('json-output-rules');
    expect(s).toContain('JSON');
  });

  test('returns null for unknown promptId', () => {
    // @ts-expect-error — testing runtime behavior with invalid id
    expect(loadPrompt('does-not-exist')).toBeNull();
  });

  test('throws on unknown snippetId instead of passing through literal', () => {
    // @ts-expect-error — testing runtime behavior with invalid id
    expect(() => loadSnippet('does-not-exist')).toThrow(/Snippet not found/);
  });
});

describe('app prompt loader (lib/prompts/loader)', () => {
  test('loads local app snippets and falls back to package-owned snippets', () => {
    expect(loadAppSnippet('action-types').length).toBeGreaterThan(0);
    expect(loadAppSnippet('json-output-rules')).toContain('JSON');
    // @ts-expect-error — testing runtime behavior with invalid id
    expect(() => loadAppSnippet('unknown-snippet-id')).toThrow(/Snippet not found/);
  });

  test('expands snippet directives, conditional blocks, and variable interpolation', () => {
    expect(processSnippets('Rules: {{snippet:json-output-rules}}')).toContain('JSON');

    expect(
      processConditionalBlocks('Start {{#if show}}Line 1\nLine 2{{/if}} End', { show: true }),
    ).toBe('Start Line 1\nLine 2 End');
    expect(processConditionalBlocks('Start {{#if show}}Hidden{{/if}} End', { show: false })).toBe(
      'Start  End',
    );

    expect(
      interpolateVariables(
        'Hello {{name}}, count={{count}}, data={{meta}}, {{missing}}, {{kebab-case}}',
        {
          name: 'Ada',
          count: 3,
          meta: { ok: true },
        },
      ),
    ).toBe('Hello Ada, count=3, data={\n  "ok": true\n}, {{missing}}, {{kebab-case}}');
  });

  test('loads app prompts with optional user templates and returns null for unknown IDs', () => {
    const loaded = loadAppPrompt('interactive-outlines');
    expect(loaded).not.toBeNull();
    expect(loaded?.id).toBe('interactive-outlines');
    expect(loaded?.systemPrompt.length).toBeGreaterThan(0);

    // @ts-expect-error — testing runtime behavior with invalid id
    expect(loadAppPrompt('non-existent-app-prompt')).toBeNull();
    // @ts-expect-error — testing runtime behavior with invalid id
    expect(buildAppPrompt('non-existent-app-prompt', {})).toBeNull();
  });

  test('applies default videoAspectRatios for interactive-outlines and respects caller overrides', () => {
    const baseVars = {
      requirement: 'Explain gravity',
      pdfContent: 'None',
      availableImages: 'None',
      userProfile: '',
      researchContext: 'None',
      teacherContext: '',
      hasSourceImages: false,
      imageEnabled: false,
      videoEnabled: true,
      mediaEnabled: true,
    };

    const withDefault = buildAppPrompt('interactive-outlines', baseVars);
    expect(withDefault).not.toBeNull();
    expect(withDefault!.system).not.toContain('{{videoAspectRatios}}');

    const withOverride = buildAppPrompt('interactive-outlines', {
      ...baseVars,
      videoAspectRatios: 'CUSTOM_RATIO_LIST',
    });
    expect(withOverride!.system).toContain('CUSTOM_RATIO_LIST');
  });
});
