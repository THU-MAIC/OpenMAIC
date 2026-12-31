/** What the health endpoints of the web server and of the Runtime answer. */
import { resolveServerGenerationCapabilities } from '@/lib/server/generation-capabilities';
import { getParallelSceneConcurrency } from '@/lib/server/provider-config';

const version = process.env.npm_package_version || '0.1.0';
const DATABASE_TIMEOUT_MS = 3_000;

/** `GET /api/health`: the process answers, and what it offers. */
export async function healthReport() {
  return {
    status: 'ok',
    version,
    accessCodeConfigured: Boolean(process.env.ACCESS_CODE),
    capabilities: await resolveServerGenerationCapabilities(),
    // How many scenes the browser may generate at once (PARALLEL_SCENE_CONCURRENCY).
    generation: { parallelSceneConcurrency: getParallelSceneConcurrency() },
  };
}

/** `GET /api/health/ready`: whether the database answers. */
export async function isDatabaseReady(): Promise<boolean> {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const query = import('@/lib/persistence/server-provider')
      .then(({ getServerPersistenceProvider }) => getServerPersistenceProvider(connectionString))
      .then(({ pool }) => pool.query('SELECT 1'))
      .then(() => true);
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), DATABASE_TIMEOUT_MS);
    });
    return await Promise.race([query, timeout]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
