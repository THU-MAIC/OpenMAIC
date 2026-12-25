import type { fromMarkdown } from 'mdast-util-from-markdown';
import { parse, postprocess, preprocess } from 'micromark';
import { decodeString } from 'micromark-util-decode-string';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { detectSpeechLang } from '@/lib/audio/browser-speech-text';
import { parseFileReference, type FileReference } from './file-reference';
import { diagramDescription } from './lesson-diagram';

const speechMarkdown = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly);
type Root = ReturnType<typeof fromMarkdown>;
type SpeechNode = Root | Root['children'][number];

interface SpeechContext {
  /** Workbench paths at synthesis time, for recognizing files and checking basename ambiguity. */
  files?: readonly string[];
  locale?: string;
}

// Only a bare name or a simple call is a candidate. Commands, operators, literals and
// compound expressions retain their original spelling. Keep every argument of a simple call.
const namedCode = /^([A-Za-z_][A-Za-z0-9_]*)(\((?:[A-Za-z_]\w*(?:,\s*[A-Za-z_]\w*)*)?\))?$/u;
const commandLeadIn =
  /(?:命令|指令|(?:终端|終端|shell)\s*(?:[中里裡]\s*)?(?:运行|運行|执行|執行|输入|輸入))[：:\s]*$/iu;
const directRunInstruction = /(^|[。！？；，:：!?;,])\s*(?:[请請]|先|再)?[运運]行[：:\s]*$/u;
// Explicit cues in adjacent visible prose also work for previously authored replies.
const spellingLeadIn =
  /(?:逐字母?地?(?:[念读讀]出?|拼[写寫读讀]?)|拼[出写寫读讀])(?:[来來]|一下)?[：:\s]*$/u;
const spellingObject = /(?:[这這][个個])?(?:名字|函[数數]名|命令)[：:\s]*$/u;
const negatesAction = /(?:不(?:用|要|必|需要)?|[无無]需|[别別])(?:再)?\s*$/u;
const spellingAfterName =
  /^\s*(?:要?(?:怎[么麼]|如何)拼|是?由哪些字符[组組]成|中[间間]的符[号號])/u;
const separatorAfterName = /^\s*(?:中[间間]?)?的(?:下[划劃畫][线線]|底[线線]|下[横橫][线線])/u;
const joinsNames = /^\s*(?:、|[，,]?\s*(?:和|[与與]|以及|或))\s*$/u;

/** Literal rendered content for pacing a silent reading of the visible Markdown. */
export function renderedNarrationText(markdown: string): string {
  return readMarkdown(markdown);
}

/** Render one complete piece for synthesis. All abbreviation state is local to it. */
export function synthesisText(markdown: string, context: SpeechContext = {}, from = 0): string {
  return readMarkdown(markdown, context, from);
}

