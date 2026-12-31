// Private fork entry. The normal Runtime does not import this file.
import { migrateLocal } from './migrate';

async function boot() {
  if (!process.connected || !process.env.OPENMAIC_PROCESS_DIR)
    throw new Error('A manager is required.');
  if (process.argv[2] === 'migrate') {
    const applied = await migrateLocal(process.env.DATABASE_URL!);
    process.send!({ applied }, () => process.exit(0));
    return;
  }
  const { webApp } = await import('@/runtime/web-app');
  const web = await webApp();
  const { registerNode } = await import('@/lib/server/instrumentation-node');
  await registerNode('standalone', true);
  const { startRuntime } = await import('@/runtime/start');
  // Sends its address to the launcher, which then reads the connection file.
  await startRuntime({ ...web, workers: false, localClients: 'required' });
  // Keep the event loop alive through worker shutdown, as in runtime/main.ts.
  setInterval(() => {}, 60000);
}

boot().catch((error) => {
  const reason =
    error?.name === 'LocalMigrationRefusal'
      ? error.message
      : 'Runtime configuration or worker startup failed.';
  if (process.connected) process.send!({ reason }, () => process.exit(1));
  else process.exit(1);
});
