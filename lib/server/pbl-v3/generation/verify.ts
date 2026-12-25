import 'server-only';

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_COMMAND_BYTES, type SandboxCommandResult } from '@/lib/sandbox/types';
import { SandboxError } from '@/lib/sandbox/errors';
import { verificationWorkspaceId } from '@/lib/server/sandbox/managed-workspace';
import { isAgentRuntimeConfigured } from '@/lib/config/feature-flags';
import { resolveAgentDriverModel } from '@/lib/server/agent-runtime/agent-driver-model';
import { backgroundWorkspaceId } from '@/lib/server/model-config/runtime';
import { SandboxService } from '@/lib/server/sandbox/service';
import { sandboxSettingsView } from '@/lib/server/sandbox/settings';
import { WORKSPACE_ROOT } from '@/lib/server/sandbox/workspace-archive';
import { applicationLaunchCommand } from '../application-command';
import { projectBuildCommand } from '../project-package';
import { evaluationCommand, evaluationFor, evaluationOutcome } from '../evaluation';
import {
  starterSchema,
  starterLayout,
  type StarterInputs,
  type VerificationInputs,
} from './author';
import { previewCommand, previewImages, type ProjectPreviewImage } from './verify-preview';
import { CodingProjectError } from './error';
import { validStarterPath } from './source';

export type { ProjectPreviewImage };

export class ProjectVerificationUnavailable extends Error {}
export class InvalidCandidate extends Error {
  constructor(
    readonly part: 'application' | 'assessment' | 'preview',
    message: string,
  ) {
    super(message);
  }
}

export async function runnableProjectsAvailable(ownerId: string): Promise<boolean> {
  return (await missingProjectSetup(ownerId)).length === 0;
}

/** What the host still has to configure, by name. Nothing is allocated or called to find out. */
export async function missingProjectSetup(ownerId: string): Promise<string[]> {
  if (!isAgentRuntimeConfigured()) return ['the agent runtime'];
  const missing: string[] = [];
  try {
    // Resolve the same tool-capable model as the first teaching turn without calling it.
    await resolveAgentDriverModel(await backgroundWorkspaceId(ownerId));
  } catch {
    missing.push('an agent model that supports tool calling');
  }
  try {
    const settings = await sandboxSettingsView();
    if (!settings.configured) {
      const { enabled, template } = settings.fields;
      const before = missing.length;
      if (!enabled) missing.push('an enabled sandbox');
      if (!settings.keySet || settings.keyUnreadable) missing.push('a sandbox API key');
      if (!template) missing.push('a sandbox code template');
      if (missing.length === before) missing.push('valid sandbox connection settings');
    }
    if (!settings.previewConfigured) missing.push('an isolated preview gateway');
    // Confirming a plan or finishing a milestone requires a durable checkpoint.
    if (!settings.checkpointConfigured) missing.push('checkpoint storage');
  } catch {
    missing.push('readable sandbox settings');
  }
  return missing;
}

type Variant = {
  phase: string;
  sources: Record<string, string>;
  solved: boolean;
};

/** Compile a draft before the author has supplied assessment or preview checks. */
export async function verifyStarter(
  { profile, starter, application }: StarterInputs,
  ownerId: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const parsed = starterSchema.safeParse({ profile, starter, application });
  if (!parsed.success)
    throw new InvalidCandidate('application', 'Check the starter paths and application settings.');
  let build: string;
  try {
    const { buildSources, argv } = starterLayout(parsed.data);
    if (buildSources.length > 128) throw new Error();
    applicationLaunchCommand(argv, buildSources);
    build = projectBuildCommand(profile, buildSources, true);
  } catch {
    throw new InvalidCandidate(
      'application',
      'Include the declared server entry and HTML in starter, with up to 128 build sources.',
    );
  }
  await verifyVariants(ownerId, signal, build, [
    { phase: 'starter', sources: { ...starter, 'PLAN.md': '' }, solved: false },
  ]);
}

