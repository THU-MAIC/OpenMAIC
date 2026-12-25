import { learningReport, requestLearningReport } from '@/lib/server/pbl-v3/report';
import { authorizeStudy } from '@/lib/server/pbl-v3/study-access';
import { json, type HandlerTable } from '@/runtime/server/handler';

import { ownerCommand } from './owner-command';
import { pblRead, pblRefusal } from './pbl-studies';

export const pblReportHandlers = {
  getPblReport: pblRead<'getPblReport'>(async ({ caller, params }) => {
    const id = params.id!;
    await authorizeStudy(caller.principal, id);
    return json(200, await learningReport(caller.principal, id));
  }),
  requestPblReport: async ({ caller, params, idempotencyKey: key, signal }) =>
    ownerCommand(
      'pbl_study',
      key,
      async () => (await requestLearningReport(caller.principal, params.id!, key, signal)).receipt,
      pblRefusal,
    ),
} satisfies HandlerTable;
