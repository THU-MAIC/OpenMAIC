import 'server-only';

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_COMMAND_BYTES } from '@/lib/sandbox/types';
import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { resolveAgentDriverModel } from '@/lib/server/agent-runtime/agent-driver-model';
import { backgroundWorkspaceId } from '@/lib/server/model-config/runtime';
import { SandboxService } from '@/lib/server/sandbox/service';
import { sandboxSettingsView } from '@/lib/server/sandbox/settings';
import { WORKSPACE_ROOT } from '@/lib/server/sandbox/workspace-archive';
import { currentBuildCommand } from '../build-command';
import { evaluationCommand, evaluationFor, evaluationOutcome } from '../evaluation';
import type { VerificationInputs } from './author';
import { previewCommand } from './verify-preview';

export class ProjectVerificationUnavailable extends Error {}
class InvalidCandidate extends Error {}

export async function runnableProjectsAvailable(
  scope: { workspaceId: string | null } | { ownerId: string },
): Promise<boolean> {
  if (!isAgentRuntimeConfigured()) return false;
  try {
    // Confirming a plan or finishing a milestone requires a durable checkpoint.
    const settings = await sandboxSettingsView();
    if (!settings.configured || !settings.previewConfigured || !settings.checkpointConfigured)
      return false;
    // Resolve the same tool-capable model as the first teaching turn without calling it.
    await resolveAgentDriverModel(
      'workspaceId' in scope ? scope.workspaceId : await backgroundWorkspaceId(scope.ownerId),
    );
    return true;
  } catch {
    return false;
  }
}

/** Verify the authored inputs before installing the immutable package. The author-only patches
 * and observations never become package files, browser grants, or a learner's study. */
export async function verifyProject(
  candidate: VerificationInputs,
  ownerId: string,
  signal?: AbortSignal,
): Promise<void> {
  const { project, reference, negative } = candidate;
  const timeout = AbortSignal.timeout(120_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  deadline.throwIfAborted();
  try {
    const service = await SandboxService.forProjectVerification(ownerId);
    const id = randomUUID();
    const run = async (phase: string, command: string, requestId: string = randomUUID()) => {
      deadline.throwIfAborted();
      const input = { requestId, command, cwd: WORKSPACE_ROOT + '/' + phase, timeoutMs: 45_000 };
      let result =
        Buffer.byteLength(command) > MAX_COMMAND_BYTES
          ? await service.startAssessmentCommand(id, input)
          : await service.startCommand(id, input);
      while (['starting', 'running', 'unknown'].includes(result.state)) {
        await delay(300, undefined, { signal: deadline });
        result = await service.command(id, requestId, deadline);
      }
      deadline.throwIfAborted();
      if (result.state === 'failed' || result.state === 'cancelled')
        throw new ProjectVerificationUnavailable('The verification command was interrupted.');
      return result;
    };
    deadline.throwIfAborted();
    try {
      const env = await service.create(id, 'verification-' + id);
      if (env.state !== 'running' || !env.workspaceReady)
        throw new ProjectVerificationUnavailable('The verification workspace did not start.');
      const paths = Object.keys(project.files);
      const build = currentBuildCommand(project, paths);
      if (
        !build ||
        !project.application?.frontendPath ||
        project.assessmentWorkspace !== 'snapshot'
      )
        throw new InvalidCandidate(
          'A build, standalone application and snapshot checks are required.',
        );
      const spec = evaluationFor(project, project.definition.milestones[0]!.id, paths);
      // Separate source trees keep application writes and interpreter caches out of later checks.
      for (const [phase, patch] of [
        ['starter', project.files],
        ['negative', negative],
        ['reference', reference],
      ] as const) {
        const sources = { ...project.files, ...patch };
        for (const [path, text] of Object.entries(sources)) {
          deadline.throwIfAborted();
          await service.writeText(id, phase + '/' + path, text);
        }
        const built = await run(phase, build);
        if (built.exitCode === 127)
          throw new ProjectVerificationUnavailable(
            'The requested build toolchain is unavailable in the code sandbox.',
          );
        if (built.state !== 'exited' || built.exitCode !== 0)
          throw new InvalidCandidate(`The ${phase} must compile before assessment.`);
        const solved = phase === 'reference';
        if (phase !== 'negative') {
          const preview = await run(phase, previewCommand(candidate, solved));
          if (preview.exitCode === 10)
            throw new ProjectVerificationUnavailable(
              'The code sandbox requires Python Playwright and Chromium.',
            );
          if (
            preview.state !== 'exited' ||
            preview.exitCode !== 0 ||
            preview.stdout.trim() !== 'preview-ok'
          ) {
            const reason =
              preview.exitCode === 11
                ? 'server startup or health check'
                : preview.exitCode === 12
                  ? 'HTTP response or request payload'
                  : 'UI actions or visible result';
            throw new InvalidCandidate(`The ${phase} preview failed its ${reason}.`);
          }
        }
        const requestId = randomUUID();
        const observed = await run(phase, evaluationCommand(spec, requestId, sources), requestId);
        const outcome = evaluationOutcome(spec, requestId, observed, paths);
        const failures = outcome.publicDiagnostics?.caseResults?.filter((c) => !c.passed) ?? [];
        if (solved) {
          if (outcome.status !== 'passed')
            throw new InvalidCandidate(
              `The reference must pass every test. Failed: ${failures.map((c) => c.id).join(', ')}.`,
            );
        } else if (
          outcome.failureKind !== 'assertion' ||
          !failures.length ||
          failures.some((c) => c.reason !== 'output' || c.id === 'protected')
        ) {
          throw new InvalidCandidate(
            `The ${phase} must run and fail a behavior assertion by output mismatch.`,
          );
        }
      }
    } finally {
      // An allocation may have succeeded even when its acknowledgement was lost.
      const released = await service.destroy(id);
      if (released.state !== 'destroyed')
        throw new ProjectVerificationUnavailable('Could not confirm verification sandbox release.');
    }
    deadline.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof InvalidCandidate || error instanceof ProjectVerificationUnavailable)
      throw error;
    throw new ProjectVerificationUnavailable(
      timeout.aborted
        ? 'Project verification timed out.'
        : 'Project verification needs an available offline sandbox.',
    );
  }
}
