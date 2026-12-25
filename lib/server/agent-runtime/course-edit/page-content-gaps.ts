import type { Scene } from '@/lib/types/stage';

/**
 * What a page written directly by the agent still lacks to work for a learner.
 *
 * The document validator accepts a quiz whose answer matches no option and a
 * project with no stages, because stored documents may hold them. The page
 * generators checked this before saving, so a page written without them is
 * checked here, and the agent gets the list back instead of a broken page.
 */
export function pageContentGaps(scene: Scene): string[] {
  if (scene.type === 'quiz') return quizGaps((scene.content as { questions?: unknown }).questions);
  if (scene.type === 'pbl')
    return projectGaps((scene.content as { projectV2?: unknown }).projectV2);
  return [];
}

type Fields = Record<string, unknown>;

function records(value: unknown): Fields[] {
  return Array.isArray(value)
    ? value.map((item) => (item && typeof item === 'object' ? (item as Fields) : {}))
    : [];
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function missing(fields: Fields, names: readonly string[], label: string): string[] {
  const empty = names.filter((name) => !text(fields[name]));
  return empty.length > 0 ? [`${label} needs ${empty.join(', ')}`] : [];
}

function repeated(values: readonly string[]): string[] {
  return [...new Set(values.filter((value, index) => value && values.indexOf(value) !== index))];
}

/** The runtime sorts by `order`, so it has to agree with the written sequence. */
function ascending(items: readonly Fields[]): boolean {
  return items.every(
    (item, index) =>
      typeof item.order === 'number' &&
      (index === 0 || item.order > (items[index - 1].order as number)),
  );
}

function quizGaps(value: unknown): string[] {
  const questions = records(value);
  if (questions.length === 0) return ['a quiz needs at least one question'];
  const gaps = repeated(questions.map((question) => text(question.id))).map(
    (id) => `question id ${JSON.stringify(id)} is used twice`,
  );
  questions.forEach((question, index) => {
    if (question.type !== 'single' && question.type !== 'multiple') return;
    const label = `question ${index + 1}`;
    const options = records(question.options).map((option) => option.value);
    const answer = Array.isArray(question.answer) ? question.answer : [];
    if (options.length < 2) gaps.push(`${label} needs at least two options`);
    if (answer.length === 0) gaps.push(`${label} needs an answer`);
    if (question.type === 'single' && answer.length > 1) {
      gaps.push(`${label} is single choice but has ${answer.length} answers`);
    }
    const unknown = answer.filter((entry) => !options.includes(entry));
    if (unknown.length > 0) {
      gaps.push(`${label} answers ${JSON.stringify(unknown)}, which is not an option value`);
    }
  });
  return gaps;
}

function projectGaps(value: unknown): string[] {
  if (!value || typeof value !== 'object') return ['a project page needs projectV2'];
  const project = value as Fields;
  const gaps = missing(project, ['title', 'description', 'learningObjective'], 'projectV2');
  if (project.status !== 'active') gaps.push('projectV2.status must be "active"');
  const instructor = records(project.roles).find((role) => role.type === 'instructor');
  gaps.push(
    ...(instructor
      ? missing(instructor, ['id', 'name', 'systemPrompt'], 'the instructor role')
      : ['projectV2.roles needs one instructor']),
  );

  const milestones = records(project.milestones);
  if (milestones.length === 0) gaps.push('projectV2.milestones needs at least one milestone');
  const ids = milestones.map((milestone) => text(milestone.id));
  milestones.forEach((milestone, index) => {
    const label = `milestone ${index + 1}`;
    gaps.push(
      ...missing(milestone, ['id', 'title', 'briefing', 'completionCriteria', 'debrief'], label),
    );
    const status = index === 0 ? 'active' : 'locked';
    if (milestone.status !== status) gaps.push(`${label} status must be "${status}"`);
    const tasks = records(milestone.microtasks);
    if (tasks.length === 0) gaps.push(`${label} needs at least one microtask`);
    if (!ascending(tasks)) gaps.push(`${label} tasks need an ascending order`);
    tasks.forEach((task, taskIndex) => {
      const taskLabel = `${label} task ${taskIndex + 1}`;
      ids.push(text(task.id));
      gaps.push(...missing(task, ['id', 'title', 'description'], taskLabel));
      if (task.status !== 'todo') gaps.push(`${taskLabel} status must be "todo"`);
      if (task.assignee !== 'user') gaps.push(`${taskLabel} assignee must be "user"`);
      if (!Array.isArray(task.hints)) gaps.push(`${taskLabel} hints must be an array`);
      if (project.scenario && milestone.scenarioStage === 'roleplay' && !text(task.successWhen)) {
        gaps.push(`${taskLabel} needs successWhen`);
      }
    });
  });
  if (!ascending(milestones)) gaps.push('milestones need an ascending order');
  gaps.push(...repeated(ids).map((id) => `id ${JSON.stringify(id)} is used twice`));

  if (project.scenario) {
    const scenario = project.scenario as Fields;
    gaps.push(...missing(scenario, ['setting'], 'scenario'));
    const characters = records(scenario.characters);
    if (characters.length !== 1) gaps.push('scenario needs exactly one character');
    characters.forEach((character) =>
      gaps.push(
        ...missing(character, ['id', 'name', 'persona', 'situation'], 'the scenario character'),
      ),
    );
    const stages = milestones.map((milestone) => milestone.scenarioStage);
    const middle = stages.slice(1, -1);
    if (
      stages[0] !== 'prep' ||
      stages.at(-1) !== 'wrapup' ||
      middle.length === 0 ||
      middle.some((stage) => stage !== 'roleplay')
    ) {
      gaps.push('a scenario needs scenarioStage prep first, then roleplay, then wrapup last');
    }
  }
  return gaps;
}
