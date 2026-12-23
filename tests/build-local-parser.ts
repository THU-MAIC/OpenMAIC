/** The suites that parse a PDF or PPTX run the parser process as it is in the source now. */
import { buildLocalParser } from '../scripts/build-local-parser.mjs';

export default async function setup(): Promise<void> {
  await buildLocalParser();
}
