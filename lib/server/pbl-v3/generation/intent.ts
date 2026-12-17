/**
 * A hint for the existing planner, never a requirement to create a project.
 * Only look at learner requests, not attached materials or model output.
 * In the workbench the learner can describe the subject and the deliverable
 * in separate turns. A fresh course or a refusal ends the previous request.
 */
export type ProjectIntent = 'ordinary' | 'programming' | 'coding';

export function projectIntent(
  request: string,
  previous: ProjectIntent = 'ordinary',
): ProjectIntent {
  const text = request.normalize('NFKC').toLowerCase();
  const declines =
    /(?:不需要|不含|不要|无需|不做|不加|不写|不包含|去掉|取消|不涉及|不要求|不用)(?:再|任何|做|加入?|写|有|包含|生成|一个|的|\s){0,8}(?:编程|代码|项目|pbl|v3)|\b(?:no|without|avoid|skip|do not|don't)\s+(?:(?:a|any|add|create|include|programming|coding|runnable)\s+)*(?:projects?|pbl|coding|code|programming|v3)\b/;
  if (declines.test(text)) return 'ordinary';
  const project =
    /项目|專案|编程作品|プロジェクト|프로젝트|\b(?:pbl|projects?|projet|proyecto|projeto|projekt)\b/.test(
      text,
    );
  if (project && /\bv3\b/.test(text)) return 'coding';
  if (
    /(?:角色扮演|情[景境]模拟|模拟面试|面试模拟|普通项目|分步任务|\brole[ -]?play(?:ing)?\b|\bguided tasks\b|\bv2\b)/.test(
      text,
    )
  )
    return 'ordinary';
  if (
    /项目管理|项目经理|项目(?:的)?(?:讲解|分析|复盘|汇报)|(?:讲解|分析|复盘|阅读|介绍)[^,。!?]{0,12}(?:项目|源码)|\b(?:project management|project manager|code review|walkthrough)\b/.test(
      text,
    )
  )
    return 'ordinary';

  const freshCourse =
    /(?:创建|新建|生成|另|换|改做|做一|设计)[^,。!?]{0,24}(?:课|课程)|\b(?:create|make|new|another|different|build)\b[^,.!?]{0,36}\b(?:lesson|course|class)\b/.test(
      text,
    );
  const context = freshCourse ? 'ordinary' : previous;
  const programming =
    /编程|动手编码|写代码|程式[设設][计計]|寫程式|プログラミング|프로그래밍|\b(?:python[23]?|java|code|coding|programming|programar|programmation)\b/.test(
      text,
    );
  const product =
    /(?:制作|做一[个款套]|开发|实现|编写|搭建)[^课,。!?]{0,20}(?:程序|应用|工具|游戏|网页|网站|系统|器)|\b(?:build|make|create|implement|develop)\b[^,.!?]{0,35}\b(?:app|application|tool|game|calculator|website|program)\b/.test(
      text,
    );
  if ((programming || context !== 'ordinary') && (project || product)) return 'coding';
  if (context === 'coding') return context;
  return programming ? 'programming' : context;
}
