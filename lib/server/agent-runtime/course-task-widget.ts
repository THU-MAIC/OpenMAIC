import { postProcessInteractiveHtml } from '@openmaic/generation/browser';
import { ErrorCodes, parse, type DefaultTreeAdapterTypes } from 'parse5';
import { CourseTaskError } from '@/lib/server/sessions/course-task-types';
import type { InteractiveContent } from '@/lib/types/stage';

export const COURSE_TASK_WIDGET_GUIDE = [
  'For an interactive page use only content.html. Omit widgetType, widgetConfig, scripts, styles, links, resources and TeX delimiters. Use plain Unicode for math.',
  'In HTML text, including math comparisons, encode literal <, > and & as &lt;, &gt; and &amp; respectively, leaving the HTML tags themselves unescaped.',
  'For predictions or decisions, let learners choose and revise. Give each option its own explanatory feedback. Keep the legend, option and feedback plain text. Use exactly this structure with at least two labels and one shared radio name per question, choice-1, choice-2, etc.',
  '<fieldset data-maic-choice><legend>Question</legend><label><input type="radio" name="choice-1">First option<span>Feedback for the first choice</span></label><label><input type="radio" name="choice-1">Second option<span>Feedback for the second choice</span></label></fieldset>',
  'For a reveal, use <details><summary>Check your prediction</summary><p>Explanation</p></details>. Other markup is limited to attribute-free headings, paragraphs, lists and emphasis.',
].join('\n');

const tags = new Set(
  'html head body main section div h1 h2 h3 h4 h5 h6 p br ol ul li span strong em b i sub sup details summary'.split(
    ' ',
  ),
);

function refuse(): never {
  throw new CourseTaskError('TASK_FORBIDDEN');
}

type Child = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;

function children(element: Element) {
  return element.childNodes.filter((node) => !('value' in node) || node.value.trim());
}

function plainText(node: Child | undefined, tag: string) {
  if (!node || !('tagName' in node) || node.tagName !== tag || node.attrs.length) refuse();
  const [text, ...rest] = children(node);
  if (!text || !('value' in text) || rest.length) refuse();
}

/** Radio groups share a document-wide namespace. Keep names distinct and
 * accept no form, default selection, arbitrary attributes or nested markup. */
function checkChoice(group: Element, names: Set<string>) {
  const [marker] = group.attrs;
  if (group.attrs.length !== 1 || marker?.name !== 'data-maic-choice' || marker.value !== '')
    refuse();
  const [legend, ...options] = children(group);
  plainText(legend, 'legend');
  if (options.length < 2) refuse();
  let groupName: string | undefined;
  for (const option of options) {
    if (!('tagName' in option) || option.tagName !== 'label' || option.attrs.length) refuse();
    const [input, text, feedback, ...extra] = children(option);
    if (
      !input ||
      !('tagName' in input) ||
      input.tagName !== 'input' ||
      input.attrs.length !== 2 ||
      !text ||
      !('value' in text) ||
      extra.length
    )
      refuse();
    const name = input.attrs.find((attr) => attr.name === 'name')?.value;
    if (
      !name ||
      !/^choice-[1-9][0-9]*$/.test(name) ||
      !input.attrs.some((attr) => attr.name === 'type' && attr.value === 'radio') ||
      names.has(name) ||
      (groupName && groupName !== name)
    )
      refuse();
    groupName = name;
    plainText(feedback, 'span');
  }
  if (groupName) names.add(groupName);
}

/** Use the browser's HTML parsing rules. Reject the page as a whole instead of
 * rewriting it, so the agent can still edit the exact source it saved. */
export function assertCourseTaskWidget(content: InteractiveContent): void {
  if (
    typeof content.html !== 'string' ||
    (content.url !== undefined && content.url !== '') ||
    content.widgetConfig !== undefined ||
    content.widgetType !== undefined
  )
    refuse();
  const document = parse(content.html, {
    onParseError(error) {
      if (error.code !== ErrorCodes.missingDoctype) refuse();
    },
  });
  const names = new Set<string>();
  let interactive = false;
  function visit(node: DefaultTreeAdapterTypes.ChildNode, depth: number): boolean {
    if (depth > 64) refuse();
    if ('value' in node) return !!node.value.trim();
    if (!('tagName' in node)) {
      if (node.nodeName !== '#documentType') refuse();
      return false;
    }
    if (node.tagName === 'fieldset') {
      checkChoice(node, names);
      interactive = true;
      return true;
    }
    if (!tags.has(node.tagName) || node.attrs.length) refuse();
    let text = false;
    let label = false;
    for (const child of node.childNodes) {
      const visible = visit(child, depth + 1);
      if (child.nodeName === 'summary') {
        if (node.tagName !== 'details' || label || !visible) refuse();
        label = true;
      } else if (visible) text = true;
    }
    if (node.tagName === 'details') {
      if (!text || !label) refuse();
      interactive = true;
    }
    return text;
  }
  for (const node of document.childNodes) visit(node, 0);
  // The classroom and export pipeline can turn TeX into executable markup.
  // Only admit source that remains passive after that same processing.
  if (!interactive || postProcessInteractiveHtml(content.html) !== content.html) refuse();
}
