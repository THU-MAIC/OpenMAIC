/** The `skills` resource: what the agent of the workbench can be told to follow. */
import { Type, type Static } from 'typebox';

export const SkillId = Type.String({ pattern: '^[A-Za-z0-9_-]{1,128}$' });

/** A skill file takes at most 1 MiB; this is its base64, and room for its name. */
export const SKILL_BODY_BYTES = 1536 * 1024;
const SKILL_BASE64_CHARS = 4 * Math.ceil((1024 * 1024) / 3);

export const SkillListItem = Type.Object({
  id: SkillId,
  name: Type.String({ description: 'What a message calls it by, after the slash.' }),
  title: Type.Optional(Type.String()),
  description: Type.String(),
  hasConstraints: Type.Boolean(),
  source: Type.Union([Type.Literal('builtin'), Type.Literal('user')], {
    description: '`user`: added by the owner, who can delete it.',
  }),
});
export type SkillListItem = Static<typeof SkillListItem>;

export const SkillList = Type.Object({ skills: Type.Array(SkillListItem) });
export type SkillList = Static<typeof SkillList>;

export const Skill = Type.Object({
  id: SkillId,
  content: Type.String({ description: 'The text of the skill, without its front matter.' }),
});
export type Skill = Static<typeof Skill>;

export const AddSkillBody = Type.Object(
  {
    fileName: Type.String({
      minLength: 1,
      maxLength: 255,
      description: 'A name that ends in `.zip` is a packed skill; any other a SKILL.md.',
    }),
    content: Type.String({
      minLength: 1,
      maxLength: SKILL_BASE64_CHARS,
      description: 'The file in base64, at most 1 MiB of it.',
    }),
  },
  { additionalProperties: false },
);
export type AddSkillBody = Static<typeof AddSkillBody>;
