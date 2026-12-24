import { Type, type TSchema } from 'typebox';

import type { OperationDefinition } from './routes';
import { CommandReceipt, Seq } from './schema/common';
import { CourseId } from './schema/courses';
import { ContentHash, PblScene, ProjectReference, StudyId } from './schema/pbl-studies';

const PblPackage = Type.Object({
  entry: Type.Object({
    id: ProjectReference.properties.id,
    version: ProjectReference.properties.version,
    checksum: ContentHash,
    root: Type.String(),
    entrypoint: Type.Literal('project.json'),
    files: Type.Record(Type.String(), Type.Object({ size: Seq, sha256: ContentHash })),
  }),
  files: Type.Record(Type.String(), Type.String()),
});
const PblPackageRef = Type.Object(
  {
    id: ProjectReference.properties.id,
    version: ProjectReference.properties.version,
    packageId: ContentHash,
  },
  { additionalProperties: false },
);

export const pblExtrasSchemas = { PblPackage, PblPackageRef };

const root = '/v1/pbl-studies';
const command = <R extends TSchema>(path: string, summary: string, result: R) =>
  ({
    method: 'POST',
    path: root + '/' + path,
    tag: 'pbl-studies',
    summary,
    command: true,
    errors: [400, 403, 404, 409, 413, 429, 503],
    response: {
      kind: 'json',
      status: 202,
      schema: Type.Object({ ...CommandReceipt.properties, result: Type.Optional(result) }),
      description: 'The receipt and, on first acceptance, the result',
    },
  }) as const;

export const pblExtrasOperations = {
  recordPblActivity: {
    ...command(
      'activity',
      'Record learner activity without starting a study',
      Type.Object({ recorded: Type.Boolean() }),
    ),
    body: PblScene,
    maxBodyBytes: 4096,
  },
  completePblOnboarding: {
    ...command(
      '{id}/onboarding',
      'Acknowledge the study introduction',
      Type.Object({ onboardingCompleted: Type.Literal(true) }),
    ),
    params: Type.Object({ id: StudyId }),
  },
  installPblPackages: {
    ...command(
      'packages/install',
      'Install the templates bound to project scenes',
      Type.Object({ references: Type.Array(ProjectReference) }),
    ),
    body: Type.Object(
      {
        projects: Type.Array(PblPackage, { minItems: 1, maxItems: 16 }),
        refs: Type.Array(PblPackageRef, {
          minItems: 1,
          maxItems: 256,
          description: 'One archive-local reference per project scene, in scene order.',
        }),
      },
      { additionalProperties: false },
    ),
    maxBodyBytes: 32 * 1024 * 1024,
  },
  exportPblPackages: {
    ...command(
      'packages/export',
      'Export distinct project templates and their reference indexes',
      Type.Object({
        projects: Type.Array(PblPackage),
        projectIndexes: Type.Array(Seq),
      }),
    ),
    body: Type.Object(
      {
        courseId: CourseId,
        refs: Type.Array(ProjectReference, { maxItems: 256 }),
      },
      { additionalProperties: false },
    ),
    maxBodyBytes: 32 * 1024 * 1024,
  },
} as const satisfies Record<string, OperationDefinition>;
