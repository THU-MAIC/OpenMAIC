import { expect, it } from 'vitest';
import { authorPart } from '@/lib/server/pbl-v3/generation/parts';
import { compileSource, putPart } from '@/lib/server/pbl-v3/generation/source';
import { authorSource } from './author-fixture';
import {
  authorRequest,
  pageNeedsModel,
  projectIntent,
  recommendsCoding,
  requestsProjectModel,
} from '@/lib/server/pbl-v3/generation/intent';

// These multilingual fixtures exercise language-specific intent patterns,
// including word order, negation and the boundary between a lesson and a product.
it.each([
  '给我一门面向初学者的 Python 编程课程，包含 V3 编程项目，主题是抽牌',
  '写一门关于函数的课程，最后有个 v3 项目',
  '用 Python 开发一个小游戏',
  '先讨论设计方案，随后用 Python 实现可运行的网页应用',
  '第一节做角色扮演模拟客户需求，第二节用 Python 实现网页计算器',
  '先分析报告，再做一个 V3 编程项目',
  'Python 入门，做一个编程项目，先讲解项目需求，然后制作一个计算器',
  '教我 Python，最后做个可运行的抽牌小游戏',
  '请用 Python 写个计时器，能在浏览器运行',
  '写一个能计算找零的 Python 小游戏',
  'Python 基础，学习列表，能构建一个简单的网页游戏',
  '请教我从零开发一个可交互的小游戏',
  'Teach me how to build a web app',
  'Create a course on how to build an interactive calculator',
  '创建 Python 课程，要 V3 项目，不需要登录，项目是抽牌',
  '需要一个 V3 编程项目，不要角色扮演',
  '要 v3 项目，不用第三方库，项目是一个小游戏',
  'Java 编程课程，最后有一个项目',
  'Teach Python, build an interactive calculator',
  'Create a beginner programming course with a project',
  'A V3 PBL project about astronomy',
  'Java プログラミング プロジェクト',
])('offers project authoring for %s', (request) => {
  expect(projectIntent(request)).toBe('coding');
});

it.each([
  '给我一门面向初学者的 Python 编程课程',
  '介绍 C++ 项目',
  '做一节Python课，讲讲装饰器',
  '做一门Java入门课，解释一下容器',
  '编程课，不要再生成一个项目',
  'Python 编程，写两道小练习',
  '产品设计项目，用分步任务做一份报告',
  'Python 项目管理，介绍工作流程',
  'Python 项目讲解',
  'Python 课，讲解一个开源项目',
  'Java 项目经理的情景模拟',
  '面试课，用角色扮演练习 Python 项目介绍',
  'Python 编程，不需要项目',
  'V2 项目，练习 Python',
  '改成分步任务，用 Python 制作一个网页计算器',
  'Python 项目，不写代码',
  'JavaScript course with a project',
  'Teach a Java class without a programming project',
  'No PBL, explain Python loops',
  'A role-play project about a programming interview',
  'A project on product design',
  'Python project management',
  'A short coding exercise',
  '制作一个可交互的小游戏原型，用 Figma 完成',
  '产品设计，做一个小游戏策划案',
  'JavaScript 课，做一个小游戏',
  'Python coding basics. Include a quiz.',
])('preserves ordinary course generation for %s', (request) => {
  expect(projectIntent(request)).not.toBe('coding');
});

it('uses only the active course request across workbench turns', () => {
  const start = projectIntent('教我 Python');
  expect(start).toBe('programming');
  const coding = projectIntent('加一个可以运行的计时器项目', start);
  expect(coding).toBe('coding');
  expect(projectIntent('好，继续', coding)).toBe('coding');
  expect(projectIntent('不要项目了，改做英语听力课', coding)).toBe('ordinary');
  expect(projectIntent('创建一门世界历史课', coding)).toBe('ordinary');
  expect(projectIntent('Build another course on geology', coding)).toBe('ordinary');
  expect(projectIntent('取消项目', coding)).toBe('ordinary');
});

