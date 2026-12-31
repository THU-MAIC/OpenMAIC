import type { AgentTool } from '@earendil-works/pi-agent-core';
import { type AuthoringCapabilities, workbenchAuthoring } from './page-authoring';
import { courseSystemPrompt, dslToolsPrompt } from './course-tools';
export {
  assembleCapabilityRuntime,
  resolveRunnerCapabilities,
  createCapabilityMap,
  isCapabilityTool,
  type CapabilityRequirement,
  type CapabilityDependentTool,
  type ResolvedCapabilityMap,
  type AssembleCapabilityRuntimeOptions,
  type AssembledCapabilityRuntime,
} from './capability-tools';

type PromptBlocks = Parameters<typeof courseSystemPrompt>[0];

/** Pure runner assembly seam: tests can pin the exact registered name set. */
export function assembleRunnerTools(
  ...groups: ReadonlyArray<ReadonlyArray<AgentTool>>
): AgentTool[] {
  return groups.flat();
}

/** The DSL compatibility block is part of every runner prompt. */
export function buildRunnerCoursePrompt(
  blocks: Omit<PromptBlocks, 'dslTools'>,
  options: { directPageAuthoring?: boolean; authoring?: AuthoringCapabilities } = {},
): string {
  const authoring = options.authoring ?? workbenchAuthoring;
  return courseSystemPrompt(
    { ...blocks, dslTools: dslToolsPrompt(options.directPageAuthoring, authoring) },
    authoring.workspace,
  );
}
