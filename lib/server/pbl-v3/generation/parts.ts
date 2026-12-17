import 'server-only';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseJsonResponse, type AICallFn } from '@openmaic/generation';
import { pageNeedsModel } from './intent';
import { CodingProjectError } from './error';
import type { ProjectContext } from './generate';
import { intentSchema, PartError, type SourcePart, type ProjectSource } from './source';

const skill = readFileSync(
  path.join(process.cwd(), 'skills/agent-runtime/stage-dsl/references/project-author.md'),
  'utf8',
);
const modelSkill = readFileSync(
  path.join(process.cwd(), 'skills/agent-runtime/stage-dsl/references/project-model.md'),
  'utf8',
);
const instructions: Record<SourcePart, string> = {
  design: `This page requires a runnable coding project. Design a working product around the latest topic. Return {"mode":"unsupported"} only if the required core of the final page cannot be implemented offline. Only Python 3 or Java with standard libraries and an inline HTML/CSS/JS frontend are available. No installs, persistent infrastructure, credentials or external APIs. Use only the host capabilities specified below.
For a new task, let learner code produce the core result of a normal user action. Choose a rule with distinct implementation strategies at the learner's level. Specify the actual inputs and observable results, leaving data representation and state changes open. Avoid inventing faulty inputs or future features to create a choice.
For a runnable application return only this design object with no extra fields: {"mode":"coding","profile":"python3" or "java","outcome":"who uses the product and why","behaviors":[{"id":"result","learnerTask":"the behavior the student implements","preview":"controls, interaction and what changes on the screen","acceptance":["observable criteria"],"cases":[{"label":"short public behavior name","stdin":"private input string","stdout":"exact output string ending in a newline"}]}]}. Use the literal behavior ID "result". Choose ONE small, deterministic learner function with a precise signature, return type and simple rule.
Provide 2–4 short acceptance criteria (maximum 8) and 3 short distinct cases including a boundary. Use short, easily calculated values (no random seeds, long prose, CLI or UI in the function). Supply the rest of the requested product in the starter. Keep randomness, rich text and data in the surrounding application. Never precompute a random result. Keep each field concise.`,
  lesson: `Fill the following exact JSON shape. Each placeholder is a short string in the course language. Keep the literal milestone and decision IDs. Copy the exact behavior ID from the design into behaviorIds. No additional fields.
{"title":"...","intro":"...","concepts":["...","..."],"milestones":[{"id":"m1","behaviorIds":[{{behaviorId}}],"contract":"...","decisions":[{"id":"approach","prompt":"...","tradeoff":"..."}],"guidance":{"discussion":"...","plan":"...","implementation":"...","recap":"..."},"quiz":[{"q":"...","options":["...","..."],"answer":0,"explain":"..."}]}]}
Use the design's learner function. Use a single root-level learner file. State the learner path, signature, edge behavior and a public input/output example in contract, without giving the solution.
In prompt, describe normal use and ask one open question: how would the learner implement the core rule, why and at what cost? Reserve edge cases for tests unless handling them is the learning goal. Avoid choices fixed by the starter or limited to syntax or check placement. In tradeoff, compare viable strategies neutrally under one contract at the task's actual scale. Ask about user-visible differences only if learner code controls them and the contract permits them. Trace the choice through a plan step, an editable code responsibility and its consequence in recap.
Keep guidance a single object with one short sentence per field. Keep quiz in the same milestone. Use one transfer question with distinct choices and a zero-based integer answer. No markdown.`,
  application: `Return {starter:{"relative/path":"complete file contents"},application:{entry,frontendPath,port,healthPath}}. Include every launchable file except PLAN.md. Match the lesson's learner paths and interfaces. Stub learner behavior with a safe, distinct placeholder that compiles and returns a wrong result without throwing. Keep UI and server separate from learner files. Use only standard libraries, listen on 0.0.0.0 on an integer port 1024..65535 excluding 49983. The health path must return HTTP 200. entry is a Python script path from the workspace root or a fully qualified Java main class.
frontendPath names a complete standalone .html file with inline CSS and JS. Use same-origin fetch to call the server which runs the learner's function. Give interaction controls distinct CSS selectors. Use the controls suited to the product, such as a grid of buttons, inputs or dropdowns. Make the server return a simple JSON object with the computed result, UTF-8 unescaped, HTTP 200 even for the stub. The UI must display a distinctive result only after the final click. Accept UTF-8 JSON, set Content-Type to application/json and make same-origin requests by absolute path. The request body must only contain short, stable values from user controls, never random values, arrays of data or timestamps. Generate any randomness on the server before calling learner code. Never use a preview mode or special test input. For random output include a deterministic success indicator in the response and visible UI which the stub cannot produce. Keep all interface features functional with concise source. Limit decorative code and repetitive datasets. Aim for under 12000 characters total. Avoid local persistence and external resources.`,
  assessment: `Return {checks:[{behaviorId:{{behaviorId}},references:[{id,method,files:{"learner/path":"full source"}}],negative:{"learner/path":"full source"},failsCase:1,check:"source text"}]}. Supply one check matching the behavior ID in design and 1 to 3 distinct correct solutions. Include each method offered by the decision. Every patch replaces exactly the same learner paths, never the UI or server. The counterexample also runs but produces wrong output on failsCase (1-based index of an existing case). Both stub and mistake must fail by output mismatch. check reads stdin, calls the same learner code as the application and prints actual output including the agreed newline. Use root imports in Python or a public Check class in Java's default package. No embedded expected answers, server, network or solution in check.`,
  preview: `Return {checks:[{behaviorId:{{behaviorId}},method:"GET" or "POST", path:"/path including query", body:"JSON string only for POST", expected:"distinctive successful response substring", actions:[{selector:"CSS selector",value:"optional fill string"}], visible:"distinctive resulting text"}]}. Supply one check matching the behavior ID. Use only public demonstration inputs and results safe to show in screenshots. Omit body for GET. Omit value for clicks. Use 1 to 8 actions ending in a click. Use CSS selectors supported by the browser. Both the starter and all correct versions must send the same request and receive 2xx. The expected response substring and resulting visible text must appear only in correct versions, after the click. Match the exact real HTML and wire encoding, including JSON spacing. For random results check a stable success indicator rather than guessing the generated output.`,
};

