import type { SceneOutline } from '@/lib/types/generation';

/**
 * A hint for the existing planner, never a requirement to create a project.
 * Only look at learner requests, not attached materials or model output.
 * In the workbench the learner can describe the subject and the deliverable
 * in separate turns. A fresh course or a refusal ends the previous request.
 */
export type ProjectIntent = 'ordinary' | 'programming' | 'coding';

const freshCourse =
  /(?:创建|新建|生成|另|换|改做|做一|设计)[^,。!?]{0,24}(?:课|课程)|\b(?:create|make|new|another|different|build)\b[^,.!?]{0,36}\b(?:lesson|course|class)\b/;

function requestsPractice(request: string): boolean {
  return /(?<!不要|无需|不用|不做|不改成)(?:角色扮演|情[景境]模拟|模拟面试|面试模拟|普通项目|分步任务|\brole[ -]?play(?:ing)?\b|\bguided tasks\b|\bv2\b)/i.test(
    request.normalize('NFKC'),
  );
}

function requestIntent(
  request: string,
  previous: ProjectIntent = 'ordinary',
): ProjectIntent | 'excluded' {
  const text = request.normalize('NFKC').toLowerCase();
  const declines =
    /(?:不需要|不含|不要|无需|不做|不加|不写|不包含|去掉|取消|不涉及|不要求|不用)(?:再|任何|做|加入?|写|有|包含|生成|一个|的|\s){0,8}(?:编程|代码|项目|pbl|v3)|\b(?:no|without|avoid|skip|do not|don't)\s+(?:(?:a|any|add|create|include|programming|coding|runnable)\s+)*(?:projects?|pbl|coding|code|programming|v3)\b/;
  if (declines.test(text)) return 'excluded';
  if (nonCodingTask.test(text) || unsupportedRuntime.test(text)) return 'excluded';
  if (otherLanguage.test(text) && !supportedLanguage.test(text)) return 'excluded';
  const project =
    /项目|專案|编程作品|プロジェクト|프로젝트|\b(?:pbl|projects?|projet|proyecto|projeto|projekt)\b/.test(
      text,
    );
  if (requestsPractice(text)) return 'excluded';
  if (project && /\bv3\b/.test(text)) return 'coding';
  if (
    /项目管理|项目经理|项目(?:的)?(?:讲解|分析|复盘|汇报)|(?:讲解|分析|复盘|阅读|介绍)[^,。!?]{0,12}(?:项目|源码)|\b(?:project management|project manager|code review|walkthrough)\b/.test(
      text,
    )
  )
    return 'excluded';

  const context = freshCourse.test(text) ? 'ordinary' : previous;
  const programming =
    /编程|动手编码|写代码|程式[设設][计計]|寫程式|プログラミング|프로그래밍|\b(?:python[23]?|java|code|coding|programming|programar|programmation)\b/.test(
      text,
    );
  const hasContext = programming || context !== 'ordinary';
  if (project && hasContext) return 'coding';
  if (buildsProduct(text) && (hasContext || interactiveProduct.test(text))) return 'coding';
  if (context === 'coding') return context;
  return programming ? 'programming' : context;
}

const nonCodingTask =
  /策划案|开发计划|设计方案|(?:界面|游戏|网页|交互|产品)原型|(?:只|仅|只需|仅需)(?:提交|撰写|写一份)[^,。!?\n]{0,8}(?:报告|方案|文档|原型)|(?:阅读|讨论|分析)[^。!?\n]{0,30}(?:报告|文档)|\b(?:figma|wireframe|design brief|project proposal)\b/;
const unsupportedRuntime =
  /(?<!(?:不用|不装|无需|不要|不依赖|without)\s*)\b(?:django|flask|pygame|spring boot|unity|node\.?js|react native)\b|(?:必须|务必|强制|must |requires? )[^,。!?\n]{0,16}(?:联网|外部服务|真实.{0,5}接口|调用\s*api|external api|live api)/;
const otherLanguage = /\b(?:javascript|typescript|swift|kotlin|rust|ruby|php)\b|c\+\+/;
const supportedLanguage = /\b(?:python[23]?|java)\b/;
const interactiveProduct =
  /可运行|可交互|网页应用|小游戏|小程序|计时器|计算器|\b(?:interactive|runnable|web app|calculator|timer)\b/;
function buildsProduct(text: string) {
  return /(?:制作|做一?[个款套]|写一?[个款套]|开发|实现|完成一[个款套]|编写|构建|搭建)[^课,。!?]{0,30}(?:程序|应用|工具|游戏|网页|网站|系统|器)|\b(?:build|make|create|implement|develop|write)\b[^,.!?]{0,40}\b(?:app|application|tool|game|calculator|timer|website|program)\b/.test(
    text,
  );
}

export function projectIntent(
  request: string,
  previous: ProjectIntent = 'ordinary',
): ProjectIntent {
  const intent = requestIntent(request, previous);
  return intent === 'excluded' ? 'ordinary' : intent;
}

// A course-level hint only scopes the planner instructions. The planner can
// also choose a coding deliverable inside a course that never asked for PBL.
// Decide once, on a newly planned page, never on an edit or a stored project.
export function recommendsCoding(request: string, page: SceneOutline): boolean {
  const config = page.pblConfig;
  if (page.type !== 'pbl' || !config || config.scenarioRoleplay) return false;
  const intent = requestIntent(request);
  if (intent === 'excluded') return false;
  const task = [page.title, page.description, config.projectTopic, config.projectDescription]
    .filter((s) => typeof s === 'string')
    .join('\n')
    .normalize('NFKC')
    .toLowerCase();
  if (unsupportedRuntime.test(task) || nonCodingTask.test(task)) return false;
  if (otherLanguage.test(task) && !supportedLanguage.test(task)) return false;
  if (/无需编程|不用写代码|no coding|without code/.test(task)) return false;

  // Respect an explicit structured choice with programming context. A page
  // that only describes a discussion, design or report has no such evidence.
  const code =
    supportedLanguage.test(task) || /编程|代码|程序设计|\b(?:coding|programming)\b/.test(task);
  if (config.recommendedMode === 'coding') return code || intent !== 'ordinary';
  if (config.recommendedMode === 'practice' && !/离线|本地规则|本地模板|offline/.test(task))
    return false;

  // A missing field must not discard an actual implementation task.
  if (intent === 'ordinary' && !code) return false;
  if (buildsProduct(task)) return true;
  const implementation =
    /动手编程|编程项目|编写代码|写函数|实现|开发|coding project|programming project|\b(?:implement|program|develop)\b/.test(
      task,
    );
  return (
    implementation &&
    (interactiveProduct.test(task) ||
      /浏览器|交互界面|可视化|browser|web interface|编程项目|coding project/i.test(task))
  );
}

export function projectModelEnabled() {
  return !!process.env.OPENMAIC_PROJECT_MODEL_TEMPLATE?.trim();
}

// Distinguish a feature of one product from a lesson about AI or an
// instruction to the course author. For multiple products, use each page.
const declinesModel =
  /(?:不要|不需要|无需|不用|不接入|不调用|禁止|去掉|取消)[^,。!?\n]{0,10}(?:ai|大模型|模型调用)|\b(?:no|without|disable|remove) (?:live )?(?:ai|llm)\b/i;
const severalProjects =
  /(?:[两二三四五六七八九多]|[2-9])个(?:编程|可运行的?)?(?:项目|作品)|\b(?:two|three|multiple|several|[2-9]) (?:coding |programming )?projects?\b/i;
const anotherProject =
  /(?:另一个|再做一个|第二个)(?:编程)?(?:项目|作品)|\banother (?:coding |programming )?project\b/i;

export function requestsProjectModel(text: string, previous = false): boolean {
  const request = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(
      /(?:请)?(?:用|使用|通过|让|借助)\s*(?:ai|大模型)\s*(?:帮我|为我|给我)?(?:创建|生成|制作|设计|写)[^,。!?\n]{0,16}(?:课|教程|教材)|\b(?:use|using) (?:an? )?ai to (?:create|make|generate|write) (?:an? )?(?:course|lesson)\b/g,
      '',
    );
  if (declinesModel.test(request) || severalProjects.test(request)) return false;
  return (
    (previous && !freshCourse.test(text.toLowerCase()) && !anotherProject.test(text)) ||
    /(?:调用|接入|使用|用|通过|请求|借助|结合|让|由|连接|集成)\s*(?:实时|真实|在线|内置|平台提供的)?\s*(?:ai|大模型|语言模型|模型|llm)(?!\s*(?:帮我|为我|给我|制作课|创建课|生成课|备课|写课))|(?:ai|大模型|llm)\s*(?:来|实时|自动|进行|辅助)?\s*(?:解读|分析|解析|解答|回答|建议|点评|推荐|反馈|助手|问答|对话|聊天|生成(?!内容基础|课程|教材|课件)|调用|评分|功能)|\b(?:ai[- ]powered|(?:use[sd]?|using|call[sd]?|with|integrate)\s+(?:an? |the )?(?:live |real )?(?:ai|llm|language model)|ai (?:feedback|analysis|assistant|interpretation|explanation))\b/.test(
      request,
    )
  );
}

export function pageNeedsModel(
  request: string,
  page?: Pick<SceneOutline, 'title' | 'description' | 'pblConfig'>,
) {
  const config = page?.pblConfig;
  const content = [
    page?.title,
    page?.description,
    config?.projectTopic,
    config?.projectDescription,
  ].join('\n');
  if (declinesModel.test(request) || declinesModel.test(content)) return false;
  return requestsProjectModel(content) || requestsProjectModel(request);
}

type AuthorRequest = { mode: ProjectIntent | 'practice'; needsModel: boolean };

// Only a previously requested coding project can be resumed by its UI label.
// Replaying the same user messages on worker recovery yields the same choice.
export function authorRequest(
  text: string,
  previous: AuthorRequest = { mode: 'ordinary', needsModel: false },
): AuthorRequest {
  const request = text.normalize('NFKC').toLowerCase();
  const newTask = freshCourse.test(request) || anotherProject.test(request);
  const returning = previous.mode === 'practice' && !newTask;
  const mode = projectIntent(request, previous.mode === 'practice' ? 'ordinary' : previous.mode);
  const useCode =
    /动手编[程码]|\bbuild with code\b/.test(request) &&
    !/(?:不要|取消|不用|不做|无需|不想|don't|do not|without|no )[^,。!?\n]{0,12}(?:动手编[程码]|build with code)/.test(
      request,
    );
  if (returning && useCode && !requestsPractice(request))
    return { mode: 'coding', needsModel: requestsProjectModel(request, previous.needsModel) };
  if (
    mode !== 'coding' &&
    !newTask &&
    (returning || (previous.mode === 'coding' && requestsPractice(request)))
  )
    return { mode: 'practice', needsModel: previous.needsModel && !declinesModel.test(request) };
  return {
    mode,
    needsModel: mode === 'coding' && requestsProjectModel(request, previous.needsModel),
  };
}
