import { afterEach, describe, expect, it, vi } from 'vitest';
import { courseIdFromHref } from '@/lib/workbench/course-link';

describe('course id from an href', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('accepts only same-origin HTTP(S) links and keeps the classroom path authoritative', () => {
    vi.stubGlobal('window', { location: { origin: 'https://school.test:8443' } });
    expect(courseIdFromHref('https://school.test:8443/classroom/a%20b?course=other#top')).toBe(
      'a b',
    );
    expect(courseIdFromHref('https://school.test:8443/workspace?course=a')).toBe('a');
    for (const href of [
      'https://school.test/classroom/a',
      'http://school.test:8443/classroom/a',
      'https://school.test.evil.test:8443/classroom/a',
      'https://user@school.test:8443/classroom/a',
      '//school.test:8443/classroom/a',
      ' https://external.test/?course=a',
      '/\\external.test/?course=a',
      'javascript:open()?course=a',
      'https://[invalid?course=a',
      '/docs#fragment?course=a',
    ])
      expect(courseIdFromHref(href), href).toBeNull();
  });

  it('reads the classroom route', () => {
    expect(courseIdFromHref('/classroom/stage-42')).toBe('stage-42');
    expect(courseIdFromHref('/classroom/stage-42?page=3#top')).toBe('stage-42');
    expect(courseIdFromHref('/classroom/a%20b')).toBe('a b');
  });

  it('reads the workspace course param, whatever else the query carries', () => {
    expect(courseIdFromHref('/workspace?course=stage-42')).toBe('stage-42');
    expect(courseIdFromHref('/workspace?session=s1&course=stage-42')).toBe('stage-42');
  });

  /** A link to somewhere else must never be repainted as a course. */
  it('refuses anything that is not a same-site course link', () => {
    expect(courseIdFromHref('https://example.com/classroom/stage-42')).toBeNull();
    expect(courseIdFromHref('//example.com/classroom/stage-42')).toBeNull();
    expect(courseIdFromHref('mailto:someone@example.com')).toBeNull();
    expect(courseIdFromHref('/docs/getting-started')).toBeNull();
    expect(courseIdFromHref('/classroom/')).toBeNull();
    expect(courseIdFromHref('')).toBeNull();
    expect(courseIdFromHref(undefined)).toBeNull();
  });
});
