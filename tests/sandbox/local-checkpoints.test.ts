import { createHash } from 'node:crypto';
import fs from 'node:fs';
import * as promises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkpointFailure } from '@/lib/server/sandbox/checkpoint-errors';
import { openLocalCheckpoints } from '@/lib/server/sandbox/local-checkpoints';

vi.mock('server-only', () => ({}));

// Windows has no mode bits, and a link to a file needs a privilege there.
const onWindows = process.platform === 'win32';
const posix = it.skipIf(onWindows);

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
}));

type Hash = `sha256-${string}` & Parameters<Awaited<ReturnType<typeof namespace>>['read']>[0];
const key = (text: string) =>
  `sha256-${createHash('sha256').update(text).digest('hex')}` as unknown as Hash;
let base: string;
let root: string;
const directory = () => join(root, 'v1/one');
const namespace = async (prefix = 'v1/one/') =>
  (await openLocalCheckpoints(root)).withPrefix!(prefix);
const put = async (text: string, prefix?: string) =>
  (await namespace(prefix)).write(key(text), Buffer.from(text));
const reason = (operation: Promise<unknown>) =>
  operation.then(
    () => 'succeeded',
    (error) => checkpointFailure(error).reason,
  );

beforeEach(() => {
  // `native` also expands a short name such as C:\Users\RUNNER~1.
  base = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'checkpoints-')));
  root = join(base, 'checkpoints');
  fs.mkdirSync(root, { mode: 0o700 });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true });
});

it('publishes private files in isolated namespaces and removes empty ones', async () => {
  const [one, two] = [await namespace(), await namespace('v1/two/')];
  expect(one.writesOutsideRegistryDatabase).toBe(true);
  expect(await one.read(key('text'))).toBeNull();
  await put('text');
  await put('text');
  expect(Buffer.from((await one.read(key('text')))!).toString()).toBe('text');
  expect(await two.read(key('text'))).toBeNull();
  await two.delete(key('text'));
  expect(fs.readdirSync(directory())).toEqual([key('text')]);
  if (!onWindows) {
    expect(fs.statSync(join(directory(), key('text'))).mode & 0o777).toBe(0o600);
    expect(fs.statSync(directory()).mode & 0o777).toBe(0o700);
  }
  await one.delete(key('text'));
  await one.delete(key('text'));
  expect(fs.existsSync(directory())).toBe(false);
});

it('refuses paths outside its namespace and bytes that do not match their key', async () => {
  const store = await openLocalCheckpoints(root);
  for (const prefix of ['', '/', '../', 'a/../', '/a/', 'a', 'a//', '.hidden/', 'a\0/'])
    expect(() => store.withPrefix!(prefix), prefix).toThrow('namespace');
  fs.writeFileSync(join(base, 'outside'), 'outside');
  const one = store.withPrefix!('v1/one/');
  await put('text');
  for (const bad of ['../../../outside', 'sha256-../../outside', key('text') + '/x']) {
    await expect(one.read(bad as Hash)).rejects.toThrow();
    await expect(one.delete(bad as Hash)).rejects.toThrow();
    await expect(one.write(bad as Hash, Buffer.from('x'))).rejects.toThrow();
  }
  await expect(one.write(key('text'), Buffer.from('other'))).rejects.toThrow();
  await expect(store.read(key('text'))).rejects.toThrow();
  expect(fs.readFileSync(join(base, 'outside'), 'utf8')).toBe('outside');
});

it('refuses a linked file or directory', async () => {
  await put('text');
  const file = join(directory(), key('text'));
  const elsewhere = join(base, 'elsewhere');
  fs.renameSync(file, elsewhere);
  fs.linkSync(elsewhere, file);
  expect(await reason((await namespace()).read(key('text')))).toBe('storage-permission');
  fs.unlinkSync(file);
  fs.rmdirSync(directory());
  fs.mkdirSync(join(base, 'target'), { mode: 0o700 });
  fs.symlinkSync(join(base, 'target'), directory(), 'junction');
  expect(await reason(put('text'))).toBe('storage-permission');
  expect(fs.readdirSync(join(base, 'target'))).toEqual([]);
});

posix('refuses a symbolic link and directories other users can enter', async () => {
  await put('text');
  const file = join(directory(), key('text'));
  const elsewhere = join(base, 'elsewhere');
  fs.renameSync(file, elsewhere);
  fs.symlinkSync(elsewhere, file);
  expect(await reason((await namespace()).read(key('text')))).toBe('storage-permission');
  fs.chmodSync(dirname(directory()), 0o755);
  expect(await reason(put('text'))).toBe('storage-permission');
  fs.chmodSync(root, 0o755);
  expect(await reason(openLocalCheckpoints(root))).toBe('storage-permission');
});

it('publishes nothing on failure, and leaves a partial file only for collection', async () => {
  await put('kept');
  vi.spyOn(promises, 'rename').mockRejectedValueOnce(
    Object.assign(new Error(root), { code: 'EIO' }),
  );
  await expect(put('text')).rejects.toThrow(/^Local checkpoint storage failed\.$/);
  expect(fs.readdirSync(directory())).toEqual([key('kept')]);
  const store = await namespace();
  await expect(
    store.write(key('text'), Buffer.from('text'), { signal: AbortSignal.abort() }),
  ).rejects.toThrow('abort');
  const full = { ...(await promises.statfs(root)), bavail: 1 };
  vi.spyOn(promises, 'statfs').mockResolvedValueOnce(full);
  expect(await reason(put('text'))).toBe('storage-quota');
  expect(fs.readdirSync(directory())).toEqual([key('kept')]);
  fs.writeFileSync(join(directory(), key('text') + '.partial'), 'te', { mode: 0o600 });
  expect(await store.read(key('text'))).toBeNull();
  await store.delete(key('text'));
  expect(fs.readdirSync(directory())).toEqual([key('kept')]);
});
