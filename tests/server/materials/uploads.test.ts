/** Uploads in parts and the material commands on PGlite; see `_upload-scenarios.ts`. */
import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, it, vi } from 'vitest';

import { PGlitePool } from '../../persistence/_pglite-pool';
import {
  abandonScenario,
  bootLibraryHarness,
  changedMeanwhileScenario,
  claimScenario,
  expiryScenario,
  failureScenario,
  folderScenario,
  objectStoreScenario,
  partsScenario,
  refusalScenario,
  revisionScenario,
  stoppedWhileAwaitedScenario,
  wrongPartScenario,
  type LibraryHarness,
} from './_upload-scenarios';

describe('material uploads and commands (PGlite)', { timeout: 60_000 }, () => {
  let db: PGlite | undefined;

  async function boot(): Promise<LibraryHarness> {
    const databaseUrl = `postgres://material-uploads-${randomUUID()}`;
    vi.stubEnv('ASSET_S3_BUCKET', '');
    vi.stubEnv('DATABASE_URL', databaseUrl);
    db = new PGlite();
    await db.waitReady;
    return bootLibraryHarness(new PGlitePool(db), databaseUrl);
  }

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db?.close();
    db = undefined;
  });

  it('uploads a file in parts, in any order, and goes on after a break', async () => {
    await partsScenario(await boot());
  });
  it('asks for only the wrong part again', async () => {
    await wrongPartScenario(await boot());
  });
  it('publishes only what it checked, and once, whatever another request does meanwhile', async () => {
    await changedMeanwhileScenario(await boot());
  });
  it('refuses without a trace', async () => {
    await refusalScenario(await boot());
  });
  it('ends an upload that is not completed in time', async () => {
    await expiryScenario(await boot());
  });
  it('gives up an upload with its parts and its place in the quota', async () => {
    await abandonScenario(await boot());
  });
  it('leaves nothing behind when any statement of a command fails', async () => {
    await failureScenario(await boot());
  });
  it('goes on for the account when its owner is claimed during an upload', async () => {
    await claimScenario(await boot());
  });
  it('counts every change a reader sees, and only those', async () => {
    await revisionScenario(await boot());
  });
  it('ends the wait of a run for a material whose processing is stopped', async () => {
    await stoppedWhileAwaitedScenario(await boot());
  });
  it('keeps folders, their numbers and their materials together', async () => {
    await folderScenario(await boot());
  });
  it('uploads to an object store outside the transaction', async () => {
    await objectStoreScenario(await boot());
  });
});
