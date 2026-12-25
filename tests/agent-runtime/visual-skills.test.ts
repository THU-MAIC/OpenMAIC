import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { supportedLocales } from '@/lib/i18n/locales';
import { workbenchResourceFor } from '@/lib/i18n/workbench';
import {
  checkScenesAgainstSkill,
  createNativeSkillReadTool,
  listSkills,
  skillsNamedInText,
} from '@/lib/server/agent-runtime/skills';

const references = {
  'journal-style': ['genui-page.html', 'slide-kit.md'],
  'papercraft-genui': ['page-template.html', 'sample-water-cycle.html'],
};

describe('journal and papercraft skills', () => {
  it.each(Object.entries(references))(
    'can select /%s and read its supporting files',
    async (id, files) => {
      const skills = await listSkills();
      const selected = skillsNamedInText('/' + id + ' Water cycle', skills);
      expect(selected.map((skill) => skill.id)).toEqual([id]);
      const read = createNativeSkillReadTool(skills, () => {});
      for (const file of files) {
        const path = join(dirname(selected[0].filePath), 'references', file);
        const lines = readFileSync(path, 'utf8').split('\n');
        for (let i = 0; i < lines.length; i += 1000) {
          const result = await read.execute('read-ref', { path, offset: i + 1, limit: 1000 });
          expect(result.content[0]).toMatchObject({
            type: 'text',
            text: lines.slice(i, i + 1000).join('\n'),
          });
        }
      }
    },
  );

  it.each(supportedLocales)('provides explicit titles for $code', ({ code }) => {
    const resource =
      code === 'en-US' || code === 'zh-CN'
        ? workbenchResourceFor(code)
        : JSON.parse(
            readFileSync(join(process.cwd(), 'lib/i18n/workbench-locales', code + '.json'), 'utf8'),
          );
    for (const id of Object.keys(references)) {
      expect(resource.skill.title[id]).toMatch(/\S/);
    }
  });

  it('keeps the journal theme independent of page mix and requires an interactive book', async () => {
    const skills = await listSkills();
    const theme = skills.find((skill) => skill.id === 'journal-style')!;
    const book = skills.find((skill) => skill.id === 'papercraft-genui')!;
    const intro = { type: 'slide', order: 1, title: 'Water cycle' };
    const journey = {
      type: 'interactive',
      order: 2,
      title: 'Journey of a drop',
      content: { widgetType: 'simulation' },
    };
    expect(theme.constraints).toBeNull();
    expect(checkScenesAgainstSkill([intro], book.constraints)).not.toHaveLength(0);
    expect(checkScenesAgainstSkill([intro, journey], book.constraints)).toEqual([]);
  });
});
