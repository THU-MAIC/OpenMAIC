import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8');
const tokenFile = 'app/workbench-accent.css';
const covered = [
  'components/workbench/workspace-shell.css',
  'components/workbench/composer-input.css',
  'components/classroom/course-end/course-end.css',
];

function accentLiterals(css: string): string[] {
  const declarations = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const literals = declarations.matchAll(/#([\da-f]{6})\b|rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/gi);
  return Array.from(literals)
    .filter((m) => {
      const [r, g, b] = m[1]
        ? [0, 2, 4].map((offset) => parseInt(m[1].slice(offset, offset + 2), 16))
        : [Number(m[2]), Number(m[3]), Number(m[4])];
      // Violet and purple accents, including pale tints; neutral slate and blue
      // partner shadows are not treated as accent literals.
      return b > r && r > g && (b - g) / b >= 0.05;
    })
    .map((m) => m[0]);
}

describe('workbench accent tokens', () => {
  it('loads the shared roles only once, at the root', () => {
    const root = read(tokenFile);
    expect(
      read('app/globals.css').match(/@import ['"]\.\/workbench-accent\.css['"]/g),
    ).toHaveLength(1);
    expect(root).toMatch(/:root\s*\{/);
    expect(root).toMatch(/\.dark\s*\{/);
  });

  it('keeps the public theme surface limited to the eight core roles', () => {
    const roles = [
      '--om-accent',
      '--om-accent-solid',
      '--om-accent-solid-hover',
      '--om-accent-soft',
      '--om-accent-border',
      '--om-accent-border-hover',
      '--om-accent-ink',
      '--om-accent-2',
    ].sort();
    const root = read(tokenFile);
    const declared = [
      ...new Set(Array.from(root.matchAll(/(--om-[\w-]+)\s*:/g), (m) => m[1])),
    ].sort();
    expect(declared).toEqual(roles);
    for (const file of covered) {
      const refs = Array.from(read(file).matchAll(/var\((--om-[\w-]+)/g), (m) => m[1]);
      expect(refs.filter((name) => !roles.includes(name))).toEqual([]);
    }
  });

  it.each(covered)('keeps violet literals out of %s', (file) => {
    expect(accentLiterals(read(file))).toEqual([]);
  });

  it('recognises representative violet literals, but not slate neutrals', () => {
    expect(accentLiterals('color: #7c3aed; background: rgba(167, 139, 250, .2);')).toHaveLength(2);
    expect(accentLiterals('color: #64748b; background: #f8fafc;')).toEqual([]);
  });

  it('preserves legacy workspace and classroom aliases', () => {
    const workspace = read(covered[0]);
    expect(workspace).toContain('--ws-accent: var(--om-accent);');
    expect(workspace).toContain('--ws-accent-thread: color-mix(in srgb, var(--om-accent)');
    expect(workspace).toContain('--ws-accent-wash: color-mix(in srgb, var(--om-accent)');
    expect(read(covered[2])).toContain('--ce-accent: var(--om-accent);');
  });
});
