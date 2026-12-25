/** The files of the owner's library: `materials`, and `--file` and `--material` of other commands. */
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type {
  MaterialList,
  MaterialListItem,
  MaterialProcessing,
  MaterialSnapshot,
} from '../runtime/contract/generated/sdk';

import { send, usage, type Command, type Context, type Values } from './command';
import type { RuntimeConnection } from './connection';
import { CliError, EXIT } from './errors';
import { counted, dateText, plain, shortened } from './output';
import { table } from './text-width';

/** The most the contract answers at once. */
const PAGE_SIZE = 100;

const NAME_COLUMNS = 60;

const STATES: Record<MaterialProcessing, string> = {
  idle: 'not processed',
  pending: 'waiting',
  running: 'processing',
  done: 'ready',
  failed: 'failed',
};

const sizeText = (bytes: number) =>
  bytes < 1024 ** 2 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

/** What the user is told about a local file that cannot be read or written. */
const fileProblem = (error: unknown) => new CliError(EXIT.usage, plain((error as Error).message));

const deleteCommand = (id: string) => `openmaic materials delete ${plain(id)} --yes`;

async function allMaterials(connection: RuntimeConnection): Promise<MaterialList> {
  const materials: MaterialListItem[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = { limit: PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) };
    const list = await connection.request((client, options) => client.listMaterials(page, options));
    materials.push(...list.materials);
    cursor = list.nextCursor;
    if (cursor === undefined) return { materials, limits: list.limits };
  }
}

const readMaterial = (connection: RuntimeConnection, id: string): Promise<MaterialSnapshot> =>
  connection.request((client, options) => client.getMaterialSnapshot({ id }, options), 'material');

function materialText(material: MaterialSnapshot): string {
  const { originalName, upload, processing, failure, images } = material;
  return [
    plain(material.name),
    `ID:      ${plain(material.id)}`,
    ...(originalName ? [`File:    ${plain(originalName)}`] : []),
    `Type:    ${plain(material.mimeType)}`,
    `Size:    ${sizeText(material.bytes)}`,
    `Added:   ${dateText(material.createdAt)}`,
    `State:   ${upload ? 'upload not complete' : STATES[processing]}`,
    ...(failure ? [`Problem: ${plain(failure.message)}`] : []),
    ...(images.length ? [`Images:  ${images.length}`] : []),
  ].join('\n');
}

interface LocalFile {
  readonly file: string;
  readonly bytes: number;
}

/** Refuses what cannot be uploaded, before anything is sent. */
async function checkedFile(file: string): Promise<LocalFile> {
  const found = await stat(file).catch((error: unknown) => {
    throw fileProblem(error);
  });
  if (!found.isFile()) throw usage(`This is not a file: ${plain(file)}`);
  if (!found.size) throw usage(`This file is empty: ${plain(file)}`);
  return { file, bytes: found.size };
}

/**
 * Uploads a file and answers with the receipt of its completion. A part whose
 * answer was lost is sent again, so a restart of the runtime only delays it.
 */
async function upload({ connection, out }: Context, { file, bytes }: LocalFile) {
  const name = path.basename(file);
  const registered = await send(
    connection,
    { body: { name, bytes } },
    (client, command, options) => client.registerMaterial(command, options),
    'material',
  );
  const { id } = registered.resource;
  out.notice(`Uploading ${plain(name)} as ${id}`);
  try {
    const { partBytes } = (await readMaterial(connection, id)).upload!;
    const content = await readFile(file).catch((error: unknown) => {
      throw fileProblem(error);
    });
    const count = Math.ceil(bytes / partBytes);
    for (let number = 1; number <= count; number += 1) {
      const body = content.subarray((number - 1) * partBytes, number * partBytes);
      await connection.request(
        (client, options) => client.putMaterialPart({ id, number: String(number), body }, options),
        'material',
      );
      out.notice(`Sent part ${number} of ${count}`);
    }
    return await send(
      connection,
      { id },
      (client, command, options) => client.completeMaterial(command, options),
      'material',
    );
  } catch (error) {
    out.notice(`The upload is not complete. Give it up with: ${deleteCommand(id)}`);
    throw error;
  }
}

export const MATERIAL_OPTIONS = {
  file: { type: 'string', multiple: true },
  material: { type: 'string', multiple: true },
} as const;

/** The most materials the runtime takes at once. */
const MOST_MATERIALS = { course: 5, message: 20 };

/** The most bytes the files and materials of one course may have together. */
const MOST_COURSE_BYTES = 150 * 1024 ** 2;

/**
 * The materials of `--material` and then those of `--file`, which it uploads,
 * as a field of the body that starts a course or sends a message.
 */
