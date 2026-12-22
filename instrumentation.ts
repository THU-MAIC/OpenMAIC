export async function register(): Promise<void> {
  // Next.js also builds this entry for Edge. Keep Node-only imports inside the branch.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { registerNode } = await import('@/lib/server/instrumentation-node');
    await registerNode();
    if (process.env.OPENMAIC_RUNTIME_MODE?.trim() === 'external') return;
    // Transitional, see runtime/embedded.ts.
    const { startEmbeddedRuntime } = await import('@/runtime/embedded');
    try {
      await startEmbeddedRuntime();
    } catch (error) {
      const { exitOnBootFailure } = await import('@/lib/server/boot-failure');
      await exitOnBootFailure(error);
      throw error;
    }
  }
}
