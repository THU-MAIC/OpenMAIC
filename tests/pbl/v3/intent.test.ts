import { expect, it } from 'vitest';
import { projectIntent, recommendsCoding } from '@/lib/server/pbl-v3/generation/intent';

it.each([
  '给我一门面向初学者的 Python 编程课程，包含 V3 编程项目，主题是抽牌',
  '写一门关于函数的课程，最后有个 v3 项目',
  '用 Python 开发一个小游戏',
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
