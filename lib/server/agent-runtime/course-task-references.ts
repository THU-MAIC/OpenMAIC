import { readFile, realpath } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { availableSkillsPromptBlock, skillFrontmatter } from './skills';
import {
  COURSE_TASK_REFERENCES,
  type CourseTaskReference,
  CourseTaskError,
} from '@/lib/server/sessions/course-task-types';

// Discover metadata and serve content through the same package fence. Never
// enumerate the mounted skills directory or the owner's personal catalog.
async function readReference(path: CourseTaskReference) {
  const manifest = findPackageJSON(import.meta.url);
  if (!manifest) throw new CourseTaskError('TASK_FORBIDDEN');
  const root = await realpath(dirname(manifest));
  const file = join(root, 'skills', 'agent-runtime', path);
  if ((await realpath(file)) !== file) throw new CourseTaskError('TASK_FORBIDDEN');
  return readFile(/* turbopackIgnore: true */ file, 'utf8');
}

export async function courseTaskReferences(
  scripted: boolean,
  selection: readonly CourseTaskReference[] = COURSE_TASK_REFERENCES,
) {
  const paths = COURSE_TASK_REFERENCES.filter(
    (path) => selection.includes(path) && (scripted || path !== 'stage-dsl/references/widget.md'),
  );
  if (!paths.length) return { paths, tools: [], guide: '' };
  const parameters = Type.Object(
    { path: Type.Union(paths.map((path) => Type.Literal(path))) },
    { additionalProperties: false },
  );
  const read: AgentTool = {
    name: 'read',
    label: 'Read course reference',
    description: 'Read one complete built-in course reference by its exact listed path.',
    parameters,
    async execute(_id, input) {
      if (!Check(parameters, input)) throw new CourseTaskError('TASK_FORBIDDEN');
      const text = await readReference(input.path);
      return { content: [{ type: 'text', text }], details: { path: input.path } };
    },
  };
  const skills = [];
  const chapters = [];
  for (const filePath of paths) {
    if (filePath.endsWith('/SKILL.md')) {
      const metadata = skillFrontmatter(await readReference(filePath));
      // The stage map also advertises project chapters outside this tool's scope.
      if (
        filePath !== 'stage-dsl/SKILL.md' &&
        typeof metadata?.description === 'string' &&
        typeof metadata.name === 'string'
      ) {
        skills.push({
          name: metadata.name,
          description: metadata.description,
          filePath,
          content: '',
          source: 'builtin' as const,
        });
        continue;
      }
    }
    chapters.push(filePath);
  }
  return {
    paths,
    tools: [read],
    guide: [
      availableSkillsPromptBlock(skills),
      'For read, the exact package paths listed here are absolute within the reference catalog. Use only these paths. Skip unavailable references, tools and workflows.',
      ...chapters,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}
