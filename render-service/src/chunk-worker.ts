import { renderChunk } from '@hyperframes/producer/distributed';

interface ChunkMessage {
  planDir: string;
  chunkIndex: number;
  outputPath: string;
}

// Every way out is `process.exit`: Puppeteer then kills the browser, which is
// in a process group of its own and would outlive this process otherwise.
process.on('message', async (message: ChunkMessage | { type: 'cancel' }) => {
  if ('type' in message) process.exit(1);
  try {
    const result = await renderChunk(message.planDir, message.chunkIndex, message.outputPath);
    process.send?.({ ok: true, result });
    process.disconnect?.();
    process.exit(0);
  } catch (error) {
    const failure = { ok: false, error: error instanceof Error ? error.message : String(error) };
    process.send?.(failure, () => process.exit(1));
  }
});
