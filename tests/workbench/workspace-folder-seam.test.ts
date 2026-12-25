import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  workspaceFolderAdapter,
  workspaceFoldersAvailable,
} from '@/components/workbench/workspace/workspace-folder-seam';
import type { FolderNameError } from '@/lib/utils/folder-name-validation';

const receipt = () =>
  Response.json(
    {
      idempotencyKey: 'key',
      duplicate: false,
      resource: { type: 'folder', id: 'folder/one' },
      seq: 1,
    },
    { status: 202 },
  );

describe('workspace folder adapter', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the folder control and its actions available together', () => {
    expect(workspaceFoldersAvailable()).toBe(true);
    expect(workspaceFolderAdapter).toBeTruthy();
  });

  it('creates, renames, and removes folders through the Runtime', async () => {
    const fetchMock = vi.fn(async () => receipt());
    vi.stubGlobal('fetch', fetchMock);

    await workspaceFolderAdapter.create('References');
    await workspaceFolderAdapter.rename('folder/one', 'Reading');
    await workspaceFolderAdapter.removeKeepingCourses('folder/one');

    const command = (body: object) =>
      expect.objectContaining({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': expect.stringMatching(/\S/),
        },
        body: JSON.stringify(body),
      });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/v1/folders',
      command({ name: 'References' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/v1/folders/folder%2Fone/rename',
      command({ name: 'Reading' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/api/v1/folders/folder%2Fone/delete',
      command({}),
    );
  });

  it.each([
    ['FOLDER_NAME_DUPLICATE', 'duplicate'],
    ['FOLDER_NAME_TOO_LONG', 'tooLong'],
    ['FOLDER_NAME_EMPTY', 'empty'],
    ['FOLDER_LIMIT_REACHED', 'limit'],
  ] as const)('maps %s onto the rail error kind %s', async (code, kind) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code, message: 'refused' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    await expect(workspaceFolderAdapter.create('name')).rejects.toMatchObject({
      kind,
      message: 'refused',
    } satisfies Partial<FolderNameError>);
  });
});