/** The author-only patches and observations never become package files or a learner's study. */
export async function verifyProject(
  candidate: VerificationInputs,
  ownerId: string,
  signal?: AbortSignal,
  scope: 'tests' | 'preview' | 'all' = 'all',
  screenshots = false,
): Promise<ProjectPreviewImage[] | undefined> {
  signal?.throwIfAborted();
  const { project, reference, alternatives, negative, failsCase } = candidate;
  const runtime = project.coursePackage?.descriptor.runtime;
  if (
    !runtime?.buildSources ||
    !project.application?.frontendPath ||
    project.assessmentWorkspace !== 'snapshot'
  )
    throw new InvalidCandidate(
      'application',
      'A build, standalone application and snapshot checks are required.',
    );
  const build = projectBuildCommand(runtime.profile, runtime.buildSources, true);
  const variants: Variant[] = [{ phase: 'starter', sources: project.files, solved: false }];
  const tests =
    scope !== 'preview'
      ? evaluationFor(project, project.definition.milestones[0]!.id, Object.keys(project.files))
      : undefined;
  if (tests) {
    if (!tests.cases.some((c) => c.id === `case-${failsCase}`))
      throw new InvalidCandidate(
        'assessment',
        'Choose an existing one-based behavior case for the incorrect implementation.',
      );
    variants.push({ phase: 'negative', sources: { ...project.files, ...negative }, solved: false });
  }
  variants.push({ phase: 'reference', sources: { ...project.files, ...reference }, solved: true });
  for (const [index, alternative] of alternatives.entries()) {
    // The author-supplied identifier and method are never paths or diagnostic text.
    variants.push({
      phase: 'reference-' + (index + 2),
      sources: { ...project.files, ...alternative.files },
      solved: true,
    });
  }
  return verifyVariants(ownerId, signal, build, variants, {
    tests,
    failsCase,
    preview: scope === 'tests' ? undefined : candidate,
    model: runtime.model,
    screenshots,
  });
}

function checkAssessment(
  { phase, solved, sources }: Variant,
  tests: ReturnType<typeof evaluationFor>,
  requestId: string,
  observed: SandboxCommandResult,
  failsCase?: number,
) {
  if (
    observed.state === 'exited' &&
    observed.exitCode === 0 &&
    observed.stdout.trim() === 'PBL_CHECK_COMPILE_ERROR:' + requestId
  )
    throw new InvalidCandidate(
      'assessment',
      'The check script must compile against the learner interface.',
    );
  const outcome = evaluationOutcome(tests, requestId, observed, Object.keys(sources));
  if (outcome.failureKind === 'infrastructure')
    throw new ProjectVerificationUnavailable('The sandbox returned no reliable assessment result.');
  const failures = outcome.publicDiagnostics?.caseResults?.filter((c) => !c.passed) ?? [];
  if (solved) {
    if (outcome.status !== 'passed')
      throw new InvalidCandidate(
        'assessment',
        `The ${phase} must pass every test. Failed: ${failures.map((c) => c.id).join(', ')}.`,
      );
    return;
  }
  if (
    outcome.failureKind !== 'assertion' ||
    !failures.length ||
    failures.some((c) => c.reason !== 'output' || c.id === 'protected')
  ) {
    throw new InvalidCandidate(
      phase === 'starter' && outcome.status === 'passed' ? 'application' : 'assessment',
      `The ${phase} must run and fail a behavior assertion by output mismatch.`,
    );
  }
  if (
    phase === 'negative' &&
    failsCase !== undefined &&
    !failures.some((c) => c.id === `case-${failsCase}`)
  )
    throw new InvalidCandidate(
      'assessment',
      `The negative must fail case-${failsCase} by output mismatch.`,
    );
}

function checkPreview(phase: string, preview: SandboxCommandResult) {
  if (preview.exitCode === 17)
    throw new InvalidCandidate(
      'application',
      `The ${phase} application returned HTTP 5xx on the primary action. Fix the server handler so the starter and working implementation both respond successfully. Keep learner paths and signatures.`,
    );
  if (preview.exitCode === 16)
    throw new InvalidCandidate(
      'application',
      'Fix the frontend script and connect the final action to the application server. Both the starter and solved app must send a request and display the actual result. Keep learner paths and signatures.',
    );
  if (preview.exitCode === 15)
    throw new InvalidCandidate(
      'application',
      'Identical browser inputs sent different request bodies. Keep learner code and signatures. Move ALL randomness to the server. POST only the actual user inputs and choices, never random numbers or arrays. No preview-only modes. Return and display a stable success indicator only for valid results. A new browser check will follow.',
    );
  if (preview.exitCode === 14)
    throw new InvalidCandidate(
      'application',
      'After the main result, make #project-ai call /api/assist with question and result, use the provided complete helper and show its exact answer in #project-answer. Use the current entered values in question (for button-only controls, the chosen label). Display and send the exact result string from the primary response. On HTTP error show a retry message and enable manual retry with the same inputs.',
    );
  if (preview.exitCode === 10)
    throw new ProjectVerificationUnavailable(
      'The code sandbox requires Python Playwright and Chromium.',
    );
  if (
    preview.state === 'exited' &&
    preview.exitCode === 0 &&
    preview.stdout.trim() === 'preview-ok'
  )
    return;
  if (preview.exitCode === 11)
    throw new InvalidCandidate(
      phase === 'starter' ? 'application' : 'assessment',
      `The ${phase} preview failed its server startup or health check.`,
    );
  if (preview.exitCode === 18)
    throw new InvalidCandidate(
      'preview',
      `The ${phase} POST body differs from preview.checks[0].body. Match the exact JSON sent by the final click, including types and initial state. Use the same product inputs for all implementations.`,
    );
  if (preview.exitCode === 19)
    throw new InvalidCandidate(
      'preview',
      phase === 'starter'
        ? 'The starter response already contains preview.checks[0].expected. Choose a result unique to working implementations.'
        : `The ${phase} response does not contain preview.checks[0].expected. Check the actual result and raw response formatting against the agreed behavior.`,
    );
  if (preview.exitCode === 12)
    throw new InvalidCandidate(
      'preview',
      `The ${phase} preview did not receive a successful HTTP response. Check the route, method and handler for the final click.`,
    );
  throw new InvalidCandidate(
    'preview',
    `The ${phase} preview failed its UI actions or visible result.`,
  );
}

