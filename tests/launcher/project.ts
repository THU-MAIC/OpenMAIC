/**
 * One application process of a coding project, against a managed local instance.
 * The provider is a stand-in that keeps files as JSON. It never runs a command.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';
import { startOrchestration } from '@/lib/pbl/v3/domain/orchestration/transition';
import type { OwnerPrincipal } from '@/lib/server/identity/types';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { commandStudy, learningView } from '@/lib/server/pbl-v3/runtime';
import { LearningStore } from '@/lib/server/pbl-v3/store';
import { E2BCompatibleSandboxProvider } from '@/lib/server/sandbox/providers/e2b-compatible';

const [phase, appData, workspaces, savedStudy] = process.argv.slice(2);
(globalThis as Record<symbol, unknown>)[Symbol.for('openmaic.local.data')] = appData;

const file = (id: string) => join(workspaces, id + '.json');
const load = (id: string): Record<string, string> => JSON.parse(fs.readFileSync(file(id), 'utf8'));
const store = (id: string, files: Record<string, string>) =>
  fs.writeFileSync(file(id), JSON.stringify(files));
const relative = (path: string) => path.replace('/home/user/project/', '');
const found = (id: string) => (fs.existsSync(file(id)) ? { id, state: 'running' } : null);

Object.assign(E2BCompatibleSandboxProvider.prototype, {
  create: async (id: string) => {
    store(id, {});
    return found(id);
  },
  find: async (id: string) => [found(id)].filter(Boolean),
  inspect: async (id: string) => found(id),
  renew: async () => {},
  destroy: async (id: string) => fs.rmSync(file(id), { force: true }),
  initializeWorkspace: async () => {},
  listWorkspace: async (id: string) =>
    Object.entries(load(id)).map(([path, text]) => ({ path, kind: 'file', size: text.length })),
  readText: async (id: string, _operation: string, path: string) => load(id)[relative(path)],
  readTexts: async (id: string, _operation: string, paths: string[]) =>
    Object.fromEntries(paths.map((path) => [path, load(id)[relative(path)]])),
  writeText: async (id: string, _operation: string, path: string, text: string) =>
    store(id, { ...load(id), [relative(path)]: text }),
  async *exportWorkspace(id: string) {
    yield fs.readFileSync(file(id));
  },
  importWorkspace: async (id: string, _operation: string, source: AsyncIterable<Uint8Array>) => {
    const chunks = [];
    for await (const chunk of source) chunks.push(chunk);
    fs.writeFileSync(file(id), Buffer.concat(chunks));
  },
});

const learner: OwnerPrincipal = {
  ownerId: 'local',
  kind: 'user',
  assurance: 'verified',
  roles: new Set(),
};

async function main() {
  const studies = await LearningStore.open();
  const project = installedProject({ id: 'greeting-python', version: '1.0.0' });
  const id =
    savedStudy ??
    (
      await studies.create(
        {
          ownerId: learner.ownerId,
          stageId: randomUUID(),
          sceneId: 'scene',
          projectId: project.ref.id,
          version: project.ref.version,
        },
        startOrchestration(project.definition),
      )
    ).id;
  const send = async (type: 'prepare' | 'checkpoint') => {
    const { revision } = await studies.get(id, learner.ownerId);
    await commandStudy(learner, id, { id: randomUUID(), revision, type });
    return (await studies.get(id, learner.ownerId)).environment_id!;
  };
  const edit = (environment: string, plan: string) =>
    store(environment, { ...load(environment), 'PLAN.md': plan });

  if (phase === 'save') {
    edit(await send('prepare'), 'Saved plan');
    await send('checkpoint');
    process.send!({ id });
  } else if (phase === 'interrupt') {
    edit(await send('prepare'), 'Unsaved plan');
    // Stop between the bytes reaching the file and its publication, as a power cut would.
    const handle = await open(file((await studies.get(id, learner.ownerId)).environment_id!));
    Object.getPrototypeOf(handle).sync = async function (this: typeof handle) {
      if (!(await this.stat()).isFile()) return;
      process.send!({ writing: true });
      await new Promise(() => setInterval(() => {}, 1000));
    };
    await handle.close();
    await send('checkpoint');
  } else {
    // The sandbox did not survive. The learner only opens the project again.
    const before = await studies.get(id, learner.ownerId);
    await learningView(learner, id);
    const environment = await send('prepare');
    const { recovery } = await learningView(learner, id);
    process.send!({
      id,
      replaced: environment !== before.environment_id,
      plan: load(environment)['PLAN.md'],
      revision: recovery?.checkpointRevision,
      foreign: await commandStudy({ ...learner, ownerId: 'other' }, id, {
        id: randomUUID(),
        revision: 1,
        type: 'prepare',
      }).catch((error) => error.code),
    });
  }
  await (await getServerPersistenceProvider(process.env.DATABASE_URL!)).pool.end();
}

main()
  .catch((error) => process.send!({ error: String(error?.stack ?? error) }))
  .finally(() => process.disconnect());
