/**
 * The `skills` resource: the built-in skills of the agent and the owner's own
 * (`lib/server/agent-runtime/**`). A skill of another owner answers the same
 * 404 as an unknown one.
 */
import { json, refuse, type ErrorResult } from '@/runtime/server/handler';
import { listSkills as readSkills } from '@/lib/server/agent-runtime/skills';
import {
  addUserSkillOnce,
  deleteUserSkillOnce,
} from '@/lib/server/agent-runtime/user-skill-commands';
import { findUserSkill, UserSkillError } from '@/lib/server/agent-runtime/user-skills';
import {
  buildBuiltinSkillZip,
  buildOpenClawSkillZip,
  buildUserSkillZip,
  isSafeSkillId,
  parseUserSkillMarkdown,
  parseUserSkillZip,
  UserSkillUploadError,
} from '@/lib/server/skill-export';

import { currentOwner, notFound, ownerCommand } from './owner-command';
import { served } from './sessions';

const MAX_SKILL_FILE_BYTES = 1_048_576;

function refusalOf(error: unknown): ErrorResult | undefined {
  if (error instanceof UserSkillUploadError) return refuse(400, 'SKILL_INVALID', error.message);
  if (!(error instanceof UserSkillError)) return undefined;
  if (error.code === 'not-found') return notFound();
  if (error.code === 'invalid-name') return refuse(400, 'SKILL_NAME_INVALID', error.message);
  if (error.code === 'duplicate') return refuse(409, 'SKILL_DUPLICATE', error.message);
  if (error.code === 'quota') return refuse(409, 'SKILL_LIMIT_REACHED', error.message);
  return refuse(400, 'SKILL_INVALID', error.message);
}

export const listSkills = served<'listSkills'>(
  currentOwner(async ({ caller }) => {
    const skills = await readSkills(caller.principal.ownerId);
    return json(200, {
      skills: skills.map(({ id, name, title, description, constraints, source }) => ({
        id,
        name,
        ...(title ? { title } : {}),
        description,
        hasConstraints: !!constraints,
        source,
      })),
    });
  }),
);

export const addSkill = served<'addSkill'>(async ({ caller, idempotencyKey, body }) => {
  const bytes = Buffer.from(body.content, 'base64');
  // Node skips what is not base64 and decodes the rest: another file than the one sent.
  if (bytes.toString('base64') !== body.content) {
    return refuse(400, 'SKILL_INVALID', 'The skill file is not valid base64.');
  }
  // Bound the packed input before the zip is opened; what is in it has limits of its own.
  if (bytes.byteLength > MAX_SKILL_FILE_BYTES) {
    return refuse(413, 'SKILL_INVALID', 'The skill upload is too large.');
  }
  return ownerCommand(
    'skill',
    idempotencyKey,
    async () => {
      const skill = body.fileName.toLowerCase().endsWith('.zip')
        ? await parseUserSkillZip(bytes)
        : parseUserSkillMarkdown(bytes.toString('utf8'));
      return addUserSkillOnce(caller.principal, idempotencyKey, skill);
    },
    refusalOf,
  );
});

export const getSkill = served<'getSkill'>(
  currentOwner(async ({ caller, params }) => {
    const skill = await findUserSkill(params.id!, caller.principal.ownerId);
    return skill ? json(200, { id: skill.id, content: skill.content }) : notFound();
  }),
);

async function skillZip(id: string, ownerId: string): Promise<Buffer | null> {
  if (!isSafeSkillId(id)) return null;
  if (id === 'openmaic') return buildOpenClawSkillZip();
  const builtin = await buildBuiltinSkillZip(id);
  if (builtin) return builtin;
  const skill = await findUserSkill(id, ownerId);
  return skill && buildUserSkillZip(skill);
}

export const downloadSkill = served<'downloadSkill'>(
  currentOwner(async ({ caller, params }) => {
    const id = params.id!;
    const zip = await skillZip(id, caller.principal.ownerId);
    if (!zip) return notFound();
    const headers = new Headers({
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${id}-skill.zip"`,
      'cache-control': 'no-store',
      'content-length': String(zip.byteLength),
    });
    return { kind: 'bytes', bytes: zip, headers };
  }),
);

export const deleteSkill = served<'deleteSkill'>(async ({ caller, idempotencyKey, params }) => {
  const id = params.id!;
  if (!id.startsWith('usk_')) return refuse(403, 'FORBIDDEN', 'Built-in skills cannot be deleted.');
  return ownerCommand(
    'skill',
    idempotencyKey,
    () => deleteUserSkillOnce(caller.principal, idempotencyKey, id),
    refusalOf,
  );
});
