import { registerNode } from '../instrumentation-node';

void registerNode('standalone').then(() => {
  // The schedules unref their timers because Next normally owns the event loop.
  setInterval(() => {}, 60_000);
});