it.each([
  ['教我 Python', '阅读一份可运行的程序，提交报告', false],
  ['教我 Python', '用 Python 写函数统计分数，在浏览器中展示结果', true],
  ['入门 Python，不用 Flask，只用标准库', '实现一个网页小程序', true],
  ['入门 Python，不要角色扮演', '制作一个计算器', true],
  ['产品设计', '制作一个小游戏原型', false],
  ['教我 Python', '讨论一个可运行的计算器', false],
  ['教我 Python', '阅读 Python 计算器示例，分组解释其实现原理，口头分享', false],
  ['教我 Python', '分析现有的程序如何实现一个计时器', false],
  ['教我 Python', '先讨论设计方案，再用 Python 实现一个可运行的计算器', true],
  ['教我 Python', '提出实现一个小游戏的设计方案', false],
  ['教我 Python', '编写一份小游戏开发计划', false],
  ['教我 Python', '用 JavaScript 构建一个网页应用', false],
  ['教我 Python', '用 Python 写函数输出两个数字相加的结果', false],
])('checks the actual task within a course (%s, %s)', (request, title, expected) => {
  const page = {
    id: 'p',
    type: 'pbl' as const,
    order: 1,
    title,
    description: title,
    keyPoints: [],
    pblConfig: { projectTopic: title, projectDescription: title, targetSkills: [] },
  };
  expect(recommendsCoding(request, page)).toBe(expected);
});

it('only requests the managed capability for live features of the product', () => {
  expect(requestsProjectModel('可以调用AI来结合用户的问题给出解析')).toBe(true);
  expect(requestsProjectModel('Python 项目，必须调用真实模型')).toBe(true);
  expect(requestsProjectModel('Build an AI-powered study tool')).toBe(true);
  expect(requestsProjectModel('AI 概念入门，做个小游戏')).toBe(false);
  expect(requestsProjectModel('继续生成', true)).toBe(true);
  expect(requestsProjectModel('取消 AI 解读，只做计算', true)).toBe(false);
  expect(requestsProjectModel('创建一门新的物理课', true)).toBe(false);
});

it('keeps author requests and other products from enabling the managed model', () => {
  const page = { title: 'Python 计数器', description: '统计输入数字' };
  expect(pageNeedsModel('请用AI帮我生成一门 Python 课程，做个计算器', page)).toBe(false);
  expect(pageNeedsModel('创建一门 AI 生成内容基础课程，做个 Python 计数器', page)).toBe(false);
  const multiple = '制作两个项目，一个计数器，一个调用 AI 分析成绩';
  expect(pageNeedsModel(multiple, page)).toBe(false);
  expect(pageNeedsModel('需要 AI 点评', page, true)).toBe(false);
  expect(
    pageNeedsModel('需要 AI 点评', { ...page, description: '调用 AI 点评本次结果' }, true),
  ).toBe(true);
  expect(pageNeedsModel(multiple, { ...page, description: '调用 AI 分析成绩' })).toBe(true);
  expect(
    pageNeedsModel('请用AI对当前结果做分析', { ...page, description: '取消AI分析，使用本地规则' }),
  ).toBe(false);
  expect(pageNeedsModel('不要调用 AI', { ...page, description: '使用 AI 分析成绩' })).toBe(false);
});

it.each([
  ['改成分步任务', '改回动手编程'],
  ['改成情景模拟', '换回动手编程'],
  ['改成普通项目，不写代码', '动手编程'],
  ['switch to guided tasks', 'switch back to Build with code'],
])('can restore the prior coding draft and AI requirement after %s', (off, on) => {
  const current = authorRequest('创建 Python 编程项目，调用 AI 解读结果');
  const paused = authorRequest('继续', authorRequest(off, current));
  expect(paused.mode).toBe('practice');
  expect(authorRequest(on, paused)).toEqual({ mode: 'coding', needsModel: true });
  expect(authorRequest('不要动手编程', paused).mode).toBe('practice');
  expect(authorRequest(on, authorRequest('创建一门英语课', paused)).mode).not.toBe('coding');
  expect(authorRequest(on, authorRequest('制作一个普通项目')).mode).not.toBe('coding');
});

