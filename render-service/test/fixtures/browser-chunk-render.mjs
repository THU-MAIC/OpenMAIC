// Loaded into the real chunk worker (`--import`) in place of the producer: it
// starts a "browser" through Puppeteer and never finishes the chunk.
import { registerHooks } from 'node:module';

const producer = `
  import puppeteer from ${JSON.stringify(import.meta.resolve('puppeteer-core'))};
  export async function renderChunk(browserPath, _index, pidPath) {
    process.env.BROWSER_PID_PATH = pidPath;
    await puppeteer.launch({ executablePath: browserPath, timeout: 0 });
  }
`;

registerHooks({
  resolve: (specifier, context, next) =>
    specifier === '@hyperframes/producer/distributed'
      ? { url: `data:text/javascript,${encodeURIComponent(producer)}`, shortCircuit: true }
      : next(specifier, context),
});
