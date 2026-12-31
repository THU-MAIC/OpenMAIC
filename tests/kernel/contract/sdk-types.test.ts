/**
 * Type sentinels for the generated SDK. `tsc --noEmit` is what checks this
 * file: each `@ts-expect-error` below must stay an error, so a regression that
 * makes a wrong call compile fails the type check (an unused directive is an
 * error itself).
 */
import type { Static, TSchema } from 'typebox';
import { describe, expectTypeOf, it } from 'vitest';

import type { LearningView } from '@/lib/pbl/v3/types';
import type { LearningWorkbench } from '@/lib/pbl/v3/workbench';
import type { LearningReport } from '@/lib/pbl/v3/report';
import type { namedSchemas } from '@/runtime/contract/routes';
import type * as Sdk from '@/runtime/contract/generated/sdk';
import type { GenerationRunInput, GenerationRunSnapshot } from '@/lib/server/generation/run/types';

/** Mutual assignability: the printed SDK type and the TypeBox type accept the same values. */
type Equivalent<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

type StaticOf<Name extends keyof typeof namedSchemas> = (typeof namedSchemas)[Name] extends TSchema
  ? Static<(typeof namedSchemas)[Name]>
  : never;

// Each named schema's SDK type is equivalent to its TypeBox type.
type Checks = {
  [Name in keyof typeof namedSchemas]: Equivalent<
    StaticOf<Name>,
    Name extends keyof SdkTypes ? SdkTypes[Name] : never
  >;
};
type SdkTypes = {
  Profile: Sdk.Profile;
  UpdateProfileBody: Sdk.UpdateProfileBody;
  Preferences: Sdk.Preferences;
  UpdatePreferencesBody: Sdk.UpdatePreferencesBody;
  ProviderCapability: Sdk.ProviderCapability;
  SlotAssignment: Sdk.SlotAssignment;
  ConfiguredVoice: Sdk.ConfiguredVoice;
  ProviderPresetView: Sdk.ProviderPresetView;
  ConfiguredProvider: Sdk.ConfiguredProvider;
  ModelSlot: Sdk.ModelSlot;
  ModelSettings: Sdk.ModelSettings;
  ModelSettingsChange: Sdk.ModelSettingsChange;
  UpdateModelSettingsBody: Sdk.UpdateModelSettingsBody;
  ProviderModels: Sdk.ProviderModels;
  CheckProviderBody: Sdk.CheckProviderBody;
  ProviderCheck: Sdk.ProviderCheck;
  PlanQuota: Sdk.PlanQuota;
  PlanConnection: Sdk.PlanConnection;
  PlanModels: Sdk.PlanModels;
  StartPlanSignInBody: Sdk.StartPlanSignInBody;
  PlanSignIn: Sdk.PlanSignIn;
  PlanSignInOutcome: Sdk.PlanSignInOutcome;
  CompletePlanSignInBody: Sdk.CompletePlanSignInBody;
  CompletedPlanSignIn: Sdk.CompletedPlanSignIn;
  PlanDisconnected: Sdk.PlanDisconnected;
  PlanOrder: Sdk.PlanOrder;
  PlanShop: Sdk.PlanShop;
  OrderFromPlanBody: Sdk.OrderFromPlanBody;
  SynthesizeSpeechBody: Sdk.SynthesizeSpeechBody;
  SynthesizedSpeech: Sdk.SynthesizedSpeech;
  TranscribeBody: Sdk.TranscribeBody;
  Transcription: Sdk.Transcription;
  VoiceList: Sdk.VoiceList;
  RegisterVoiceBody: Sdk.RegisterVoiceBody;
  RegisteredVoice: Sdk.RegisteredVoice;
  DeleteVoiceBody: Sdk.DeleteVoiceBody;
  DeletedVoice: Sdk.DeletedVoice;
  SkillListItem: Sdk.SkillListItem;
  SkillList: Sdk.SkillList;
  Skill: Sdk.Skill;
  AddSkillBody: Sdk.AddSkillBody;
  Agent: Sdk.Agent;
  AgentList: Sdk.AgentList;
  CreateAgentBody: Sdk.CreateAgentBody;
  UpdateAgentBody: Sdk.UpdateAgentBody;
  UsageBucket: Sdk.UsageBucket;
  Usage: Sdk.Usage;
  GenerationOptions: Sdk.GenerationOptions;
  SandboxSettings: Sdk.SandboxSettings;
  UpdateSandboxSettingsBody: Sdk.UpdateSandboxSettingsBody;
  CopyCourseBody: Sdk.CopyCourseBody;
  CourseIssues: Sdk.CourseIssues;
  PblApplicationObservation: Sdk.PblApplicationObservation;
  PblTerminalFrame: Sdk.PblTerminalFrame;
  PblScene: Sdk.PblScene;
  ProjectReference: Sdk.ProjectReference;
  SampleReference: Sdk.SampleReference;
  PblProject: Sdk.PblProject;
  PblHistory: Sdk.PblHistory;
  PblBoard: Sdk.PblBoard;
  PblFile: Sdk.PblFile;
  PblReport: Sdk.PblReport;
  PblCommandResult: Sdk.PblCommandResult;
  PblTerminal: Sdk.PblTerminal;
  PblWorkspace: Sdk.PblWorkspace;
  PblStudy: Sdk.PblStudy;
  PblStudyFrame: Sdk.PblStudyFrame;
  PblStudyReceipt: Sdk.PblStudyReceipt;
  ClassroomChatList: Sdk.ClassroomChatList;
  ClassroomChatPosition: Sdk.ClassroomChatPosition;
  ClassroomChatAction: Sdk.ClassroomChatAction;
  ClassroomChatOutcome: Sdk.ClassroomChatOutcome;
  ClassroomWhiteboardFrame: Sdk.ClassroomWhiteboardFrame;
  PublishClassroomWhiteboardBody: Sdk.PublishClassroomWhiteboardBody;
  ClassroomChatControllerToken: Sdk.ClassroomChatControllerToken;
  ClassroomChatSelection: Sdk.ClassroomChatSelection;
  ProgressClassroomChatBody: Sdk.ProgressClassroomChatBody;
  StartClassroomChatBody: Sdk.StartClassroomChatBody;
  AskClassroomChatBody: Sdk.AskClassroomChatBody;
  StopClassroomChatBody: Sdk.StopClassroomChatBody;
  ResumeClassroomChatBody: Sdk.ResumeClassroomChatBody;
  ClassroomChatFragment: Sdk.ClassroomChatFragment;
  ClassroomChatSnapshot: Sdk.ClassroomChatSnapshot;
  ClassroomChatEvent: Sdk.ClassroomChatEvent;
  ClassroomChatStreamFrame: Sdk.ClassroomChatStreamFrame;
  ErrorBody: Sdk.ErrorBody;
  ResourceRef: Sdk.ResourceRef;
  CommandReceipt: Sdk.CommandReceipt;
  CaughtUpFrame: Sdk.CaughtUpFrame;
  ResyncFrame: Sdk.ResyncFrame;
  Principal: Sdk.Principal;
  CallerPrincipal: Sdk.CallerPrincipal;
  Capabilities: Sdk.Capabilities;
  GenerationState: Sdk.GenerationState;
  GenerationAgents: Sdk.GenerationAgents;
  OutlineReview: Sdk.OutlineReview;
  StartGenerationBody: Sdk.StartGenerationBody;
  StartMediaGenerationBody: Sdk.StartMediaGenerationBody;
  GenerationInput: Sdk.GenerationInput;
  SceneOutline: Sdk.SceneOutline;
  GenerationOutline: Sdk.GenerationOutline;
  GenerationAgentsResult: Sdk.GenerationAgentsResult;
  GenerationFailure: Sdk.GenerationFailure;
  GenerationMediaState: Sdk.GenerationMediaState;
  GenerationSnapshot: Sdk.GenerationSnapshot;
  GenerationListItem: Sdk.GenerationListItem;
  GenerationList: Sdk.GenerationList;
  ConfirmOutlineBody: Sdk.ConfirmOutlineBody;
  RetryGenerationBody: Sdk.RetryGenerationBody;
  GenerationEvent: Sdk.GenerationEvent;
  GenerationStreamFrame: Sdk.GenerationStreamFrame;
  CourseListItem: Sdk.CourseListItem;
  CourseList: Sdk.CourseList;
  CourseSceneEntry: Sdk.CourseSceneEntry;
  CourseSnapshot: Sdk.CourseSnapshot;
  CourseScene: Sdk.CourseScene;
  CourseScenes: Sdk.CourseScenes;
  LearningPosition: Sdk.LearningPosition;
  CourseProgress: Sdk.CourseProgress;
  PutCourseProgressBody: Sdk.PutCourseProgressBody;
  QuizResult: Sdk.QuizResult;
  QuizAttempt: Sdk.QuizAttempt;
  QuizAttempts: Sdk.QuizAttempts;
  PutQuizDraftBody: Sdk.PutQuizDraftBody;
  PutQuizSubmissionBody: Sdk.PutQuizSubmissionBody;
  PutQuizGradingBody: Sdk.PutQuizGradingBody;
  CreateCourseBody: Sdk.CreateCourseBody;
  RenameCourseBody: Sdk.RenameCourseBody;
  AddCourseBody: Sdk.AddCourseBody;
  EditCourseBody: Sdk.EditCourseBody;
  EditedCourse: Sdk.EditedCourse;
  MoveCourseBody: Sdk.MoveCourseBody;
  Folder: Sdk.Folder;
  FolderList: Sdk.FolderList;
  FolderNameBody: Sdk.FolderNameBody;
  SessionStatus: Sdk.SessionStatus;
  SessionListItem: Sdk.SessionListItem;
  SessionList: Sdk.SessionList;
  SessionFailure: Sdk.SessionFailure;
  SessionQuestion: Sdk.SessionQuestion;
  SessionSnapshot: Sdk.SessionSnapshot;
  SessionCourseRef: Sdk.SessionCourseRef;
  SessionElementRef: Sdk.SessionElementRef;
  CreateSessionBody: Sdk.CreateSessionBody;
  SendSessionMessageBody: Sdk.SendSessionMessageBody;
  AnswerSessionQuestionBody: Sdk.AnswerSessionQuestionBody;
  RenameSessionBody: Sdk.RenameSessionBody;
  SessionEvent: Sdk.SessionEvent;
  SessionStreamFrame: Sdk.SessionStreamFrame;
  MaterialProcessing: Sdk.MaterialProcessing;
  MaterialFailure: Sdk.MaterialFailure;
  MaterialListItem: Sdk.MaterialListItem;
  MaterialLimits: Sdk.MaterialLimits;
  MaterialList: Sdk.MaterialList;
  MaterialPart: Sdk.MaterialPart;
  MaterialImage: Sdk.MaterialImage;
  MaterialSnapshot: Sdk.MaterialSnapshot;
  RegisterMaterialBody: Sdk.RegisterMaterialBody;
  RenameMaterialBody: Sdk.RenameMaterialBody;
  MoveMaterialBody: Sdk.MoveMaterialBody;
  MaterialFolder: Sdk.MaterialFolder;
  MaterialFolderList: Sdk.MaterialFolderList;
  ImportStatus: Sdk.ImportStatus;
  ImportSnapshot: Sdk.ImportSnapshot;
  ImportList: Sdk.ImportList;
  RegisterImportBody: Sdk.RegisterImportBody;
  ExportFormat: Sdk.ExportFormat;
  ExportStatus: Sdk.ExportStatus;
  ExportNotices: Sdk.ExportNotices;
  ExportSnapshot: Sdk.ExportSnapshot;
  ExportList: Sdk.ExportList;
  StartExportBody: Sdk.StartExportBody;
  ResourceChanged: Sdk.ResourceChanged;
  NotificationFrame: Sdk.NotificationFrame;
  ConnectionFile: Sdk.ConnectionFile;
};

