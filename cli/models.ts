/** The commands on the model settings: which provider and model does what. */
import type {
  CheckProviderBody,
  ConfiguredProvider,
  ModelSettings,
  ModelSlot,
} from '../runtime/contract/generated/sdk';

import { send, usage, type Command } from './command';
import type { RuntimeConnection } from './connection';
import { CliError, EXIT } from './errors';
import { plain } from './output';
import { LIST_COMMAND } from './refusals';
import { table } from './text-width';

/** A model that thinks, or an address that does not answer, takes its time. */
const CHECK_TIMEOUT_MS = 5 * 60_000;

/** What a provider can be tested for, the first it offers unless told otherwise. */
const CHECKS = ['chat', 'image', 'video', 'document'] as const;

const readSettings = (connection: RuntimeConnection): Promise<ModelSettings> =>
  connection.request((client, options) => client.getModelSettings({}, options));

function keyText({ source, key }: ConfiguredProvider): string {
  if (source === 'deployment') return 'set by the deployment';
  if (key?.unreadable) return 'unreadable, set it again';
  return key?.set ? `set (${plain(key.mask)})` : 'none';
}

function slotText({ effective, source }: ModelSlot): string {
  const from = source.kind === 'inherited' ? ` (as ${plain(source.from)})` : '';
  switch (effective.status) {
    case 'assigned':
      return plain([effective.providerId, effective.modelId].filter(Boolean).join(':')) + from;
    case 'disabled':
      return `off${from}`;
    case 'invalid':
      return `invalid: ${plain(effective.message)}`;
    default:
      return '-';
  }
}

function settingsText({ providers, slots }: ModelSettings): string {
  const services = providers.map((provider) => [
    plain(provider.id),
    plain(provider.presetName),
    Object.keys(provider.capabilities).map(plain).join(', ') || '-',
    keyText(provider),
  ]);
  const uses = slots.map((slot) => [
    plain(slot.slot),
    slotText(slot),
    slot.locked ? 'locked by the deployment' : '',
  ]);
  return [
    services.length
      ? table([['PROVIDER', 'SERVICE', 'OFFERS', 'KEY'], ...services], [])
      : 'No provider is configured.',
    table([['SLOT', 'MODEL', ''], ...uses], []),
  ].join('\n\n');
}

/** What to test of a provider: a language model it is used with, or else its first. */
function checkOf({ providers, slots }: ModelSettings, id: string, model?: string) {
  const provider = providers.find((entry) => entry.id === id);
  if (!provider) {
    throw new CliError(
      EXIT.refused,
      `There is no provider ${plain(id)}.\nSee the ids with: ${LIST_COMMAND['model-setting']}`,
    );
  }
  const capability = CHECKS.find((name) => Object.hasOwn(provider.capabilities, name));
  if (!capability) {
    throw new CliError(EXIT.refused, `${plain(id)} offers nothing that can be tested here.`);
  }
  const used = slots.flatMap(({ capability: wanted, effective }) =>
    wanted === capability && effective.status === 'assigned' && effective.providerId === id
      ? (effective.modelId ?? [])
      : [],
  );
  const tested = model ?? used[0] ?? provider.capabilities[capability]!.models[0]?.id;
  if (capability === 'chat' && !tested) throw usage('Say which model to test: --model <id>');
  return { capability, ...(tested ? { model: tested } : {}) } satisfies CheckProviderBody;
}

const MODEL_COMMANDS_OF: Record<string, Command> = {
  'models list': {
    async run({ connection, out }) {
      const settings = await readSettings(connection);
      out.result(settings, settingsText(settings));
      return EXIT.ok;
    },
  },

  'models set': {
    arguments: ['<slot>', '<provider:model|off>'],
    async run({ connection, out }, [slot = '', value = '']) {
      if (!slot.trim() || !value.trim()) throw usage('Name a slot, and a model or "off"');
      const { seq: expectedSeq } = await readSettings(connection);
      const set = { [slot]: value === 'off' ? null : value };
      const body = { expectedSeq, change: { kind: 'slots' as const, set } };
      const receipt = await send(connection, { body }, (client, command, options) =>
        client.updateModelSettings(command, options),
      );
      out.result(
        receipt,
        value === 'off' ? `Turned ${plain(slot)} off` : `${plain(slot)} now uses ${plain(value)}`,
      );
      return EXIT.ok;
    },
  },

  'models test': {
    arguments: ['<provider>'],
    options: { model: { type: 'string' } },
    async run({ connection, out }, [id = ''], { model }) {
      const body = checkOf(await readSettings(connection), id, model as string | undefined);
      const what = [plain(id), plain(body.model)].filter(Boolean).join(':');
      out.notice(`Testing ${what} (${body.capability})...`);
      const answer = await connection.request(
        (client, options) => client.checkProvider({ id, body }, options),
        undefined,
        CHECK_TIMEOUT_MS,
      );
      out.result(answer, plain(answer.message));
      return EXIT.ok;
    },
  },
};

export const MODEL_COMMANDS: Record<string, Command> = Object.fromEntries(
  Object.entries(MODEL_COMMANDS_OF).map(([name, command]) => [
    name,
    { ...command, resource: 'model-setting' as const },
  ]),
);
