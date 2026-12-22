import type { Action, DiscussionAction, SceneCore, SpeechAction, Stage } from '@openmaic/dsl';
import {
  CLASSROOM_ZIP_FORMAT_VERSION,
  manifestAgentFromConfig,
  type ClassroomManifest,
  type ExportSceneContent,
  type ManifestAction,
  type MediaIndexEntry,
} from './classroom-zip-types.js';

export interface ClassroomManifestOptions<Content extends ExportSceneContent> {
  appVersion: string;
  exportedAt?: string;
  mediaIndex?: Record<string, MediaIndexEntry>;
  audioIdToPath?: ReadonlyMap<string, string>;
  audioUrlToPath?: ReadonlyMap<string, string>;
  prepareSceneContent?: (content: Content) => Content | Promise<Content>;
}

/** Project a course document to the portable classroom ZIP manifest. */
export async function createClassroomManifest<Content extends ExportSceneContent>(
  stage: Stage,
  scenes: readonly (SceneCore<Action> & { type: Content['type']; content: Content })[],
  options: ClassroomManifestOptions<Content>,
): Promise<ClassroomManifest<Content>> {
  const agents = stage.generatedAgentConfigs ?? [];
  const agentIdToIndex = new Map(agents.map((agent, index) => [agent.id, index]));
  const audioIdToPath = options.audioIdToPath ?? new Map();
  const exportedScenes = await Promise.all(
    scenes.map(async (scene) => ({
      type: scene.type,
      title: scene.title,
      order: scene.order,
      content: options.prepareSceneContent
        ? await options.prepareSceneContent(scene.content)
        : scene.content,
      actions: scene.actions
        ? actionsToManifest(scene.actions, audioIdToPath, agentIdToIndex, options.audioUrlToPath)
        : undefined,
      whiteboards: scene.whiteboards,
      ...(scene.multiAgent?.enabled
        ? {
            multiAgent: {
              enabled: true,
              agentIndices: (scene.multiAgent.agentIds ?? [])
                .map((id) => agentIdToIndex.get(id))
                .filter((index): index is number => index !== undefined),
              directorPrompt: scene.multiAgent.directorPrompt,
            },
          }
        : {}),
    })),
  );
  return {
    formatVersion: CLASSROOM_ZIP_FORMAT_VERSION,
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    appVersion: options.appVersion,
    stage: {
      name: stage.name,
      description: stage.description,
      language: stage.languageDirective,
      style: stage.style,
      videoManifest: stage.videoManifest,
      createdAt: stage.createdAt,
      updatedAt: stage.updatedAt,
    },
    agents: agents.map(manifestAgentFromConfig),
    scenes: exportedScenes,
    mediaIndex: options.mediaIndex ?? {},
  };
}

export function actionsToManifest(
  actions: readonly Action[],
  audioIdToPath: ReadonlyMap<string, string>,
  agentIdToIndex: ReadonlyMap<string, number> = new Map(),
  audioUrlToPath: ReadonlyMap<string, string> = new Map(),
): ManifestAction[] {
  return actions.map((action) => {
    if (action.type === 'speech') {
      const speech = action as SpeechAction;
      // A legacy audioUrl never enters the manifest: the type is gone from
      // the contract, but an unconverted document can still carry one at
      // runtime, and a bare rest-spread would export it. Its bytes travel
      // instead, fetched at export time and mapped to their own zip path.
      const {
        audioId,
        audioUrl: _legacyAudioUrl,
        ...rest
      } = speech as SpeechAction & {
        audioUrl?: string;
      };
      const audioRef =
        (audioId ? audioIdToPath.get(audioId) : undefined) ??
        (_legacyAudioUrl ? audioUrlToPath.get(_legacyAudioUrl) : undefined);
      return {
        ...rest,
        ...(audioRef ? { audioRef } : {}),
      } as ManifestAction;
    }
    if (action.type === 'discussion') {
      const discussion = action as DiscussionAction;
      const { agentId, ...rest } = discussion;
      const agentIndex = agentId ? agentIdToIndex.get(agentId) : undefined;
      return {
        ...rest,
        ...(agentIndex !== undefined ? { agentIndex } : agentId ? { agentId } : {}),
      } as ManifestAction;
    }
    return action as ManifestAction;
  });
}