async function verifyVariants(
  ownerId: string,
  signal: AbortSignal | undefined,
  build: string,
  variants: Variant[],
  checks: {
    tests?: ReturnType<typeof evaluationFor>;
    failsCase?: number;
    preview?: VerificationInputs;
    model?: boolean;
    screenshots?: boolean;
  } = {},
) {
  for (const { phase, sources } of variants) {
    const paths = Object.keys(sources);
    if (
      paths.length > 256 ||
      !paths.every(validStarterPath) ||
      Object.values(sources).reduce((bytes, text) => bytes + Buffer.byteLength(text), 0) > 1_048_576
    )
      throw new InvalidCandidate(
        phase === 'starter' ? 'application' : 'assessment',
        `Check the ${phase} source paths, 256 file limit and 1 MiB snapshot limit.`,
      );
  }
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
    let release = true;
    let images: ProjectPreviewImage[] | undefined;
    try {
      const env = await service.create(id, verificationWorkspaceId(id)).catch((error) => {
        if (error instanceof SandboxError && error.code === 'SANDBOX_LIMIT') {
          // Admission refused before allocation. There is no resource to destroy.
          release = false;
          throw new CodingProjectError(
            'All sandbox slots are in use. Your draft is saved. Retry when a slot is free.',
            'PROJECT_SANDBOX_BUSY',
          );
        }
        throw error;
      });
      if (env.state !== 'running' || !env.workspaceReady)
        throw new ProjectVerificationUnavailable('The verification workspace did not start.');
      // The host assigns a fresh working directory per variant. Assess the exact snapshot
      // before launching its server so application writes cannot affect the verdict.
      for (const variant of variants) {
        const { phase, sources, solved } = variant;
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
          throw new InvalidCandidate(
            phase === 'starter' ? 'application' : 'assessment',
            `The ${phase} must compile before assessment.`,
          );
        if (checks.tests) {
          const requestId = randomUUID();
          const observed = await run(
            phase,
            evaluationCommand(checks.tests, requestId, sources, 'author'),
            requestId,
          );
          checkAssessment(variant, checks.tests, requestId, observed, checks.failsCase);
        }
        if (checks.preview && phase !== 'negative') {
          // Only the first complete implementation is shown to the author.
          const file =
            checks.screenshots && phase === 'reference' ? `preview-${randomUUID()}.txt` : undefined;
          checkPreview(
            phase,
            await run(phase, previewCommand(checks.preview, solved, file, checks.model)),
          );
          if (file) {
            // Avoid saving images in durable command receipts. The temporary file
            // disappears with the workspace, including on cancellation or failure.
            const read = AbortSignal.any([deadline, AbortSignal.timeout(5000)]);
            images = await service
              .readText(id, phase + '/' + file, read)
              .then(previewImages)
              .catch(() => undefined);
          }
        }
      }
    } finally {
      // An allocation may have succeeded even when its acknowledgement was lost.
      if (release && (await service.destroy(id)).state !== 'destroyed')
        throw new ProjectVerificationUnavailable('Could not confirm verification sandbox release.');
    }
    deadline.throwIfAborted();
    return images;
  } catch (error) {
    signal?.throwIfAborted();
    if (
      error instanceof InvalidCandidate ||
      error instanceof ProjectVerificationUnavailable ||
      error instanceof CodingProjectError
    )
      throw error;
    throw new ProjectVerificationUnavailable(
      timeout.aborted
        ? 'Project verification timed out.'
        : 'Project verification needs an available offline sandbox.',
    );
  }
}