function readMarkdown(markdown: string, context?: SpeechContext, from = 0) {
  const { files = [], locale } = context ?? {};
  const root = speechMarkdown.parse(markdown);
  const names = new Map<string, Set<string>>();
  const paths = new Set(files);
  const definitions = new Map<string, string>();
  const readings = new Map<SpeechNode, 'command' | 'spelling'>();
  let precedingText = '';
  let previousCode: SpeechNode | undefined;

  function finishAdjacentText(nextCode?: SpeechNode) {
    if (
      previousCode &&
      !readings.has(previousCode) &&
      (spellingAfterName.test(precedingText) || separatorAfterName.test(precedingText))
    )
      readings.set(previousCode, 'spelling');

    if (nextCode) {
      const spelling = spellingLeadIn.exec(precedingText.replace(spellingObject, ''));
      const listed = previousCode && joinsNames.test(precedingText) && readings.get(previousCode);
      const run = directRunInstruction.exec(precedingText);
      // After another code span the empty start of a text node is mid-sentence.
      const startsRun = run && (run[1] || !previousCode);
      if (spelling && !negatesAction.test(precedingText.slice(0, spelling.index)))
        readings.set(nextCode, 'spelling');
      else if (commandLeadIn.test(precedingText) || startsRun) readings.set(nextCode, 'command');
      else if (listed) readings.set(nextCode, listed);
    }
    previousCode = nextCode;
    precedingText = '';
  }
  function inspect(node: SpeechNode): string {
    // Formatting can wrap a name or part of its introduction. Each Markdown
    // block starts a fresh context, and link destinations never become prose.
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell')
      finishAdjacentText();
    if (node.type === 'inlineCode') {
      finishAdjacentText(node);
      const name = namedCode.exec(node.value)?.[1];
      if (name) {
        const key = name.replaceAll('_', '').toLowerCase();
        const variants = names.get(key) ?? new Set();
        variants.add(name);
        names.set(key, variants);
      }
      return '';
    }
    if (node.type === 'definition' && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
    if (node.type === 'link' || node.type === 'definition') {
      const ref = parseFileReference(node.url);
      if (ref) paths.add(ref.path);
    }
    if (node.type === 'text') {
      precedingText += node.value;
      return node.value;
    }
    if (!('children' in node)) {
      finishAdjacentText();
      return '';
    }
    // Link labels can contain names to distinguish, but are not evidence of the lesson language.
    const children = node.children.map(inspect);
    return node.type === 'link' || node.type === 'linkReference' ? '' : children.join(' ');
  }
  const prose = context ? inspect(root).trim() : '';
  finishAdjacentText();
  // Mixed explanations often have more code than prose. Check the prose alone, and keep
  // Japanese/Korean (including an ambiguous Kanji-only title in a Japanese UI) literal.
  const ambiguousTitle = /^(ja|ko)(?:-|$)/iu.test(locale ?? '') && !/[。！？]/u.test(prose);
  const chinese =
    !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(prose) &&
    !ambiguousTitle &&
    detectSpeechLang(prose.replace(/[^\p{L}]/gu, '')) === 'zh-CN';
  const seenPaths = new Set<string>();

  function location({ path, line, end }: FileReference) {
    const basename = path.split('/').at(-1)!;
    const unique =
      files.includes(path) &&
      !Array.from(paths).some((other) => other !== path && other.split('/').at(-1) === basename);
    const name = seenPaths.has(path) && unique ? basename : path;
    seenPaths.add(path);
    const spoken = name.replaceAll('/', ' 目录下的 ').replaceAll('.', ' 点 ');
    return line ? spoken + ` 第 ${line}${end && end !== line ? ' 到 ' + end : ''} 行` : spoken;
  }

  function inline(node: Extract<SpeechNode, { type: 'inlineCode' }>, inLabel: boolean) {
    const { value } = node;
    if (!chinese || readings.get(node) === 'command') return value;
    const [path, suffix] = splitLocationLabel(value);
    if (!inLabel && files.includes(path)) {
      const [line, end] = suffix.slice(1).split('-').map(Number);
      if (!suffix || (line > 0 && (end === undefined || end >= line)))
        return location({ path, line, end });
    }
    if (value === '_') return '下划线';
    const name = namedCode.exec(value)?.[1];
    if (!name || !name.includes('_')) return value;
    const key = name.replaceAll('_', '').toLowerCase();
    const literal =
      readings.get(node) === 'spelling' ||
      (names.get(key)?.size ?? 0) > 1 ||
      /^_|__|_$/u.test(name);
    const spoken = literal
      ? name.replaceAll('_', ' 下划线 ').replaceAll('  ', ' ').trim()
      : name.replaceAll('_', ' ');
    return spoken + value.slice(name.length);
  }

  function read(node: SpeechNode, inLabel = false): string {
    // Parse the complete source even when resuming inside a link or code span.
    // Its destination and markup must not become ordinary spoken text.
    if (from && node.position && node.position.end.offset! <= from) return '';
    const link = node.type === 'link' || node.type === 'linkReference';
    const children =
      'children' in node ? node.children.map((child) => read(child, inLabel || link)) : [];
    switch (node.type) {
      case 'text':
        if (!node.position || from <= node.position.start.offset!) return node.value;
        return unreadText(
          markdown,
          node.value,
          node.position.start.offset!,
          node.position.end.offset!,
          from,
        );
      case 'inlineCode':
        return inline(node, inLabel);
      case 'link':
      case 'linkReference': {
        if (from && !children.some(Boolean)) return '';
        const href = node.type === 'link' ? node.url : (definitions.get(node.identifier) ?? '');
        const ref: FileReference | null = chinese
          ? (parseFileReference(href) ?? (files.includes(href) ? { path: href } : null))
          : null;
        // A descriptive label is already a spoken direction. Only replace a location that
        // agrees with the destination, including the range the learner actually sees.
        if (ref) {
          const first = node.children[0];
          const label =
            node.children.length === 1 && (first.type === 'text' || first.type === 'inlineCode')
              ? first.value
              : children.join('');
          const [path, suffix] = splitLocationLabel(label);
          if (
            (path === ref.path || path === ref.path.split('/').at(-1)) &&
            suffix === (ref.line ? `:${ref.line}${ref.end ? '-' + ref.end : ''}` : '')
          )
            return location(ref);
        }
        return children.join('');
      }
      case 'code': {
        if (node.lang === 'mermaid') return diagramDescription(node.value) ?? '';
        if (from && node.position) {
          const start = node.position.start.offset!;
          const within = markdown.slice(start, node.position.end.offset).indexOf(node.value);
          if (within >= 0) return node.value.slice(Math.max(0, from - start - within));
        }
        return node.value;
      }
      case 'image':
      case 'imageReference':
        return node.alt ?? '';
      case 'break':
        return '\n';
      case 'tableRow':
        return (from ? children.filter(Boolean) : children).join(', ');
      case 'table':
        return children.join('\n');
      case 'list':
        return children
          .map(
            (item, i) =>
              (node.ordered && (!from || item) ? `${(node.start ?? 1) + i}. ` : '') + item,
          )
          .join('\n');
      case 'root':
      case 'blockquote':
      case 'listItem':
        return children.filter(Boolean).join('\n\n');
      default:
        return children.join('');
    }
  }
  return read(root).trim();
}

/** Map the saved UTF-16 source offset into the parser's already-decoded text leaf. */
function unreadText(markdown: string, value: string, start: number, end: number, from: number) {
  if (/[\uDC00-\uDFFF]/u.test(markdown[from]) && /[\uD800-\uDBFF]/u.test(markdown[from - 1]))
    from--;
  if (markdown.slice(start, end) === value) return value.slice(from - start);

  // Tokenize the same whole document only for a nonliteral leaf cut by a resume.
  // A block quote prefix and a visible ">" can be identical characters on the same line.
  const parser = parse({ extensions: speechMarkdown.data('micromarkExtensions') });
  const events = postprocess(parser.document().write(preprocess()(markdown, undefined, true)));
  let consumed = 0;
  for (const [event, token, context] of events) {
    if (event !== 'exit' || token.start.offset < start || token.end.offset > end) continue;
    if (token.start.offset >= from) continue;
    if (token.type === 'characterReference' || token.type === 'characterEscape') {
      // A partial spelling leaves the entire decoded character for the resumed voice.
      if (token.end.offset <= from) consumed += decodeString(context.sliceSerialize(token)).length;
    } else if (token.type === 'data' || token.type === 'lineEnding') {
      consumed += Math.min(from, token.end.offset) - token.start.offset;
    }
  }
  return value.slice(consumed);
}

function splitLocationLabel(label: string) {
  const match = /(:[1-9]\d{0,6}(?:[-–—][1-9]\d{0,6})?)$/u.exec(label);
  return match ? [label.slice(0, match.index), match[0].replace(/[–—]/u, '-')] : [label, ''];
}
