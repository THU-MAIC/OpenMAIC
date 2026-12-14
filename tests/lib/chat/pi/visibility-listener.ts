// Run the query in a separate process so a local Map lookup cannot pass the test.
import { queryWhiteboardVisibility } from '@/lib/chat/pi/whiteboard-visibility';
import {
  startAgentEventNotifyBus,
  stopAgentEventNotifyBus,
} from '@/lib/server/agent-runtime/event-notify-bus';

async function run() {
  await startAgentEventNotifyBus().connecting;
  for (let i = 0; i < 2; i++) {
    const value = await queryWhiteboardVisibility({
      stageId: 'stage-1',
      learnerKey: 'anon:66666666-6666-4666-8666-666666666666',
      timeoutMs: 1500,
      dispatch: async (queryId) => {
        process.send!({ queryId });
      },
    });
    process.send!({ value });
  }
}
run().finally(stopAgentEventNotifyBus);
