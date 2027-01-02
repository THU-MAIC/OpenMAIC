import { readFileSync, readdirSync } from 'node:fs';
import { createInstance } from 'i18next';
import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { installedProject } from '@/lib/server/pbl-v3/catalog';
import { markStageOpened, startOrchestration } from '@/lib/pbl/v3/domain/orchestration/transition';
import { continueActionLabel, stageCompletionCopy } from '@/lib/pbl/v3/presentation';
import { visibleProductLabels } from '@/lib/server/pbl-v3/ui-labels';
import { teachingProductContext } from '@/lib/server/pbl-v3/product-context';
import { stageSkill } from '@/lib/server/pbl-v3/skills';
import type { TeachingPromptInput } from '@/lib/server/pbl-v3/teaching-prompt';

const definition = installedProject({ id: 'greeting-python', version: '1.0.0' }).definition;
function fixture(index: number): TeachingPromptInput {
  const state = startOrchestration(definition).state;
  state.position.stageIndex = index;
  const milestone = definition.milestones[0]!;
  const stage = milestone.stages[index]!;
  return {
    definition,
    stage,
    milestone,
    role: 'agent' in stage ? stage.agent : 'mentor',
    stageKey: `${milestone.id}:${index}`,
    collected: state.collected[milestone.id]!,
    skill: { ...stageSkill(stage), documents: [] },
    communication: { uiLocale: 'zh-CN', responseLanguage: null },
    workspace: {
      state,
      evaluation: null,
      environment: { state: 'running', ready: true },
      observedFiles: [],
      completeFileList: false,
      buildAvailable: true,
      tools: [],
    },
  };
}