export async function materialsOf(
  context: Context,
  values: Values,
  target: keyof typeof MOST_MATERIALS,
): Promise<{ materialIds?: string[] }> {
  const materialIds = [...((values.material ?? []) as string[])];
  const paths = (values.file ?? []) as string[];
  if (materialIds.some((id) => !id.trim())) throw usage('--material takes an id');
  // What would be refused is found before the first file is sent.
  const most = MOST_MATERIALS[target];
  if (materialIds.length + paths.length > most) {
    throw usage(`A ${target} takes at most ${most} files and materials together`);
  }
  const files = await Promise.all(paths.map(checkedFile));
  if (files.length) {
    const chosen = await Promise.all(materialIds.map((id) => readMaterial(context.connection, id)));
    const unfinished = chosen.find(({ upload }) => upload);
    if (unfinished) throw usage(`The upload of ${plain(unfinished.id)} is not complete`);
    const total = [...chosen, ...files].reduce((sum, { bytes }) => sum + bytes, 0);
    if (target === 'course' && total > MOST_COURSE_BYTES) {
      throw usage(
        `The files and materials of a course take at most ${sizeText(MOST_COURSE_BYTES)} together`,
      );
    }
  }
  for (const file of files) materialIds.push((await upload(context, file)).resource.id);
  return materialIds.length ? { materialIds } : {};
}

const COMMANDS: Record<string, Command> = {
  'materials upload': {
    arguments: ['<file>'],
    async run(context, [file = '']) {
      const receipt = await upload(context, await checkedFile(file));
      const { id } = receipt.resource;
      context.out.result(receipt, id);
      context.out.notice(`See whether it is processed with: openmaic materials show ${id}`);
      return EXIT.ok;
    },
  },

  'materials list': {
    async run({ connection, out }) {
      const list = await allMaterials(connection);
      const { materials } = list;
      if (out.json || materials.length) {
        const rows = materials.map((material) => [
          plain(material.id),
          sizeText(material.bytes),
          dateText(material.createdAt),
          STATES[material.processing],
          shortened(material.name, NAME_COLUMNS),
        ]);
        out.result(list, table([['ID', 'SIZE', 'ADDED', 'STATE', 'NAME'], ...rows], [1]));
        if (!out.json) out.notice(counted(materials.length, 'material'));
      } else {
        out.notice('This library has no materials. For whose library it is, see: openmaic --help');
      }
      return EXIT.ok;
    },
  },

  'materials show': {
    arguments: ['<id>'],
    async run({ connection, out }, [id = '']) {
      const material = await readMaterial(connection, id);
      out.result(material, materialText(material));
      return EXIT.ok;
    },
  },

  'materials download': {
    arguments: ['<id>', '<file>'],
    async run({ connection, out }, [id = '', file = '']) {
      const content = await connection.request(async (client, options) =>
        Buffer.from(await (await client.getMaterialContent({ id }, options)).arrayBuffer()),
      );
      // Never over a file that is there.
      await writeFile(file, content, { flag: 'wx' }).catch((error: unknown) => {
        throw fileProblem(error);
      });
      out.result({ id, file, bytes: content.byteLength }, `Saved ${plain(id)} as ${plain(file)}`);
      return EXIT.ok;
    },
  },

  'materials rename': {
    arguments: ['<id>', '<name>'],
    async run({ connection, out }, [id = '', name = '']) {
      if (!name.trim()) throw usage('The name is empty');
      const receipt = await send(connection, { id, body: { name } }, (client, command, options) =>
        client.renameMaterial(command, options),
      );
      out.result(receipt, `Renamed the material ${plain(id)} to: ${plain(name)}`);
      return EXIT.ok;
    },
  },

  'materials retry': {
    arguments: ['<id>'],
    async run({ connection, out }, [id = '']) {
      const receipt = await send(connection, { id }, (client, command, options) =>
        client.processMaterial(command, options),
      );
      out.result(receipt, `Processing the material ${plain(id)}`);
      return EXIT.ok;
    },
  },

  'materials stop': {
    arguments: ['<id>'],
    async run({ connection, out }, [id = '']) {
      const receipt = await send(connection, { id }, (client, command, options) =>
        client.stopMaterialProcessing(command, options),
      );
      out.result(receipt, `Stopped processing the material ${plain(id)}`);
      return EXIT.ok;
    },
  },

  'materials delete': {
    arguments: ['<id>'],
    options: { yes: { type: 'boolean' } },
    async run({ connection, out }, [id = ''], values) {
      if (!values.yes) {
        const material = await readMaterial(connection, id);
        throw new CliError(
          EXIT.usage,
          'Nothing was deleted: a deleted material cannot be restored, so this needs --yes.\n' +
            `  Material:  ${plain(material.name)} (${sizeText(material.bytes)})\n` +
            `  Delete it: ${deleteCommand(id)}`,
        );
      }
      const receipt = await send(connection, { id }, (client, command, options) =>
        client.deleteMaterial(command, options),
      );
      out.result(receipt, `Deleted the material ${plain(id)}`);
      return EXIT.ok;
    },
  },
};

export const MATERIAL_COMMANDS: Record<string, Command> = Object.fromEntries(
  Object.entries(COMMANDS).map(([name, command]) => [name, { ...command, resource: 'material' }]),
);
