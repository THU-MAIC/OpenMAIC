'use client';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { LaserOverlay } from '@/components/slide-renderer/Editor/LaserOverlay';
import type { editor as MonacoEditor } from 'monaco-editor';
import type { CodePointer } from '@/lib/pbl/v3/conversation';
import type { FileReference, FileChangeRange } from '@/lib/pbl/v3/file-reference';
import Editor, { loader } from '@monaco-editor/react';
import { useTheme } from '@/lib/hooks/use-theme';
import { useI18n } from '@/lib/hooks/use-i18n';

loader.config({ paths: { vs: '/code-editor/vs' } });

export function CodeEditor({
  studyId,
  path,
  value,
  target,
  changes,
  pointer,
  onPointerVisibility,
  readOnly,
  readOnlyReason,
  onChange,
  onSave,
  onTargetConsumed,
}: {
  studyId: string;
  path: string;
  value: string;
  target?: (FileReference & { requestId: number }) | null;
  changes?: FileChangeRange[];
  /** Lines the role is pointing at while it speaks; drawn over the editor, never selected. */
  pointer?: CodePointer | null;
  /** Report a fully visible first line for this live cue, including outer scroll clipping. */
  onPointerVisibility?: (pointer: CodePointer, visible: boolean) => void;
  readOnly: boolean;
  readOnlyReason: string;
  onChange: (text: string) => void;
  onSave: () => void;
  onTargetConsumed: (requestId: number) => void;
}) {
  const instance = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const decorations = useRef<MonacoEditor.IEditorDecorationsCollection | null>(null);
  const lastTarget = useRef<number | null>(null);
  const latest = useRef({ target, changes, onTargetConsumed });
  useLayoutEffect(() => {
    latest.current = { target, changes, onTargetConsumed };
  }, [target, changes, onTargetConsumed]);
  const present = useCallback(() => {
    const editor = instance.current,
      model = editor?.getModel();
    if (!editor || !model) return;
    const { target, changes } = latest.current;
    decorations.current?.set(
      (changes ?? []).map((change) => {
        const startLineNumber = Math.min(change.start, model.getLineCount());
        return {
          range: {
            startLineNumber,
            startColumn: 1,
            endLineNumber: Math.min(change.end, model.getLineCount()),
            endColumn: 1,
          },
          options: {
            isWholeLine: true,
            className: change.kind === 'deleted' ? undefined : `pbl-change-${change.kind}`,
            linesDecorationsClassName: `pbl-change-gutter-${change.kind}`,
            overviewRuler: {
              color: change.kind === 'deleted' ? '#ef4444' : '#22c55e',
              position: 1,
            },
          },
        };
      }),
    );
    if (target && lastTarget.current !== target.requestId) {
      lastTarget.current = target.requestId;
      const startLineNumber = Math.min(target.line ?? 1, model.getLineCount());
      const endLineNumber = Math.min(target.end ?? startLineNumber, model.getLineCount());
      const range = {
        startLineNumber,
        startColumn: 1,
        endLineNumber,
        endColumn: model.getLineMaxColumn(endLineNumber),
      };
      editor.setSelection(range);
      editor.revealRangeInCenter(range);
      editor.focus();
      latest.current.onTargetConsumed(target.requestId);
    }
  }, []);
  useEffect(() => {
    present();
  }, [target, changes, present]);
  // Where the pointed lines sit inside the editor box, kept true through scroll and resize.
  const [mounted, setMounted] = useState(0);
  const [measured, setSpot] = useState<{
    pointer: CodePointer;
    line: { left: number; top: number; height: number };
    top: number;
    height: number;
    box: number;
    width: number;
  } | null>(null);
  const spot = measured?.pointer === pointer ? measured : null;
  const [lineAnchor, setLineAnchor] = useState<HTMLSpanElement | null>(null);
  useEffect(() => {
    const editor = instance.current,
      model = editor?.getModel();
    if (!editor || !model || !pointer || pointer.line < 1 || pointer.line > model.getLineCount())
      return;
    const start = pointer.line;
    const end = Math.min(Math.max(pointer.end ?? start, start), model.getLineCount());
    const measure = () => {
      const line = editor.getScrolledVisiblePosition({ lineNumber: start, column: 1 });
      if (!line) return setSpot(null);
      const layout = editor.getLayoutInfo();
      const top = editor.getTopForLineNumber(start) - editor.getScrollTop();
      const bottom = editor.getBottomForLineNumber(end) - editor.getScrollTop();
      setSpot({
        pointer,
        line,
        top,
        height: bottom - top,
        box: layout.height,
        width: layout.width,
      });
    };
    editor.revealLinesInCenterIfOutsideViewport(start, end);
    measure();
    const subscriptions = [editor.onDidScrollChange(measure), editor.onDidLayoutChange(measure)];
    return () => {
      subscriptions.forEach((subscription) => subscription.dispose());
      setSpot(null);
    };
  }, [pointer, mounted, value]);
  useEffect(() => {
    if (!lineAnchor || !pointer || !onPointerVisibility) return;
    // Monaco reveals inside its own scroller. The stacked workbench and the
    // browser viewport can still clip the line while the learner uses the preview.
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (active && entry)
          onPointerVisibility(pointer, entry.isIntersecting && entry.intersectionRatio === 1);
      },
      { threshold: 1 },
    );
    observer.observe(lineAnchor);
    return () => {
      active = false;
      observer.disconnect();
      onPointerVisibility(pointer, false);
    };
  }, [lineAnchor, pointer, onPointerVisibility]);
  const change = useRef({ readOnly, onChange });
  // Update before Monaco synchronizes controlled values in passive effects.
  useLayoutEffect(() => {
    change.current = { readOnly, onChange };
  }, [readOnly, onChange]);
  const handleChange = useCallback((text: string | undefined) => {
    // Read-only setValue emits Monaco changes too; only user-editable values are edits.
    if (!change.current.readOnly) change.current.onChange(text ?? '');
  }, []);
  const save = useRef(onSave);
  useEffect(() => {
    save.current = onSave;
  }, [onSave]);
  const { resolvedTheme } = useTheme();
  const { t } = useI18n();
  const extension = path.split('.').pop()?.toLowerCase() ?? '';
  const language =
    (
      {
        py: 'python',
        java: 'java',
        js: 'javascript',
        ts: 'typescript',
        tsx: 'typescript',
        jsx: 'javascript',
        json: 'json',
        md: 'markdown',
        html: 'html',
        css: 'css',
        yml: 'yaml',
        yaml: 'yaml',
        sh: 'shell',
        c: 'c',
        cpp: 'cpp',
      } as Record<string, string>
    )[extension] ?? 'plaintext';
  return (
    <div className="relative h-full w-full overflow-hidden">
      <Editor
        key={`${studyId}/${path}`}
        height="100%"
        width="100%"
        path={`${studyId}/${path}`}
        language={language}
        value={value}
        theme={resolvedTheme === 'dark' ? 'vs-dark' : 'light'}
        loading={<p className="p-4 text-sm text-muted-foreground">{t('pblV3.loading')}</p>}
        onChange={handleChange}
        onMount={(editor, monaco) => {
          instance.current = editor;
          setMounted((count) => count + 1);
          decorations.current = editor.createDecorationsCollection();
          present();
          // The native readonly textarea suppresses character/paste input events.
          // Route those attempts through Monaco so its cursor-side message still appears.
          const attempt = editor.onKeyDown(({ browserEvent: event }) => {
            if (!editor.getOption(monaco.editor.EditorOption.readOnly)) return;
            const command = event.metaKey || event.ctrlKey;
            const typing = event.key.length === 1 && !command && !event.altKey;
            const clipboard = command && ['v', 'x'].includes(event.key.toLowerCase());
            if (typing || clipboard || event.isComposing || event.key === 'Process')
              editor.trigger('readonly-keyboard', 'type', { text: event.key });
          });
          editor.onDidDispose(() => attempt.dispose());
          editor.addAction({
            id: 'pbl-save-file',
            label: t('pblV3.saveFile'),
            keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
            run: () => save.current(),
          });
        }}
        options={{
          readOnly,
          readOnlyMessage: { value: readOnlyReason },
          domReadOnly: readOnly,
          ariaLabel: t('pblV3.editor'),
          automaticLayout: true,
          fixedOverflowWidgets: true,
          minimap: { enabled: false },
          fontSize: 13,
          lineHeight: 21,
          padding: { top: 12 },
          scrollBeyondLastLine: false,
          tabSize: 4,
          wordWrap: 'on',
          // Keep native textarea input consistent across browsers and classroom keyboard handling.
          editContext: false,
          accessibilitySupport: 'on',
        }}
      />
      {spot && (
        <span
          ref={setLineAnchor}
          aria-hidden
          className="pointer-events-none absolute w-px"
          style={{ left: spot.line.left, top: spot.line.top, height: spot.line.height }}
        />
      )}
      <AnimatePresence>
        {pointer && spot && pointer.pointer === 'spotlight' && (
          <motion.div
            key="spotlight"
            data-testid="pbl-code-spotlight"
            className="pointer-events-none absolute inset-x-0 z-10 rounded-md ring-2 ring-purple-400/80"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.35 }}
            style={{
              top: spot.top - 2,
              height: spot.height + 4,
              // Everything but the pointed lines falls into shade, as on a classroom slide.
              boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.45)',
            }}
          />
        )}
        {pointer && spot && pointer.pointer === 'laser' && spot.box > 0 && (
          <div
            key="laser"
            data-testid="pbl-code-laser"
            className="pointer-events-none absolute inset-0 z-10"
          >
            <LaserOverlay
              geometry={{
                x: 0,
                y: (spot.top / spot.box) * 100,
                w: 100,
                h: (spot.height / spot.box) * 100,
                centerX: (72 / Math.max(spot.width, 1)) * 100,
                centerY: ((spot.top + spot.height / 2) / spot.box) * 100,
              }}
            />
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
