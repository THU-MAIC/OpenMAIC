export async function register(): Promise<void> {
  // Next.js also builds this entry for Edge. Keep Node-only imports inside the branch.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { registerNode } = await import('@/lib/server/instrumentation-node');
    await registerNode();
    const { serveBrowsers } = await import('@/lib/server/web-front');
    await serveBrowsers();
  }
}