describe('learner-facing actions', () => {
  it('localizes the plan step and names the same quiz in the workbench, report, and share card', () => {
    const english = JSON.parse(readFileSync('lib/i18n/locales/en-US.json', 'utf8')).pblV3;
    for (const file of readdirSync('lib/i18n/locales').filter((name) => name.endsWith('.json'))) {
      const { pblV3: copy } = JSON.parse(readFileSync(`lib/i18n/locales/${file}`, 'utf8'));
      if (file !== 'en-US.json') {
        expect(copy.journey.steps.plan).not.toBe(english.journey.steps.plan);
        expect(copy.journey.steps.planImplementation).not.toBe(
          english.journey.steps.planImplementation,
        );
      }
      if (file === 'zh-CN.json') expect(copy.journey.steps.planImplementation).toBe('制定实施计划');
      expect(copy.stageNames.quiz).toBe(copy.journey.steps.quiz);
      expect(copy.share.quizLabel).toBe(copy.journey.steps.quiz);
    }
  });

  it('gives every four-stage learner and role the same localized action for each destination', async () => {
    const steps = ['learnAndDecide', 'planImplementation', 'implementAndTest', 'recapAndQuiz'];
    const state = fixture(0).workspace!.state;
    state.journey = 'four-stage';
    for (const file of readdirSync('lib/i18n/locales').filter((file) => file.endsWith('.json'))) {
      const locale = file.slice(0, -5);
      const strings = JSON.parse(readFileSync(`lib/i18n/locales/${file}`, 'utf8'));
      const i18n = createInstance();
      await i18n.init({ lng: locale, resources: { [locale]: { translation: strings } } });
      const { plan, implementAndTest, recapAndQuiz } = strings.pblV3.journey.advance;
      for (const [index, next] of steps.slice(1).entries()) {
        state.position.stageIndex = index;
        const view = {
          state,
          milestones: [{ id: 'first', title: 'First', optional: false, stages: steps }],
        };
        const action = continueActionLabel(view, i18n.t);
        expect(action).toBe(visibleProductLabels(locale, next, false, false, true).continue);
        expect(action).toBe([plan, implementAndTest, recapAndQuiz][index]);
        if (locale === 'zh-CN')
          expect(action).toBe(['生成项目计划', '按计划开始实现', '进入复盘与小测'][index]);
      }
    }
  });

  it('uses the same real destination label in Chinese UI hints and live Agent context for every step', async () => {
    const zh = JSON.parse(readFileSync('lib/i18n/locales/zh-CN.json', 'utf8'));
    const i18n = createInstance();
    await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } } });
    expect(visibleProductLabels('zh-CN')).toMatchObject({
      task: '当前任务',
      submitDecision: '提交决策',
      runTests: '运行测试',
      submitQuiz: '提交答案',
    });
    const expected = [
      '进入讨论并提交决策',
      '进入理解与审阅计划',
      '进入理解与审阅实现',
      '进入测试与修复',
      '进入小测',
      '进入复盘本阶段',
      // The last step of the only milestone ends the project.
      '完成项目',
    ];
    for (let index = 0; index < expected.length; index++) {
      const input = fixture(index);
      const view = {
        actions: ['next'],
        state: input.workspace!.state,
        milestones: [
          {
            ...input.milestone,
            stages: ['teaching', 'dialogue', 'plan', 'code', 'tests', 'quiz', 'recap'],
          },
        ],
      };
      const action = continueActionLabel(view, i18n.t);
      expect(action).toBe(expected[index]);
      expect(
        stageCompletionCopy({ ...view, actions: [] }, i18n.t, false).instruction,
      ).toBeUndefined();
      expect(stageCompletionCopy(view, i18n.t, true).instruction).toBeUndefined();
      const classic = stageCompletionCopy(view, i18n.t, false);
      expect(classic.instruction).toContain(`“${action}”`);
      expect(classic.afterMention).toBeUndefined();
      const onBoard = stageCompletionCopy(
        { ...view, explainBoard: { whiteboard: null, lastSeq: null, pages: [] } },
        i18n.t,
        false,
      );
      expect(onBoard.instruction).toBe(classic.instruction);
      expect(onBoard.afterMention?.label).toBe(index < expected.length - 1 ? action : undefined);
      const context = teachingProductContext({ ...input, uiLocale: 'zh-CN' });
      expect(context.visibleLabels.continue).toBe(action);
      expect(context.labels.continue.zh).toBe(action);
      expect(i18n.t('pblV3.journey.ready', { action })).toContain(`“${action}”`);
      expect(i18n.t('pblV3.testResult.hints.passed', { action })).toContain(`“${action}”`);
    }
    // Historical completion messages must not claim a button for a different/current stage.
    expect(i18n.t('pblV3.journey.completionHandoff')).toBe('本环节已完成。');
    // The Agent is told the button is showing only once the host has recorded the tutor's opening.
    const waiting = fixture(0);
    expect(teachingProductContext({ ...waiting, uiLocale: 'zh-CN' }).current.exit).toMatchObject({
      label: expected[0],
      showing: false,
    });
    const opened = fixture(0);
    opened.workspace!.state = markStageOpened(definition, opened.workspace!.state).state;
    expect(teachingProductContext({ ...opened, uiLocale: 'zh-CN' }).current.exit).toMatchObject({
      label: expected[0],
      showing: true,
    });
  });

  it('ends the last milestone with the finish action and keeps older views on the generic one', () => {
    const input = fixture(6);
    const t = (key: string) => key;
    // A view that carries no milestone list cannot tell where the project ends.
    expect(continueActionLabel({ state: input.workspace!.state }, t)).toBe('pblV3.next');
    expect(
      continueActionLabel(
        {
          state: input.workspace!.state,
          milestones: [
            {
              ...input.milestone,
              stages: ['teaching', 'dialogue', 'plan', 'code', 'tests', 'quiz', 'recap'],
            },
          ],
        },
        t,
      ),
    ).toBe('pblV3.journey.finishProject');
    expect(visibleProductLabels('unknown').continue).toBe(visibleProductLabels('en-US').continue);
    expect(visibleProductLabels('unknown', undefined, false, true).continue).toBe(
      visibleProductLabels('en-US', undefined, false, true).continue,
    );
  });

  it('names the next milestone in the recap action, ready hint, and Agent context', async () => {
    const zh = JSON.parse(readFileSync('lib/i18n/locales/zh-CN.json', 'utf8'));
    const i18n = createInstance();
    await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } } });
    const input = fixture(6);
    const second = { ...input.milestone, id: 'second', title: 'Second milestone' };
    const milestones = [input.milestone, second];
    const view = {
      state: input.workspace!.state,
      milestones: milestones.map((milestone) => ({
        ...milestone,
        stages: ['teaching', 'dialogue', 'plan', 'code', 'tests', 'quiz', 'recap'],
      })),
    };
    const action = continueActionLabel(view, i18n.t);
    expect(action).toBe('进入下一阶段');
    expect(i18n.t('pblV3.journey.ready', { action })).toBe(
      '本环节已就绪，“进入下一阶段”按钮已可用。',
    );
    const context = teachingProductContext({
      ...input,
      definition: { ...input.definition, milestones },
      uiLocale: 'zh-CN',
    });
    expect(context.visibleLabels.continue).toBe(action);
    expect(context.labels.continue).toEqual({ en: 'Enter next milestone', zh: action });
  });

  it('keeps existing locale fallbacks structurally compatible with dynamic action names', async () => {
    for (const locale of [
      'ar-SA',
      'de-DE',
      'en-US',
      'es-MX',
      'fr-FR',
      'it-IT',
      'ja-JP',
      'ko-KR',
      'pt-BR',
      'ru-RU',
      'vi-VN',
      'zh-TW',
    ]) {
      const data = JSON.parse(readFileSync(`lib/i18n/locales/${locale}.json`, 'utf8'));
      const i18n = createInstance();
      await i18n.init({ lng: locale, resources: { [locale]: { translation: data } } });
      const input = fixture(0);
      const action = continueActionLabel(
        {
          state: input.workspace!.state,
          milestones: [{ ...input.milestone, stages: ['teaching', 'dialogue'] }],
        },
        i18n.t,
      );
      expect(action).toBe(visibleProductLabels(locale, 'dialogue').continue);
      expect(i18n.t('pblV3.journey.ready', { action })).toContain(action);
      expect(i18n.t('pblV3.journey.ready', { action })).not.toContain('{{action}}');
      // The button that ends the project has the same name in the interface and for the Agent.
      const last = fixture(6);
      const finish = continueActionLabel(
        {
          state: last.workspace!.state,
          milestones: [
            {
              ...last.milestone,
              stages: ['teaching', 'dialogue', 'plan', 'code', 'tests', 'quiz', 'recap'],
            },
          ],
        },
        i18n.t,
      );
      expect(finish).toBe(data.pblV3.journey.finishProject);
      expect(finish).not.toBe(data.pblV3.next);
      expect(visibleProductLabels(locale, undefined, false, true).continue).toBe(finish);
      expect(teachingProductContext({ ...last, uiLocale: locale }).visibleLabels.continue).toBe(
        finish,
      );
    }
  });
});
