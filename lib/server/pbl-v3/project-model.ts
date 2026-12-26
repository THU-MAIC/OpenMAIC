import 'server-only';

import { SandboxError } from '@/lib/sandbox/errors';
import { callProjectModel, getProjectModelProvider, issueProjectModel } from '../project-model';
import { learningWorkspaceId } from '../sandbox/managed-workspace';
import type { SandboxService } from '../sandbox/service';
import type { Study } from './store';

export function projectEnvironment(
  service: Pick<SandboxService, 'get' | 'create' | 'reconcile'>,
  study: Pick<Study, 'id' | 'owner_id' | 'stage_id'>,
  model?: boolean,
) {
  const provider = model && getProjectModelProvider();
  const context = (environmentId: string) => ({
    studyId: study.id,
    ownerId: study.owner_id,
    stageId: study.stage_id,
    environmentId,
  });
  async function verify(id: string) {
    if (provider) await callProjectModel(() => provider.verify(context(id)));
  }
  async function prepare(id: string) {
    const workspace = learningWorkspaceId(study.id);
    if (!provider) {
      const env = await service.create(id, workspace);
      return service.reconcile(env.id);
    }
    // A lost acknowledgement may have left a live sandbox with its original
    // variables. Never issue a replacement token for a reserved allocation.
    const existing = await service.get(id).catch((error) => {
      if (error instanceof SandboxError && error.code === 'SANDBOX_NOT_FOUND') return null;
      throw error;
    });
    if (existing) {
      const env = await service.reconcile(id);
      if (env.state === 'running') await verify(id);
      return env;
    }
    const launch = await issueProjectModel(provider, context(id));
    const env = await service.create(id, workspace, 'code', launch);
    return service.reconcile(env.id);
  }
  return { prepare, verify };
}
