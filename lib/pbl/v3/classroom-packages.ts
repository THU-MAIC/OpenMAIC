/**
 * What a reader of a classroom package must support for the PBL projects in it.
 * The export declares it (`lib/server/course-export/projects.ts`), the import checks it
 * (`lib/server/course-import/projects.ts`).
 */
import { PBL_PROJECT_PACKAGE_CAPABILITY, type PBLProjectPackage } from '@openmaic/dsl';
import type { ClassroomManifest } from '@/lib/export/classroom-zip-types';
import {
  APPLICATION_CAPABILITY,
  STANDALONE_FRONTEND_CAPABILITY,
  JAVA_APPLICATION_CAPABILITY,
} from './application';
import { projectSchema, projectAdmissionSchema } from './domain/project/project-schema';

function needsApplication(projects: readonly PBLProjectPackage[]) {
  return projects.some(
    (project) => JSON.parse(project.files['project.json'])?.runtime?.application !== undefined,
  );
}
function needsJavaApplication(projects: readonly PBLProjectPackage[]) {
  return projects.some((project) => {
    const runtime = JSON.parse(project.files['project.json'])?.runtime;
    return runtime?.profile === 'java' && runtime.application !== undefined;
  });
}
function needsStandaloneFrontend(projects: readonly PBLProjectPackage[]) {
  return projects.some((project) =>
    Object.hasOwn(
      JSON.parse(project.files['project.json'])?.runtime?.application ?? {},
      'frontendPath',
    ),
  );
}

export const DECISION_RESPONSE_CAPABILITY = 'pbl-v3-decision-responses@1';
export const PRESENTATION_CAPABILITY = 'pbl-v3-presentation@1';
export const DECISION_CONTEXT_CAPABILITY = 'pbl-v3-decision-context@1';
export const ASSESSMENT_WORKSPACE_CAPABILITY = 'pbl-v3-assessment-workspace@1';
function needsAssessmentWorkspace(projects: readonly PBLProjectPackage[]) {
  return projects.some((project) =>
    Object.hasOwn(JSON.parse(project.files['project.json']).runtime ?? {}, 'assessmentWorkspace'),
  );
}
function needsDecisionContext(projects: readonly PBLProjectPackage[]) {
  return projects.some((project) => {
    const descriptor = JSON.parse(project.files['project.json']);
    return (
      Object.hasOwn(descriptor.runtime?.application ?? {}, 'decisionIds') ||
      Object.values(descriptor.runtime?.evaluations ?? {}).some((path) =>
        Object.hasOwn(JSON.parse(project.files[path as string]) ?? {}, 'decisionInputs'),
      )
    );
  });
}
function needsPresentation(projects: readonly PBLProjectPackage[]) {
  return projects.some(
    (project) => JSON.parse(project.files['project.json'])?.definition?.presentation !== undefined,
  );
}
function needsDecisionResponses(projects: readonly PBLProjectPackage[], admission: boolean) {
  return projects
    .map((project) => {
      let descriptor: unknown;
      try {
        descriptor = JSON.parse(project.files['project.json']);
      } catch {
        throw new Error('Invalid JSON in project.json.');
      }
      const definition = (admission ? projectAdmissionSchema : projectSchema).safeParse(
        descriptor && typeof descriptor === 'object' && 'definition' in descriptor
          ? descriptor.definition
          : undefined,
      );
      if (!definition.success) throw new Error('Invalid project definition in project.json.');
      return definition.data;
    })
    .some((definition) =>
      definition.decisions.some(
        (decision) => decision.responseType === 'text' || decision.requiresRationale === true,
      ),
    );
}

const OPTIONAL_CAPABILITIES: ReadonlyArray<
  readonly [
    capability: string,
    needed: (projects: readonly PBLProjectPackage[], admission: boolean) => boolean,
  ]
> = [
  [DECISION_RESPONSE_CAPABILITY, needsDecisionResponses],
  [APPLICATION_CAPABILITY, needsApplication],
  [JAVA_APPLICATION_CAPABILITY, needsJavaApplication],
  [STANDALONE_FRONTEND_CAPABILITY, needsStandaloneFrontend],
  [PRESENTATION_CAPABILITY, needsPresentation],
  [DECISION_CONTEXT_CAPABILITY, needsDecisionContext],
  [ASSESSMENT_WORKSPACE_CAPABILITY, needsAssessmentWorkspace],
];

export const KNOWN_PACKAGE_CAPABILITIES: ReadonlySet<string> = new Set([
  PBL_PROJECT_PACKAGE_CAPABILITY,
  ...OPTIONAL_CAPABILITIES.map(([capability]) => capability),
]);

/** The capabilities these projects need; `admission` judges a package offered for import. */
export function requiredCapabilities(
  projects: readonly PBLProjectPackage[],
  admission = false,
): string[] {
  return [
    PBL_PROJECT_PACKAGE_CAPABILITY,
    ...OPTIONAL_CAPABILITIES.filter(([, needed]) => needed(projects, admission)).map(
      ([capability]) => capability,
    ),
  ];
}

export function projectScenes(manifest: ClassroomManifest) {
  return manifest.scenes.filter(
    (s) => s.content?.type === 'pbl' && s.content.projectV3 !== undefined,
  );
}
