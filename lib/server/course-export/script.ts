/** What the narrator says, page by page, as Markdown or as a Word document. */
import { collectSpeechText } from '@/lib/export/narration';
import type { AppScene } from '@/lib/types/stage';

import { nothing } from './errors';
import type { ExportContext, ExportFile } from './runner';
import { exportTexts } from './texts';

/** One scene's narration, collected from its speech actions. */
export interface SceneScript {
  sceneId: string;
  sceneTitle: string;
  sceneOrder: number;
  text: string;
}

/**
 * Collect each scene's narration: concatenate its `SpeechAction.text` values in
 * action order. Scenes with no speech text are omitted entirely. `slideFallback`
 * supplies the locale-appropriate label for scenes with an empty title.
 *
 * What counts as narration is `lib/export/narration.ts`'s to say, for this and
 * for the speaker notes of a PowerPoint file. Whitespace-only speech is dropped
 * and kept text is trimmed: see the `keepWhitespaceOnly` / `trim` options there.
 */
export function collectSceneScripts(
  scenes: readonly AppScene[],
  slideFallback: (order: number) => string,
): SceneScript[] {
  const scripts: SceneScript[] = [];
  for (const scene of scenes) {
    const text = collectSpeechText(scene, { keepWhitespaceOnly: false, trim: true });
    if (!text) continue;
    scripts.push({
      sceneId: scene.id,
      sceneTitle: scene.title || slideFallback(scene.order),
      sceneOrder: scene.order,
      text,
    });
  }
  return scripts;
}

/** Normalize CRLF and lone CR line endings for consistent cross-format output. */
function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

/**
 * Neutralize a scene/stage title before it's interpolated into a Markdown
 * heading: flatten embedded newlines to spaces, then backslash-escape a
 * leading `#` run so it renders as literal text instead of Markdown heading
 * syntax. Escaping (not stripping) preserves titles that legitimately start
 * with `#` (e.g. "#1 Introduction") while still neutralizing the character's
 * special meaning. Newlines are flattened before the leading-`#` check so a
 * title like "\n# Injected" can't dodge the escape by shielding its `#`
 * behind whitespace that a later `trim()` would otherwise re-expose.
 */
function sanitizeMarkdownHeading(text: string): string {
  const flattened = text.replace(/[\r\n]+/g, ' ').trim();
  return flattened.replace(/^#+/, (hashes) =>
    hashes
      .split('')
      .map((h) => `\\${h}`)
      .join(''),
  );
}

/** Serialize collected scripts as a Markdown document. */
export function buildMarkdown(stageName: string, scripts: SceneScript[]): string {
  const lines = [`# ${sanitizeMarkdownHeading(stageName)}`];
  for (const script of scripts) {
    if (!script.text) continue;
    lines.push('', `## ${sanitizeMarkdownHeading(script.sceneTitle)}`, '');
    const paragraphs = normalizeLineEndings(script.text)
      .split(/\n{2,}/)
      .map((paragraph) => paragraph.replace(/\n/g, ' ').trim())
      .filter(Boolean);
    for (const paragraph of paragraphs) {
      lines.push(paragraph, '');
    }
  }
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

type DocxApi = Pick<typeof import('docx'), 'Document' | 'HeadingLevel' | 'Paragraph' | 'TextRun'>;

/** `docx` is large, so it is passed in, and loaded only for an export. */
export function buildDocxDocument(
  stageName: string,
  scripts: SceneScript[],
  api: DocxApi,
): InstanceType<DocxApi['Document']> {
  const children = [new api.Paragraph({ text: stageName, heading: api.HeadingLevel.HEADING_1 })];

  for (const script of scripts) {
    if (!script.text) continue;
    children.push(
      new api.Paragraph({ text: script.sceneTitle, heading: api.HeadingLevel.HEADING_2 }),
    );
    for (const raw of normalizeLineEndings(script.text).split(/\n{2,}/)) {
      const paragraph = raw.trim();
      if (!paragraph) continue;
      const lines = paragraph.split('\n');
      children.push(
        new api.Paragraph({
          children: lines.map(
            (line, index) => new api.TextRun({ text: line, break: index > 0 ? 1 : undefined }),
          ),
        }),
      );
    }
  }

  return new api.Document({ sections: [{ children }] });
}

/**
 * Build a safe download file name: `<stem>-script.<ext>`. Illegal filename
 * characters are stripped, whitespace runs collapse to a single `-`, and an
 * empty stem falls back to `script`.
 */
export function buildScriptFileName(stageName: string, ext: ScriptFormat): string {
  const cleaned = stageName
    .replace(/[\u0000-\u001f\u007f\u200b-\u200c\u200e-\u200f\ufeff\\/:*?"<>|]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned ? `${cleaned}-script.${ext}` : `script.${ext}`;
}

export type ScriptFormat = 'md' | 'docx';

async function scriptsOf({ source, options }: ExportContext): Promise<SceneScript[]> {
  const { t } = await exportTexts(options.language);
  const scripts = collectSceneScripts(source.scenes, (order) =>
    t('export.slideFallback', { order }),
  );
  if (scripts.length === 0) throw nothing('The course has no narration');
  return scripts;
}

const nothingMissing = { notices: { missingMedia: 0, unavailableHosts: [] } };
const courseName = ({ source }: ExportContext) => source.stage.name || 'classroom';

export async function* scriptMarkdown(context: ExportContext): ExportFile {
  yield Buffer.from(buildMarkdown(courseName(context), await scriptsOf(context)));
  return nothingMissing;
}

export async function* scriptWord(context: ExportContext): ExportFile {
  const scripts = await scriptsOf(context);
  const api = await import('docx');
  yield await api.Packer.toBuffer(buildDocxDocument(courseName(context), scripts, api));
  return nothingMissing;
}
