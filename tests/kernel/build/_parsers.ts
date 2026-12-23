/** Built like the Runtime, and run by runtime-build.test.ts: what needs a file or a native package. */
import { readFileSync } from 'node:fs';

import { parsePptxBuffer } from '@/lib/server/agent-runtime/import-pptx';
import { runDocumentImageWorker } from '@/lib/server/material-extraction/document-image-parser';
import { parseWithDeepSeekOCR } from '@/lib/pdf/deepseek-ocr';
import { parsePdfLocally } from '@/lib/document/local-parser/run';
import { closeLoopbackServers, startLoopback } from '../../helpers/loopback-servers';
import { pdfWithImages, textPdf } from '../../helpers/pdf';

async function main() {
  const bytes = readFileSync(
    'packages/@openmaic/importer/test/fixtures/rendering-regression-demo.pptx',
  );
  const slides = await parsePptxBuffer(new Uint8Array(bytes).buffer);

  const rewritten = await runDocumentImageWorker({
    kind: 'rewrite',
    blocks: [{ type: 'markdown', text: '![x](images/fig.png)' }],
    index: { exact: new Map([['images/fig.png', 'img-1']]), byBasename: new Map() },
  });

  // A scan: the service reads the text, the page is drawn and the figure cut out here.
  const { origin } = await startLoopback((_request, response) => {
    const text = '<|ref|>image<|/ref|><|det|>[[100,100,500,500]]<|/det|>\n';
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ pages: [{ index: 0, text: `Scanned page\n${text}` }] }));
  });
  const scan = await parseWithDeepSeekOCR(
    { providerId: 'deepseek-ocr', apiKey: 'test', baseUrl: origin, managed: true },
    pdfWithImages([[{ width: 40, height: 30 }]]),
  );
  await closeLoopbackServers();

  const local = await parsePdfLocally(textPdf(1, 3));
  console.log(
    `RESULT ${JSON.stringify({
      slides: slides.length,
      rewritten: rewritten.text,
      figures: scan.images.map((src) => src.slice(0, 22)),
      local: local.text.length > 0,
    })}`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