function projectRequest(context: ProjectContext) {
  const { course, request, audience, pages, language, materials, page } = context;
  return {
    course,
    request,
    audience,
    pages,
    language,
    materials: materials?.slice(0, 24000),
    page,
  };
}

export async function authorPart(
  source: ProjectSource,
  part: SourcePart,
  instruction: string,
  context: ProjectContext,
  aiCall: AICallFn,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const { assessment: _assessment, design, ...publicSource } = source;
  // Only the assessment author receives the design's private cases and solutions.
  const draft =
    part === 'assessment'
      ? source
      : {
          ...publicSource,
          design: design && {
            ...design,
            behaviors: design.behaviors.map(({ cases: _cases, ...b }) => b),
          },
        };
  // The design owns the ID. Downstream examples must never contradict it.
  const format = instructions[part].replace(
    '{{behaviorId}}',
    JSON.stringify(design?.behaviors[0]?.id ?? 'result'),
  );
  const model =
    design?.model ?? pageNeedsModel(context.request ?? '', context.page, context.multipleProducts);
  const system =
    skill +
    '\n\n' +
    format +
    (model
      ? '\nManaged in-app AI is requested and available. Include the live action in the product, separate from the testable learner behavior. ' +
        (part === 'application' || part === 'preview'
          ? modelSkill
          : 'Do not replace it with offline rules. The host supplies the client.')
      : '\nNo model access in this product.');
  const raw = await aiCall(
    system,
    JSON.stringify({ ...projectRequest(context), part, instruction, draft }),
  );
  signal?.throwIfAborted();
  const parsed = parseJsonResponse<unknown>(raw);
  if (part !== 'design') return parsed;
  const intent = intentSchema.safeParse(parsed);
  if (!intent.success)
    throw new PartError(
      'design',
      'Could not determine project requirements. Check the activity and input/output cases.',
    );
  if (intent.data.mode !== 'coding')
    throw new CodingProjectError(
      'This project needs a small testable Python or Java application without external services. Start a new course with a supported task or choose “Guided project” in its outline.',
      'PROJECT_UNSUPPORTED',
    );
  const { mode: _mode, model: _model, ...value } = intent.data;
  return model ? { ...value, model: true } : value;
}