it('separates instruction, product requirements and explicit choices across turns', () => {
  const start = authorRequest('讲解 AI 生成内容的原理，再用 Python 制作一个网页计算器');
  expect(start.mode).toBe('coding');
  expect(start.needsModel).toBeFalsy();
  const ai = authorRequest('用 AI 解读计算结果', start);
  expect(ai.needsModel).toBe(true);
  const removed = authorRequest('继续', authorRequest('取消 AI 解读', ai));
  expect(removed.needsModel).toBe(false);
  expect(authorRequest('另一个项目是 Python 计数器', ai).needsModel).toBeFalsy();
  expect(
    authorRequest('制作两个 Python 项目，一个 AI 对话练习器，一个计数器').needsModel,
  ).toBeUndefined();
  expect(
    authorRequest('先用 Python 做计算器，再做一个能调用 AI 的简历点评工具').needsModel,
  ).toBeUndefined();
  expect(authorRequest('做两个 Python 编程项目，全部禁止调用 AI').needsModel).toBe(false);
  expect(authorRequest('把这一页改为分步任务').mode).toBe('practice');
  expect(authorRequest('动手编程', authorRequest('分步任务')).mode).not.toBe('coding');
});

it.each([
  ['先讲 AI 生成内容的原理，再实现计数器', false],
  ['Discuss AI analysis, then build a Python app', false],
  ['做一个 AI 简历点评工具', true],
  ['开发一个 AI 对话练习器', true],
  ['用 Python 开发一个 AI 学习助手', true],
  ['让 AI 自动解释本次结果', true],
  ['点击按钮后调用 AI 分析本次结果', true],
])('distinguishes a live model feature from a lesson in %s', (text, needed) => {
  expect(requestsProjectModel(text)).toBe(needed);
});

it.each([
  ['用 AI 帮我生成一门 Python 课，最后做个计算器', '统计数量', false],
  ['先讲 AI 生成内容的原理，最后用 Python 实现可运行的网页计算器', '统计数量', false],
  ['不要调用 AI', '调用 AI 点评计算结果', false],
  ['做两个 Python 编程项目，全部禁止调用 AI。', '实现一个 Python 计算器，调用 AI 点评结果', false],
  [
    '做两个 Python 项目，一个调用 AI 分析，一个不要调用 AI',
    '实现一个 Python 计算器，调用 AI 点评结果',
    true,
  ],
  ['制作两个 Python 项目，一个 AI 对话练习器，一个计算器', '统计数量', false],
  ['制作两个 Python 项目，一个 AI 对话练习器，一个计算器', '调用 AI 点评计算结果', true],
  ['做一个 AI 点评工具，另一个项目做网页计算器', '统计数量', false],
  ['先用 Python 做计算器，再做一个能调用 AI 的简历点评工具', '用 Python 做一个计算器', false],
  [
    '先用 Python 做计算器，再做一个能调用 AI 的简历点评工具',
    '用 Python 开发一个 AI 简历点评工具',
    true,
  ],
  ['完成计算后调用 AI 解读结果', '统计数量', true],
])(
  'binds only the relevant product capability to the compiled package (%s, %s)',
  async (request, description, expected) => {
    const source = authorSource();
    const design = await authorPart(
      {},
      'design',
      '',
      {
        request,
        page: { title: 'Calculator', description, keyPoints: [], order: 2 },
      },
      async () =>
        JSON.stringify({ mode: 'coding', ...source.design, ...(!expected && { model: true }) }),
    );
    const draft = putPart({}, 'design', design);
    expect(draft.design?.model === true).toBe(expected);
    const { project } = compileSource({ ...source, design: draft.design });
    const runtime = project.coursePackage?.descriptor.runtime;
    expect(runtime?.model === true).toBe(expected);
    expect(runtime?.offline === true).toBe(!expected);
  },
);
