/** The commands on the course library: `courses` and `folders`. */
import { randomUUID } from 'node:crypto';

import type {
  CourseListItem,
  CourseSnapshot,
  Folder,
  RequestOptions,
  RuntimeClient,
} from '../runtime/contract/generated/sdk';

import { usage, type Command, type Values } from './command';
import type { RuntimeConnection } from './connection';
import { CliError, EXIT } from './errors';
import { plain, shortened } from './output';
import { table } from './text-width';

/** The most the contract answers at once. */
const PAGE_SIZE = 500;

const NAME_COLUMNS = 60;
const FOLDER_COLUMNS = 24;

const counted = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;

/** In the time zone of this machine, as `2026-01-31 09:05`. */
function dateText(milliseconds: number): string {
  const date = new Date(milliseconds);
  const two = (value: number) => String(value).padStart(2, '0');
  const day = [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join('-');
  return `${day} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** An id as the last part of a command to copy. */
const idArgument = (id: string) => `${id.startsWith('-') ? '-- ' : ''}${plain(id)}`;

async function allCourses(connection: RuntimeConnection): Promise<CourseListItem[]> {
  const courses: CourseListItem[] = [];
  let cursor: string | undefined;
  do {
    const page = { limit: PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) };
    const list = await connection.request((client, options) => client.listCourses(page, options));
    courses.push(...list.courses);
    cursor = list.nextCursor;
  } while (cursor !== undefined);
  return courses;
}

const allFolders = async (connection: RuntimeConnection): Promise<Folder[]> =>
  (await connection.request((client, options) => client.listFolders({}, options))).folders;

const readCourse = (connection: RuntimeConnection, id: string): Promise<CourseSnapshot> =>
  connection.request((client, options) => client.getCourseSnapshot({ id }, options));

/** The name of a course's folder; its id, if it is not among `folders`. */
function folderText({ folderId }: CourseListItem, folders: readonly Folder[]): string {
  if (!folderId) return '-';
  return plain(folders.find(({ id }) => id === folderId)?.name ?? folderId);
}

const nameSuffix = ({ owned }: CourseListItem) => (owned ? '' : ' (read-only)');

function coursesText(courses: readonly CourseListItem[], folders: readonly Folder[]): string {
  const rows = courses.map((course) => [
    plain(course.id),
    String(course.sceneCount),
    dateText(course.updatedAt),
    shortened(folderText(course, folders), FOLDER_COLUMNS),
    shortened(course.name, NAME_COLUMNS) + nameSuffix(course),
  ]);
  return table([['ID', 'PAGES', 'CHANGED', 'FOLDER', 'NAME'], ...rows], [1]);
}

function courseText(course: CourseSnapshot, folders: readonly Folder[]): string {
  const { description, scenes } = course;
  const pages = scenes.map(({ title, type }, index) => [
    `${index + 1}.`,
    `${plain(title)} (${plain(type)})`,
  ]);
  return [
    plain(course.name) + nameSuffix(course),
    `ID:          ${plain(course.id)}`,
    ...(description ? [`Description: ${plain(description)}`] : []),
    `Folder:      ${folderText(course, folders)}`,
    `Created:     ${dateText(course.createdAt)}`,
    `Changed:     ${dateText(course.updatedAt)}`,
    `Pages:       ${course.sceneCount}`,
    ...(pages.length ? [table(pages, [0]).replace(/^/gm, '  ')] : []),
  ].join('\n');
}

/** Where `courses move` files the course: a folder's id, or null for none. */
function destination(values: Values): string | null {
  const { folder } = values;
  if ((folder === undefined) === !values['no-folder']) {
    throw usage('Say where to: either --folder <id> or --no-folder');
  }
  if (folder === undefined) return null;
  if (typeof folder !== 'string' || !folder) throw usage('--folder takes the id of a folder');
  return folder;
}

function requiredName(name: string): string {
  if (!name.trim()) throw usage('The name is empty');
  return name;
}

/** Sends one command. However often it has to be sent, its key stays the same. */
function send<Fields extends object, Answer>(
  connection: RuntimeConnection,
  fields: Fields,
  operation: (
    client: RuntimeClient,
    command: Fields & { idempotencyKey: string },
    options: RequestOptions,
  ) => Promise<Answer>,
): Promise<Answer> {
  const command = { ...fields, idempotencyKey: randomUUID() };
  return connection.request((client, options) => operation(client, command, options));
}

const COURSE_COMMANDS: Record<string, Command> = {
  'courses list': {
    async run({ connection, out }) {
      const courses = await allCourses(connection);
      if (out.json) out.result({ courses }, '');
      else if (courses.length) {
        out.result(courses, coursesText(courses, await allFolders(connection)));
        out.notice(counted(courses.length, 'course'));
      } else {
        out.notice('This library has no courses. For whose library it is, see: openmaic --help');
      }
      return EXIT.ok;
    },
  },

  'courses show': {
    arguments: ['<id>'],
    async run({ connection, out }, [id = '']) {
      const course = await readCourse(connection, id);
      const folders = !out.json && course.folderId ? await allFolders(connection) : [];
      out.result(course, courseText(course, folders));
      return EXIT.ok;
    },
  },

  'courses create': {
    arguments: ['<name>'],
    async run({ connection, out }, [text = '']) {
      const name = requiredName(text);
      const receipt = await send(connection, { body: { name } }, (client, command, options) =>
        client.createCourse(command, options),
      );
      out.result(receipt, receipt.resource.id);
      return EXIT.ok;
    },
  },

  'courses rename': {
    arguments: ['<id>', '<name>'],
    async run({ connection, out }, [id = '', text = '']) {
      const name = requiredName(text);
      const receipt = await send(connection, { id, body: { name } }, (client, command, options) =>
        client.renameCourse(command, options),
      );
      out.result(receipt, `Renamed the course ${plain(id)} to: ${plain(name)}`);
      return EXIT.ok;
    },
  },

  'courses move': {
    arguments: ['<id>'],
    options: { folder: { type: 'string' }, 'no-folder': { type: 'boolean' } },
    async run({ connection, out }, [id = ''], values) {
      const folderId = destination(values);
      const fields = { id, body: { folderId } };
      const receipt = await send(connection, fields, (client, command, options) =>
        client.moveCourse(command, options),
      );
      const where = folderId === null ? 'in no folder' : `in the folder ${plain(folderId)}`;
      out.result(receipt, `The course ${plain(id)} is now ${where}`);
      return EXIT.ok;
    },
  },

  'courses delete': {
    arguments: ['<id>'],
    options: { yes: { type: 'boolean' } },
    async run({ connection, out }, [id = ''], values) {
      if (!values.yes) {
        const course = await readCourse(connection, id);
        const text = `${plain(course.name)} (${counted(course.sceneCount, 'page')})`;
        if (!course.owned) {
          throw new CliError(
            EXIT.refused,
            `This course is read-only and cannot be deleted: ${text}`,
          );
        }
        throw new CliError(
          EXIT.usage,
          'Nothing was deleted: a deleted course cannot be restored, so this needs --yes.\n' +
            `  Course:    ${text}\n` +
            `  Delete it: openmaic courses delete --yes ${idArgument(id)}`,
        );
      }
      const receipt = await send(connection, { id }, (client, command, options) =>
        client.deleteCourse(command, options),
      );
      out.result(receipt, `Deleted the course ${plain(id)}`);
      return EXIT.ok;
    },
  },
};

const FOLDER_COMMANDS: Record<string, Command> = {
  'folders list': {
    async run({ connection, out }) {
      const folders = await allFolders(connection);
      if (out.json || folders.length) {
        const rows = folders.map(({ id, name }) => [plain(id), plain(name)]);
        out.result({ folders }, table([['ID', 'NAME'], ...rows]));
      } else {
        out.notice('This library has no folders. For whose library it is, see: openmaic --help');
      }
      return EXIT.ok;
    },
  },

  'folders create': {
    arguments: ['<name>'],
    async run({ connection, out }, [text = '']) {
      const name = requiredName(text);
      const receipt = await send(connection, { body: { name } }, (client, command, options) =>
        client.createFolder(command, options),
      );
      out.result(receipt, receipt.resource.id);
      return EXIT.ok;
    },
  },

  'folders rename': {
    arguments: ['<id>', '<name>'],
    async run({ connection, out }, [id = '', text = '']) {
      const name = requiredName(text);
      const receipt = await send(connection, { id, body: { name } }, (client, command, options) =>
        client.renameFolder(command, options),
      );
      out.result(receipt, `Renamed the folder ${plain(id)} to: ${plain(name)}`);
      return EXIT.ok;
    },
  },

  'folders delete': {
    arguments: ['<id>'],
    async run({ connection, out }, [id = '']) {
      const receipt = await send(connection, { id }, (client, command, options) =>
        client.deleteFolder(command, options),
      );
      out.result(
        receipt,
        `Deleted the folder ${plain(id)}. No course was deleted: those it held are now in no folder`,
      );
      return EXIT.ok;
    },
  },
};

const on = (resource: 'course' | 'folder', commands: Record<string, Command>) =>
  Object.fromEntries(
    Object.entries(commands).map(([name, command]) => [name, { ...command, resource }]),
  );

export const LIBRARY_COMMANDS: Record<string, Command> = {
  ...on('course', COURSE_COMMANDS),
  ...on('folder', FOLDER_COMMANDS),
};