declare const client: Sdk.RuntimeClient;

describe('runtime SDK types', () => {
  it('prints every named schema as a type equivalent to its TypeBox type', () => {
    expectTypeOf<Checks>().toEqualTypeOf<{ [Name in keyof typeof namedSchemas]: true }>();
    // A schema added to namedSchemas must be listed in SdkTypes too.
    expectTypeOf<keyof SdkTypes>().toEqualTypeOf<keyof typeof namedSchemas>();
  });

  it('expresses the stored generation-run shapes without loss', () => {
    // What `lib/server/generation/run` stores fits the contract as it is.
    expectTypeOf<GenerationRunInput>().toExtend<Sdk.GenerationInput>();
    expectTypeOf<GenerationRunSnapshot>().toExtend<Sdk.GenerationListItem>();
    expectTypeOf<
      GenerationRunSnapshot & { media: Record<string, Sdk.GenerationMediaState> }
    >().toExtend<Sdk.GenerationSnapshot>();
  });

  it('accepts the current study, workspace and report projections', () => {
    expectTypeOf<LearningView>().toExtend<Sdk.PblStudy['view']>();
    expectTypeOf<LearningWorkbench>().toExtend<Sdk.PblWorkspace>();
    expectTypeOf<LearningReport>().toExtend<Sdk.PblReport>();
  });

  it('types the inputs and answers of each operation', () => {
    expectTypeOf<
      Sdk.RuntimeClient['getCapabilities']
    >().returns.resolves.toEqualTypeOf<Sdk.Capabilities>();
    expectTypeOf<
      Sdk.RuntimeClient['startGeneration']
    >().returns.resolves.toEqualTypeOf<Sdk.CommandReceipt>();
    expectTypeOf<
      Sdk.RuntimeClient['cancelGeneration']
    >().returns.resolves.toEqualTypeOf<Sdk.CommandReceipt>();
    expectTypeOf<
      Sdk.RuntimeClient['getGenerationSnapshot']
    >().returns.resolves.toEqualTypeOf<Sdk.GenerationSnapshot>();
    expectTypeOf<
      Sdk.RuntimeClient['streamGenerationEvents']
    >().returns.resolves.toEqualTypeOf<Response>();
    expectTypeOf<Sdk.RuntimeClient['startGeneration']>().parameter(0).toEqualTypeOf<{
      idempotencyKey: string;
      body: Sdk.StartGenerationBody;
    }>();
  });

  it('refuses wrong calls at compile time', () => {
    // Every call is only type-checked, never made.
    const typeOnly = (_: () => unknown) => undefined;

    typeOnly(() => client.getCapabilities());
    typeOnly(() =>
      client.createPblSample({
        idempotencyKey: 'k',
        body: {
          id: 's',
          // @ts-expect-error catalog samples cannot bind a learner-supplied asset
          project: { id: 'sample', version: '1', assetId: 'asset' },
        },
      }),
    );
    typeOnly(() =>
      client.openPblStudy({ idempotencyKey: 'k', body: { courseId: 'course', sceneId: 'scene' } }),
    );
    typeOnly(() =>
      client.openPblStudy({
        idempotencyKey: 'k',
        // @ts-expect-error a scene determines the experience, not a client-supplied engine
        body: { courseId: 'course', sceneId: 'scene', engine: 'other' },
      }),
    );
    typeOnly(() =>
      client.savePblStudy({
        id: 's',
        idempotencyKey: 'k',
        // @ts-expect-error a file save is conditional on the observed content
        body: { revision: 1, path: 'main.py', text: '' },
      }),
    );
    typeOnly(() => client.startGeneration({ idempotencyKey: 'k', body: { requirement: 'r' } }));
    typeOnly(() =>
      client.progressClassroomChat({
        id: 'chat',
        idempotencyKey: 'p',
        // @ts-expect-error playback progress needs the controlling page's credential
        body: { turnSeq: 1, controlSeq: 1, position: null },
      }),
    );
    typeOnly(async () => {
      // @ts-expect-error classroom chat discovery is scoped to one course
      await client.listClassroomChats({ limit: 1 });
      const page = await client.listClassroomChats({ courseId: 'course' });
      expectTypeOf(page).toEqualTypeOf<Sdk.ClassroomChatList>();
      const turn = await client.getClassroomChatSnapshot({ id: 'chat' });
      if (turn.kind === 'discussion') {
        expectTypeOf(turn.discussionActionId).toBeString();
        // @ts-expect-error a course discussion has no learner question
        void turn.question;
      }
    });
    typeOnly(async () => {
      const page = { turnSeq: 1, controlSeq: 1, controllerToken: 'a'.repeat(43) };
      const source = { seq: 3, event: 0 };
      const body = { ...page, source };
      // @ts-expect-error a publication is an idempotent command
      await client.publishClassroomWhiteboard({ id: 'chat', body });
      const receipt = await client.publishClassroomWhiteboard({
        id: 'chat',
        idempotencyKey: 'publish',
        body,
      });
      const frame = await client.getClassroomWhiteboardFrame({
        id: 'chat',
        frameSeq: String(receipt.seq),
      });
      expectTypeOf(frame).toEqualTypeOf<Sdk.ClassroomWhiteboardFrame>();
      if (frame.kind === 'publication') {
        await client.progressClassroomChat({
          id: 'chat',
          idempotencyKey: 'confirm',
          body: {
            ...page,
            position: null,
            frame: { publicationSeq: receipt.seq, digest: frame.digest, kind: 'prepared' },
          },
        });
      }
      // @ts-expect-error the exact frame must be identified
      await client.getClassroomWhiteboardFrame({ id: 'chat' });
      await client.progressClassroomChat({
        id: 'chat',
        idempotencyKey: 'text',
        body: { ...page, position: null },
      });
    });
    // @ts-expect-error a command needs its Idempotency-Key
    typeOnly(() => client.startGeneration({ body: { requirement: 'r' } }));
    // @ts-expect-error requirement is required
    typeOnly(() => client.startGeneration({ idempotencyKey: 'k', body: {} }));
    typeOnly(() =>
      client.startGeneration({
        idempotencyKey: 'k',
        // @ts-expect-error outlineReview is one of wait, countdown, auto
        body: { requirement: 'r', outlineReview: 'later' },
      }),
    );
    typeOnly(() =>
      client.startGeneration({
        idempotencyKey: 'k',
        // @ts-expect-error a preset roster names agentIds, not presetAgentIds
        body: { requirement: 'r', agents: { mode: 'preset', presetAgentIds: [] } },
      }),
    );
    // @ts-expect-error a generation operation needs its id
    typeOnly(() => client.getGenerationSnapshot({}));
    typeOnly(() =>
      client.confirmGenerationOutline({
        id: 'x',
        idempotencyKey: 'k',
        // @ts-expect-error outlineRevision is a number
        body: { outlineRevision: '1' },
      }),
    );
    // @ts-expect-error afterSeq is a number
    typeOnly(() => client.streamNotifications({ afterSeq: '3' }));
    // @ts-expect-error no such operation
    typeOnly(() => client.deleteGeneration({ id: 'x' }));

    typeOnly(async () => {
      const receipt = await client.retryGeneration({ id: 'x', idempotencyKey: 'k', body: {} });
      // @ts-expect-error a receipt carries no outline; read the snapshot
      void receipt.outline;
      const snapshot = await client.getGenerationSnapshot({ id: 'x' });
      // @ts-expect-error states are a closed set
      const state: 'running' = snapshot.state;
      void state;
    });
  });
});
