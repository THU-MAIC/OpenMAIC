/**
 * Verify that iframes rendering inline HTML (srcDoc) never combine
 * `allow-scripts` with `allow-same-origin` in their sandbox attribute.
 *
 * Per the HTML spec, the combination of allow-scripts + allow-same-origin on a
 * srcDoc iframe effectively negates the sandbox — the embedded document is
 * treated as same-origin with the parent, so any script inside can reach the
 * parent's cookies, localStorage, and DOM.
 *
 * This test reads the source files that render interactive iframes and asserts
 * their sandbox strings never include both tokens simultaneously.
 */
import { describe, expect, test } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

/** Extract all sandbox values from a source file, including string literals
 * inside a JSX expression such as `sandbox={fenced ? 'a' : 'b'}`. */
function extractSandboxValues(filePath: string): string[] {
  const src = readFileSync(resolve(__dirname, '../../', filePath), 'utf-8');
  const values: string[] = [];
  for (const match of src.matchAll(/sandbox=(\{[^}]*\}|["'`][^"'`]+["'`])/g)) {
    const value = match[1];
    if (value.startsWith('{')) {
      for (const literal of value.matchAll(/["'`]([^"'`]+)["'`]/g)) values.push(literal[1]);
    } else {
      values.push(value.slice(1, -1));
    }
  }
  return values;
}

/**
 * Returns true if the sandbox value is dangerous for srcDoc content:
 * both allow-scripts AND allow-same-origin present.
 */
function isDangerousSandbox(sandbox: string): boolean {
  const tokens = sandbox.split(/\s+/);
  return tokens.includes('allow-scripts') && tokens.includes('allow-same-origin');
}

describe('iframe sandbox safety', () => {
  test('InteractiveIframeHost does not combine allow-scripts + allow-same-origin', () => {
    const sandboxes = extractSandboxValues('components/scene-renderers/InteractiveIframeHost.tsx');
    expect(sandboxes.length).toBeGreaterThan(0);
    for (const sandbox of sandboxes) {
      expect(isDangerousSandbox(sandbox)).toBe(false);
    }
  });

  test('ThumbnailInteractive does not combine allow-scripts + allow-same-origin', () => {
    const sandboxes = extractSandboxValues(
      'components/slide-renderer/components/ThumbnailInteractive/index.tsx',
    );
    expect(sandboxes.length).toBeGreaterThan(0);
    for (const sandbox of sandboxes) {
      expect(isDangerousSandbox(sandbox)).toBe(false);
    }
  });

  test('video-export emitter keeps packaged interactive HTML in a null-origin sandbox', () => {
    const sandboxes = extractSandboxValues('lib/video-export/emit-hyperframes/index.ts');
    expect(sandboxes).toContain('allow-scripts');
    for (const sandbox of sandboxes) {
      expect(isDangerousSandbox(sandbox)).toBe(false);
    }
  });
});
