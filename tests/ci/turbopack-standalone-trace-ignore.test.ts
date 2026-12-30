import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static contract for #2285.
 *
 * Turbopack traces dynamic filesystem access during `next build` and copies
 * almost the whole repository into `.next/standalone` unless the runtime-only
 * path is marked with a turbopackIgnore comment as the first argument of the
 * call. The sites below are the ones the standalone build named. The
 * scan of the same files catches a later slip of those same shapes.
 *
 * Cheap by design: read source, no ESLint matrix, no Next build.
 */

const IGNORE = '/* turbopackIgnore: true */';

const SCOPED_FILES = [
  'lib/server/provider-config.ts',
  'lib/server/model-config/openmaic-yml.ts',
  'lib/server/usage-storage.ts',
  'lib/server/legacy-classroom-import.ts',
  'lib/server/materials/bytes.ts',
  'lib/server/agent-runtime/skills.ts',
  'lib/document/extractors/local-media.ts',
] as const;

type ScopedFile = (typeof SCOPED_FILES)[number];

/** The calls Turbopack named. Finder allows the ignore comment so the
 *  site is still recognized after the fix; the assertion then requires it. */
const REQUIRED_SITES: { file: ScopedFile; label: string; finder: RegExp }[] = [
  {
    file: 'lib/server/provider-config.ts',
    label: 'loadYamlFile: path.join(process.cwd(), filename)',
    finder:
      /path\.join\(\s*(?:\/\* turbopackIgnore: true \*\/\s*)?process\.cwd\(\)\s*,\s*filename\s*\)/,
  },
  {
    file: 'lib/server/model-config/openmaic-yml.ts',
    label: 'loadModelConfigFile: fs.existsSync(file)',
    finder: /fs\.existsSync\(\s*(?:\/\* turbopackIgnore: true \*\/\s*)?file\s*\)/,
  },
  {
    file: 'lib/server/model-config/openmaic-yml.ts',
    label: 'loadModelConfigFile: fs.readFileSync(file, …)',
    finder: /fs\.readFileSync\(\s*(?:\/\* turbopackIgnore: true \*\/\s*)?file\s*,/,
  },
  {
    file: 'lib/server/usage-storage.ts',
    label: 'readUsageRecords: fs.readdir(dir)',
    finder: /fs\.readdir\(\s*(?:\/\* turbopackIgnore: true \*\/\s*)?dir\s*\)/,
  },
  {
    file: 'lib/server/usage-storage.ts',
    label: 'readUsageRecords: path.join(dir, file)',
    finder: /path\.join\(\s*(?:\/\* turbopackIgnore: true \*\/\s*)?dir\s*,\s*file\s*\)/,
  },
  {
    file: 'lib/server/legacy-classroom-import.ts',
    label: 'assetFor: path.join(classroomRoot, relativeFile)',
    finder:
      /path\.join\(\s*(?:\/\* turbopackIgnore: true \*\/\s*)?classroomRoot\s*,\s*relativeFile\s*\)/,
  },
  {
    file: 'lib/server/legacy-classroom-import.ts',
    label: 'importLegacyClassrooms: fs.readdir(directory)',
    finder: /fs\.readdir\(\s*(?:\/\* turbopackIgnore: true \*\/\s*)?directory\s*\)/,
  },
  {
    file: 'lib/server/materials/bytes.ts',
    label: 'LocalMaterialByteStore: resolve(root)',
    finder: /(?<![.\w])resolve\(\s*(?:\/\* turbopackIgnore: true \*\/\s*)?root\s*\)/,
  },
  {
    file: 'lib/server/agent-runtime/skills.ts',
    label: 'native skill read: readFile(canonical, …)',
    finder: /(?<![.\w])readFile\(\s*(?:\/\* turbopackIgnore: true \*\/\s*)?canonical\s*,/,
  },
  {
    file: 'lib/document/extractors/local-media.ts',
    label: 'resolveExecutable: join(directory, name)',
    finder: /(?<![.\w])join\(\s*(?:\/\* turbopackIgnore: true \*\/\s*)?directory\s*,\s*name\s*\)/,
  },
];

/**
 * Pre-existing dynamic calls of the scanned shapes that Turbopack did not
 * name. They stay unannotated. A new match must take the ignore comment.
 */
const ALLOWED_UNANNOTATED: { file: ScopedFile; snippet: string }[] = [
  {
    file: 'lib/server/provider-config.ts',
    snippet: 'fs.existsSync(filePath)',
  },
  {
    file: 'lib/server/provider-config.ts',
    snippet: 'fs.readFileSync(filePath,',
  },
  {
    file: 'lib/server/materials/bytes.ts',
    snippet: 'join(folder, name',
  },
  {
    file: 'lib/document/extractors/local-media.ts',
    snippet: 'join(sessionDir, name',
  },
];

const IDENT = '[A-Za-z_$][\\w$]*';
const IGNORE_OPT = '(?:\\/\\*\\s*turbopackIgnore:\\s*true\\s*\\*\\/\\s*)?';

type ScanPattern = { name: string; source: string };

// Same dynamic fs/path shapes most of these sites use. Tightened so array
// .join, path.join with string-literal segments, member-expression
// paths, and fs.readFile (distinct from readFile) do not match.
const SCAN_PATTERNS: ScanPattern[] = [
  {
    name: 'path.join(process.cwd(), ident)',
    source: `\\bpath\\.join\\(\\s*${IGNORE_OPT}process\\.cwd\\(\\)\\s*,\\s*${IDENT}`,
  },
  {
    name: 'fs.existsSync(ident)',
    source: `\\bfs\\.existsSync\\(\\s*${IGNORE_OPT}${IDENT}\\s*\\)`,
  },
  {
    name: 'fs.readFileSync(ident, …)',
    source: `\\bfs\\.readFileSync\\(\\s*${IGNORE_OPT}${IDENT}\\s*,`,
  },
  {
    name: 'fs.readdir(ident)',
    source: `\\bfs\\.readdir\\(\\s*${IGNORE_OPT}${IDENT}\\s*\\)`,
  },
  {
    name: 'path.join(ident, ident)',
    source: `\\bpath\\.join\\(\\s*${IGNORE_OPT}${IDENT}\\s*,\\s*${IDENT}`,
  },
  {
    name: 'readFile(ident, …)',
    source: `(?<![.\\w])readFile\\(\\s*${IGNORE_OPT}${IDENT}\\s*,`,
  },
  {
    name: 'join(ident, ident)',
    source: `(?<![.\\w])join\\(\\s*${IGNORE_OPT}${IDENT}\\s*,\\s*${IDENT}`,
  },
];

function readScoped(file: ScopedFile): string {
  return readFileSync(resolve(process.cwd(), file), 'utf8');
}

function callHasIgnore(matchText: string): boolean {
  const open = matchText.indexOf('(');
  return /\/\*\s*turbopackIgnore:\s*true\s*\*\//.test(matchText.slice(open));
}

function withoutIgnore(matchText: string): string {
  return matchText.replace(/\/\*\s*turbopackIgnore:\s*true\s*\*\/\s*/g, '');
}

function isAllowedUnannotated(file: ScopedFile, matchText: string): boolean {
  const stripped = withoutIgnore(matchText).replace(/\s+/g, ' ');
  return ALLOWED_UNANNOTATED.some(
    (allowed) => allowed.file === file && stripped.includes(allowed.snippet),
  );
}

type Hit = { file: ScopedFile; pattern: string; match: string; line: number };

function scanFile(file: ScopedFile, source: string): Hit[] {
  const hits: Hit[] = [];
  for (const pattern of SCAN_PATTERNS) {
    const regex = new RegExp(pattern.source, 'g');
    for (const match of source.matchAll(regex)) {
      const index = match.index ?? 0;
      hits.push({
        file,
        pattern: pattern.name,
        match: match[0],
        line: source.slice(0, index).split('\n').length,
      });
    }
  }
  return hits;
}

describe('Turbopack standalone tracing ignore (#2285)', () => {
  it('recognizes the scanned shapes with and without the ignore comment', () => {
    const samples: { pattern: string; yes: string[]; no: string[] }[] = [
      {
        pattern: 'path.join(process.cwd(), ident)',
        yes: [
          'path.join(process.cwd(), filename)',
          'path.join(/* turbopackIgnore: true */ process.cwd(), filename)',
        ],
        no: ["path.join(process.cwd(), 'data', 'usage')"],
      },
      {
        pattern: 'fs.existsSync(ident)',
        yes: ['fs.existsSync(file)', 'fs.existsSync(/* turbopackIgnore: true */ file)'],
        no: ["fs.existsSync('openmaic.yml')"],
      },
      {
        pattern: 'fs.readFileSync(ident, …)',
        yes: [
          "fs.readFileSync(file, 'utf-8')",
          "fs.readFileSync(/* turbopackIgnore: true */ file, 'utf-8')",
        ],
        no: ["fs.readFileSync('openmaic.yml', 'utf-8')"],
      },
      {
        pattern: 'fs.readdir(ident)',
        yes: ['fs.readdir(dir)', 'fs.readdir(/* turbopackIgnore: true */ dir)'],
        no: ["fs.readdir('data')"],
      },
      {
        pattern: 'path.join(ident, ident)',
        yes: [
          'path.join(dir, file)',
          'path.join(/* turbopackIgnore: true */ classroomRoot, relativeFile)',
        ],
        no: [
          'path.join(dir, `${y}-${m}.jsonl`)',
          'path.join(process.cwd(), filename)',
          'path.join(context.directory, context.legacyId)',
        ],
      },
      {
        pattern: 'readFile(ident, …)',
        yes: [
          "readFile(canonical, 'utf8')",
          "readFile(/* turbopackIgnore: true */ canonical, 'utf8')",
        ],
        no: [
          "readFile(skill.filePath, 'utf8')",
          'fs.readFile(canonical, "utf8")',
          'readFile(path)',
        ],
      },
      {
        pattern: 'join(ident, ident)',
        yes: ['join(directory, name)', 'join(/* turbopackIgnore: true */ directory, name)'],
        no: ["join(sessionDir, 'audio-track.wav')", 'path.join(dir, file)', "lines.join('\\n')"],
      },
    ];

    for (const sample of samples) {
      const source = SCAN_PATTERNS.find((pattern) => pattern.name === sample.pattern)?.source;
      expect(source, sample.pattern).toBeDefined();
      const regex = new RegExp(source!);
      for (const text of sample.yes) {
        expect(regex.test(text), `${sample.pattern} should match ${text}`).toBe(true);
      }
      for (const text of sample.no) {
        expect(regex.test(text), `${sample.pattern} should not match ${text}`).toBe(false);
      }
    }
  });

  it('keeps turbopackIgnore on the runtime fs/path calls Turbopack named', () => {
    const missing: string[] = [];
    for (const site of REQUIRED_SITES) {
      const source = readScoped(site.file);
      const match = source.match(site.finder);
      expect(match, `${site.label} should still exist in ${site.file}`).toBeTruthy();
      if (match && !match[0].includes(IGNORE)) {
        missing.push(`${site.file}: ${site.label}\n  ${match[0]}`);
      }
    }
    expect(missing, 'each of the traced calls needs the ignore as its first argument').toEqual([]);
  });

  it('requires turbopackIgnore on the same dynamic fs/path shapes in the scoped files', () => {
    const missing: string[] = [];
    for (const file of SCOPED_FILES) {
      const source = readScoped(file);
      for (const hit of scanFile(file, source)) {
        if (callHasIgnore(hit.match)) continue;
        if (isAllowedUnannotated(file, hit.match)) continue;
        missing.push(`${file}:${hit.line} ${hit.pattern} → ${hit.match.replace(/\s+/g, ' ')}`);
      }
    }
    expect(missing, 'unannotated dynamic fs/path calls in the scoped runtime helpers').toEqual([]);
  });
});
