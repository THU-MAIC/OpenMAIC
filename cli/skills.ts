/** The skills of the agent: `skills`. */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import type { SkillListItem } from '../runtime/contract/generated/sdk';

import { send, usage, type Command } from './command';
import type { RuntimeConnection } from './connection';
import { CliError, EXIT } from './errors';
import { plain, shortened } from './output';
import { LIST_COMMAND } from './refusals';
import { table } from './text-width';

const DESCRIPTION_COLUMNS = 60;

/** The most the contract takes. */
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILE_NAME_LENGTH = 255;

/** The one file of a skill that the runtime keeps. */
const SKILL_FILE = 'SKILL.md';

/** What the user is told about a local file that cannot be read. */
const fileProblem = (error: unknown) => new CliError(EXIT.usage, plain((error as Error).message));

const allSkills = async (connection: RuntimeConnection): Promise<SkillListItem[]> =>
  (await connection.request((client, options) => client.listSkills({}, options))).skills;

function skillsText(skills: readonly SkillListItem[]): string {
  const rows = skills.map(({ id, name, source, description }) => [
    plain(id),
    plain(name),
    source === 'user' ? 'you' : 'OpenMAIC',
    shortened(description, DESCRIPTION_COLUMNS),
  ]);
  return table([['ID', 'NAME', 'FROM', 'DESCRIPTION'], ...rows]);
}

/** The packed skill, or the SKILL.md of a folder, as the contract takes it. */
async function skillFile(source: string): Promise<{ fileName: string; content: string }> {
  try {
    let file = source;
    let found = await stat(file);
    if (found.isDirectory()) {
      file = path.join(source, SKILL_FILE);
      found = await stat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        throw usage(`This folder has no ${SKILL_FILE}: ${plain(source)}`);
      });
    }
    if (!found.isFile()) throw usage(`This is not a file: ${plain(file)}`);
    if (!found.size) throw usage(`This file is empty: ${plain(file)}`);
    if (found.size > MAX_FILE_BYTES) {
      throw usage(`A skill may take 1 MB, and this file is larger: ${plain(file)}`);
    }
    return {
      // Its end says whether it is a zip.
      fileName: path.basename(file).slice(-MAX_FILE_NAME_LENGTH),
      content: (await readFile(file)).toString('base64'),
    };
  } catch (error) {
    throw error instanceof CliError ? error : fileProblem(error);
  }
}

/** The owner's skill of this name, which may be written with its slash. */
async function ownSkill(connection: RuntimeConnection, name: string): Promise<SkillListItem> {
  const wanted = name.replace(/^\//, '').toLowerCase();
  const named = (await allSkills(connection)).filter((skill) => skill.name === wanted);
  const own = named.find(({ source }) => source === 'user');
  if (own) return own;
  throw new CliError(
    EXIT.refused,
    named.length
      ? `This skill comes with OpenMAIC and cannot be removed: ${plain(name)}`
      : `There is no such skill: ${plain(name)}\nSee the names with: ${LIST_COMMAND.skill}`,
  );
}

const COMMANDS: Record<string, Omit<Command, 'resource'>> = {
  'skills list': {
    async run({ connection, out }) {
      const skills = await allSkills(connection);
      if (out.json || skills.length) out.result({ skills }, skillsText(skills));
      else out.notice('This runtime has no skills.');
      return EXIT.ok;
    },
  },

  'skills add': {
    arguments: ['<folder or zip>'],
    async run({ connection, out }, [source = '']) {
      const body = await skillFile(source);
      const receipt = await send(connection, { body }, (client, command, options) =>
        client.addSkill(command, options),
      );
      out.result(receipt, receipt.resource.id);
      return EXIT.ok;
    },
  },

  'skills remove': {
    arguments: ['<name>'],
    async run({ connection, out }, [name = '']) {
      const { id, name: removed } = await ownSkill(connection, name);
      const receipt = await send(connection, { id }, (client, command, options) =>
        client.deleteSkill(command, options),
      );
      out.result(receipt, `Removed the skill ${plain(removed)}`);
      return EXIT.ok;
    },
  },
};

export const SKILL_COMMANDS: Record<string, Command> = Object.fromEntries(
  Object.entries(COMMANDS).map(([name, command]) => [name, { ...command, resource: 'skill' }]),
);
