import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/v1/[...path]/route';
import { startOrchestration } from '@/lib/pbl/v3/domain/orchestration/transition';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { packageBuiltin } from '@/lib/server/pbl-v3/project-package';
import { LearningStore } from '@/lib/server/pbl-v3/store';
import { configurePersistenceHooks } from '@/lib/server/persistence-hooks';
import { resetPersistenceHooksForTests } from '@/lib/server/persistence-hooks/registry';
import { setEmbeddedEndpoint } from '@/lib/server/runtime-forward/endpoint';
import { SandboxService } from '@/lib/server/sandbox/service';

import { bootKernel, SERVICE_KEY, type Kernel } from './_kernel';

describe.skipIf(!process.env.PG_CONTRACT_URL)(
  'project resources and signals over the Runtime API',
  () => {
    const owner = 'project-owner';
    const project = installedProject({ id: 'greeting-python', version: '1.0.0' });
    let kernel: Kernel;
    beforeAll(async () => {
      kernel = await bootKernel('kernel_pbl_extras');
    }, 30_000);
    afterAll(async () => kernel?.close());
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      setEmbeddedEndpoint(undefined);
      resetPersistenceHooksForTests();
    });

    it('keeps materials available when project studies are disabled', async () => {
      vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
      expect((await kernel.local.getCapabilities()).features).toEqual(
        expect.arrayContaining(['sessions', 'pbl-studies', 'materials']),
      );
      vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'false');
      const { features } = await kernel.local.getCapabilities();
      expect(features).toContain('materials');
      expect(features).not.toContain('sessions');
      expect(features).not.toContain('pbl-studies');
    });

    it('forwards host headers to upload admission without browser or Runtime credentials', async () => {
      vi.stubEnv('OWNER_SINGLE_USER', 'true');
      vi.stubEnv('OWNER_SINGLE_USER_ID', owner);
      setEmbeddedEndpoint({ url: kernel.connection.url, serviceKey: SERVICE_KEY });
      const bundle = packageBuiltin(project);
      const { id, version, checksum: packageId } = bundle.entry;
      const gate = vi.fn().mockResolvedValue(new Response('Refused', { status: 403 }));
      resetPersistenceHooksForTests();
      configurePersistenceHooks({ name: 'test', beforeAssetAllocate: gate });
      const response = await POST(
        new Request('http://localhost/api/v1/pbl-studies/packages/install', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-openmaic-sandbox': '1',
            'idempotency-key': randomUUID(),
            'x-host-tenant': 'school',
            authorization: 'Bearer browser-token',
            cookie: 'private=value',
            'x-openmaic-principal': 'forged',
            'x-openmaic-key-scope': 'resource',
          },
          body: JSON.stringify({ projects: [bundle], refs: [{ id, version, packageId }] }),
        }),
      );
      expect(response.status).toBe(403);
      expect(gate).toHaveBeenCalledOnce();
      const [principal, request] = gate.mock.calls[0]!;
      expect(principal.ownerId).toBe(owner);
      expect(request.headers.get('x-host-tenant')).toBe('school');
      for (const name of [
        'cookie',
        'authorization',
        'x-openmaic-principal',
        'x-openmaic-key-scope',
      ])
        expect(request.headers.has(name)).toBe(false);
    });

    it('honors the upload gate and round-trips only the owner’s pins without starting a sandbox', async () => {
      const sandbox = vi.spyOn(SandboxService, 'forOwner');
      const client = kernel.as(owner);
      const bundle = packageBuiltin(project);
      const ref = {
        id: bundle.entry.id,
        version: bundle.entry.version,
        packageId: bundle.entry.checksum,
      };
      const input = {
        idempotencyKey: randomUUID(),
        body: { projects: [bundle], refs: [ref, ref] },
      };
      resetPersistenceHooksForTests();
      const gate = vi
        .fn()
        .mockResolvedValueOnce(new Response('Not allowed', { status: 403 }))
        .mockResolvedValue(undefined);
      configurePersistenceHooks({ name: 'test', beforeAssetAllocate: gate });
      const bad = { ...input, body: { ...input.body, refs: [{ ...ref, id: 'other' }] } };
      await expect(client.installPblPackages(bad)).rejects.toMatchObject({ status: 400 });
      expect(gate).not.toHaveBeenCalled();
      await expect(client.installPblPackages(input)).rejects.toMatchObject({ status: 403 });
      const first = await client.installPblPackages(input);
      expect(first).toMatchObject({
        duplicate: false,
        resource: { type: 'pbl_package' },
        result: { references: [{ checksum: ref.packageId }] },
      });
      const installed = first.result!.references[0]!;
      expect(installed.assetId).toBeTruthy();
      expect(await client.installPblPackages(input)).toMatchObject({
        duplicate: true,
        resource: first.resource,
      });
      expect(gate).toHaveBeenCalledTimes(2);
      expect(gate.mock.calls[1]![1].headers.has('authorization')).toBe(false);
      await expect(client.installPblPackages(bad)).rejects.toMatchObject({
        status: 409,
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      const courseId = 'imported';
      const documents = await getOwnerScopedDocumentStore(owner);
      await documents.createDocument({
        stage: { id: courseId, name: 'Imported', createdAt: 1, updatedAt: 1 },
        scenes: [
          {
            id: 'scene',
            stageId: courseId,
            title: 'Project',
            order: 0,
            type: 'pbl',
            createdAt: 1,
            updatedAt: 1,
            content: { type: 'pbl', projectV3: installed },
          },
        ],
      });
      const request = {
        idempotencyKey: randomUUID(),
        body: { courseId, refs: [installed, installed] },
      };
      const batch = await client.exportPblPackages(request);
      expect(batch.result).toEqual({ projects: [bundle], projectIndexes: [0, 0] });
      await expect(kernel.as('other').exportPblPackages(request)).rejects.toMatchObject({
        status: 404,
      });
      await expect(
        client.exportPblPackages({
          ...request,
          idempotencyKey: randomUUID(),
          body: { courseId, refs: [installed, { ...installed, assetId: 'other' }] },
        }),
      ).rejects.toMatchObject({ status: 404 });
      expect(sandbox).not.toHaveBeenCalled();
    });

    it('keeps activity and onboarding separate from progress and never replays a heartbeat', async () => {
      const client = kernel.as(owner);
      const { resource } = await client.createCourse({
        idempotencyKey: randomUUID(),
        body: { name: 'Study' },
      });
      const body = { courseId: resource.id, sceneId: 'scene' };
      const activity = { idempotencyKey: randomUUID(), body };
      vi.spyOn(SandboxService, 'forOwner').mockResolvedValue({} as SandboxService);
      expect(await client.recordPblActivity(activity)).toMatchObject({
        result: { recorded: false },
      });
      const store = await LearningStore.open();
      const { id, revision } = await store.create(
        {
          ownerId: owner,
          stageId: resource.id,
          sceneId: body.sceneId,
          projectId: project.ref.id,
          version: project.ref.version,
        },
        startOrchestration(project.definition),
      );
      const introduction = { id, idempotencyKey: randomUUID() };
      await expect(kernel.as('other').completePblOnboarding(introduction)).rejects.toMatchObject({
        status: 404,
      });
      await expect(kernel.as('other').recordPblActivity(activity)).rejects.toMatchObject({
        status: 404,
      });
      expect(await client.completePblOnboarding(introduction)).toMatchObject({
        seq: revision,
        result: { onboardingCompleted: true },
      });
      expect(await client.completePblOnboarding(introduction)).toMatchObject({
        duplicate: true,
        seq: revision,
      });
      await kernel.pool.query("UPDATE pbl_v3_studies SET last_used_at='2001-01-01Z' WHERE id=$1", [
        id,
      ]);
      expect(await client.recordPblActivity(activity)).toMatchObject({ duplicate: true });
      expect((await store.get(id, owner)).last_used_at.getUTCFullYear()).toBe(2001);
      expect(
        await client.recordPblActivity({ ...activity, idempotencyKey: randomUUID() }),
      ).toMatchObject({ result: { recorded: true } });
      const final = await store.get(id, owner);
      expect(final.last_used_at.getUTCFullYear()).toBeGreaterThan(2001);
      expect(final.onboarding_completed_at).toBeTruthy();
      expect(final.revision).toBe(revision);
    });
  },
);
