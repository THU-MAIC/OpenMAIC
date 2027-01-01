// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useCallback, useState, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Slide } from '@openmaic/dsl';
import {
  applyEditorTransaction,
  createEditorHistory,
  redoEditorTransaction,
  undoEditorTransaction,
} from '../../src/core';
import type { EditableSlideCanvasProps, Selection } from '../../src/react/types';
import type {
  TextEditCommand,
  TextEditorController,
  TextFormatState,
} from '../../src/react/text/types';

const canvasMock = vi.hoisted(() => ({
  latestProps: null as EditableSlideCanvasProps | null,
  activeController: null as { discard: ReturnType<typeof vi.fn> } | null,
  format: {
    bold: false,
    em: false,
    underline: false,
    strikethrough: false,
    superscript: false,
    subscript: false,
    code: false,
    color: '#111111',
    backcolor: '',
    fontsize: '20px',
    fontname: 'Arial',
    link: '',
    align: 'left',
    bulletList: false,
    orderedList: false,
    blockquote: false,
  } satisfies TextFormatState,
}));

function controller(
  elementId: string,
  onTextContentChange: EditableSlideCanvasProps['onTextContentChange'],
): TextEditorController {
  const next = {
    elementId,
    execute(_command: TextEditCommand | TextEditCommand[]) {
      onTextContentChange?.({
        intent: {
          type: 'text.updateContent',
          id: elementId,
          content: `<p><strong>${elementId}</strong></p>`,
          target: 'text',
        },
        history: 'record',
      });
    },
    discard: vi.fn(),
    flush: vi.fn(),
    focus: vi.fn(),
    getHTML: () => `<p>${elementId}</p>`,
  };
  canvasMock.activeController = next;
  return next;
}

vi.mock('../../src/react/EditableSlideCanvas', async () => {
  const React = await import('react');
  return {
    EditableSlideCanvas(props: EditableSlideCanvasProps) {
      canvasMock.latestProps = props;
      const editingId = props.selection?.editingId;
      const { onTextContentChange, onTextEditorChange, onTextFormatChange } = props;
      React.useEffect(() => {
        if (!editingId) return;
        onTextEditorChange?.(controller(editingId, onTextContentChange));
        onTextFormatChange?.(editingId, canvasMock.format);
        return () => onTextEditorChange?.(null);
      }, [editingId, onTextContentChange, onTextEditorChange, onTextFormatChange]);
      const prefix = props.elementIdPrefix ?? 'slide-element-';
      return React.createElement(
        'div',
        { 'data-testid': 'editable-slide-canvas' },
        props.slide.elements.map((element) =>
          React.createElement(
            'div',
            {
              'data-element-id': element.id,
              id: `${prefix}${element.id}`,
              key: element.id,
            },
            React.createElement('div', {
              className: `base-element-${element.type}`,
            }),
          ),
        ),
      );
    },
  };
});

import { EditableSlideCanvasWithUI } from '../../src/ui';

const textElement = {
  id: 'text-1',
  type: 'text',
  left: 20,
  top: 30,
  width: 240,
  height: 80,
  rotate: 0,
  content: '<p>Hello</p>',
  defaultFontName: 'Arial',
  defaultColor: '#111111',
} as const;

const elements = [
  textElement,
  {
    id: 'line-1',
    type: 'line',
    left: 40,
    top: 160,
    width: 2,
    start: [0, 0],
    end: [120, 80],
    style: 'solid',
    color: '#333333',
    points: ['', ''],
  },
  {
    id: 'table-1',
    type: 'table',
    left: 40,
    top: 260,
    width: 240,
    height: 80,
    rotate: 0,
    colWidths: [1],
    cellMinHeight: 80,
    outline: { width: 1, color: '#333333', style: 'solid' },
    data: [[{ id: 'cell-1', colspan: 1, rowspan: 1, text: 'Cell' }]],
  },
  {
    id: 'formula-1',
    type: 'latex',
    left: 100,
    top: 100,
    width: 180,
    height: 60,
    rotate: 0,
    latex: 'x^2',
    html: '<span>x²</span>',
    color: '#2563eb',
    align: 'center',
  },
  {
    id: 'video-1',
    type: 'video',
    left: 100,
    top: 100,
    width: 320,
    height: 180,
    rotate: 0,
    src: 'video.mp4',
    poster: 'cover.png',
    autoplay: false,
  },
  {
    id: 'audio-1',
    type: 'audio',
    left: 100,
    top: 100,
    width: 240,
    height: 64,
    rotate: 0,
    fixedRatio: true,
    color: '#7c3aed',
    loop: false,
    autoplay: false,
    src: 'lesson.mp3',
  },
  {
    id: 'image-1',
    type: 'image',
    left: 100,
    top: 100,
    width: 240,
    height: 160,
    rotate: 0,
    fixedRatio: true,
    src: 'cover.png',
  },
] as const;

const slide = {
  id: 'slide-1',
  viewportSize: 1000,
  viewportRatio: 0.5625,
  theme: {
    backgroundColor: '#ffffff',
    themeColors: ['#2563eb'],
    fontColor: '#111111',
    fontName: 'Arial',
  },
  elements,
} as unknown as Slide;

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

interface HarnessProps extends Omit<ComponentProps<typeof EditableSlideCanvasWithUI>, 'selection'> {
  readonly initialSelection?: Selection;
}

function Harness({
  initialSelection = { elementIds: [] },
  onSelectionChange,
  ...props
}: HarnessProps) {
  const [selection, setSelection] = useState(initialSelection);
  const updateSelection = useCallback(
    (next: Selection) => {
      setSelection(next);
      onSelectionChange(next);
    },
    [onSelectionChange],
  );
  return (
    <EditableSlideCanvasWithUI
      {...props}
      selection={selection}
      onSelectionChange={updateSelection}
    />
  );
}

function renderEditor(overrides: Partial<HarnessProps> = {}) {
  const onTransaction = vi.fn();
  const onSelectionChange = vi.fn();
  const view = render(
    <Harness
      slide={slide}
      scale={1}
      host={{ locale: 'en-US', createElementId: (type) => `new-${type}` }}
      onTransaction={onTransaction}
      onSelectionChange={onSelectionChange}
      {...overrides}
    />,
  );
  return { ...view, onTransaction, onSelectionChange };
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.hasAttribute('data-toolbar-overlay')) return rect(0, 0, 640, 48);
    if (this.classList.contains('base-element-line')) return rect(100, 200, 120, 80);
    return rect(100, 100, 240, 80);
  });
});

afterEach(() => {
  cleanup();
  canvasMock.latestProps = null;
  canvasMock.activeController = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('EditableSlideCanvasWithUI canonical host', () => {
  it('uses the built-in insert order and emits a canonical text-add transaction', () => {
    const { onTransaction, onSelectionChange } = renderEditor();
    const toolbar = screen.getByRole('toolbar', { name: 'Insert toolbar' });
    expect(
      Array.from(toolbar.querySelectorAll('button')).map((button) =>
        button.getAttribute('aria-label'),
      ),
    ).toEqual([
      'Insert text box',
      'Insert image',
      'Insert table',
      'Insert chart',
      'Insert line',
      'Slide background',
      'Insert formula',
      'Insert video',
      'Insert audio',
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Insert text box' }));
    act(() =>
      canvasMock.latestProps?.onTextCreate?.({ left: 10, top: 20, width: 200, height: 60 }),
    );
    expect(onTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        operations: [
          expect.objectContaining({
            type: 'element.add',
            element: expect.objectContaining({ id: 'new-text', type: 'text' }),
          }),
        ],
      }),
    );
    expect(onSelectionChange).toHaveBeenCalledWith({
      elementIds: ['new-text'],
      primaryId: 'new-text',
      editingId: 'new-text',
    });
  });

  it('gives a floating host live insert actions and the full canvas viewport', () => {
    const { container } = renderEditor({
      insertItems: ['text'],
      renderInsertToolbar: ([text]) => (
        <button onClick={text.onInvoke} aria-pressed={text.active}>
          {text.label}
        </button>
      ),
    });
    expect(screen.queryByTestId('renderer-insert-toolbar')).toBeNull();
    const viewport = container.querySelector<HTMLElement>('[data-editing-ui-canvas-viewport]');
    expect(viewport?.style.width).toBe('100%');
    expect(viewport?.style.height).toBe('100%');
    const button = screen.getByRole('button', { name: 'Insert text box' });
    fireEvent.click(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(canvasMock.latestProps?.creatingText).toBe(true);
  });

  it('consumes Escape once to cancel creation with an empty selection', () => {
    renderEditor({ insertItems: ['text'] });
    fireEvent.click(screen.getByRole('button', { name: 'Insert text box' }));
    expect(canvasMock.latestProps?.creatingText).toBe(true);

    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(false);
    expect(canvasMock.latestProps?.creatingText).toBe(false);
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true);
  });

  it('uses insertItems as the visibility filter and display order', () => {
    renderEditor({ insertItems: ['audio', 'text', 'image'] });
    const toolbar = screen.getByRole('toolbar', { name: 'Insert toolbar' });
    expect(
      Array.from(toolbar.querySelectorAll('button')).map((button) =>
        button.getAttribute('aria-label'),
      ),
    ).toEqual(['Insert audio', 'Insert text box', 'Insert image']);
  });

  it('updates visible editor labels when the host language changes', () => {
    const translate = (language: string) => (key: string) => `${language}:${key}`;
    const onTransaction = vi.fn();
    const onSelectionChange = vi.fn();
    const view = render(
      <Harness
        slide={slide}
        scale={1}
        host={{ locale: 'ja-JP', translate: translate('ja') }}
        onTransaction={onTransaction}
        onSelectionChange={onSelectionChange}
      />,
    );

    expect(screen.getByRole('toolbar', { name: 'ja:insert.toolbar' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'ja:insert.textBox' })).not.toBeNull();

    view.rerender(
      <Harness
        slide={slide}
        scale={1}
        host={{ locale: 'fr-FR', translate: translate('fr') }}
        onTransaction={onTransaction}
        onSelectionChange={onSelectionChange}
      />,
    );

    expect(screen.getByRole('toolbar', { name: 'fr:insert.toolbar' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'fr:insert.textBox' })).not.toBeNull();
  });

  it('removes the insert rail for an empty insertItems array', () => {
    renderEditor({ insertItems: [] });
    expect(screen.queryByRole('toolbar', { name: 'Insert toolbar' })).toBeNull();
    expect(screen.getByTestId('editable-slide-canvas').parentElement?.parentElement).toHaveStyle({
      height: '100%',
    });
  });

  it('converts text editor changes into canonical transactions', async () => {
    const { onTransaction } = renderEditor({
      initialSelection: { elementIds: ['text-1'], primaryId: 'text-1', editingId: 'text-1' },
    });
    expect(canvasMock.latestProps?.selection).toEqual({
      elementIds: ['text-1'],
      primaryId: 'text-1',
      editingId: 'text-1',
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Bold' }));
    expect(onTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        operations: [
          {
            type: 'text.updateContent',
            elementId: 'text-1',
            content: '<p><strong>text-1</strong></p>',
          },
        ],
      }),
    );
  });

  it('routes a host format control to the active text controller', async () => {
    const { onTransaction } = renderEditor({
      initialSelection: { elementIds: ['text-1'], editingId: 'text-1' },
      renderTextToolbar: ({ elementId, onCommand }) => (
        <button onClick={() => onCommand({ command: 'bold' })}>Format {elementId}</button>
      ),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Format text-1' }));
    expect(screen.queryByRole('button', { name: 'Bold' })).toBeNull();
    expect(onTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        operations: [expect.objectContaining({ type: 'text.updateContent', elementId: 'text-1' })],
      }),
    );
  });

  it('discards a buffered text draft before toolbar deletion', async () => {
    const { onTransaction } = renderEditor({
      initialSelection: { elementIds: ['text-1'], primaryId: 'text-1', editingId: 'text-1' },
    });
    const activeController = canvasMock.activeController;
    expect(activeController).not.toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    expect(activeController?.discard).toHaveBeenCalledBefore(onTransaction);
    expect(onTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        operations: [{ type: 'element.deleteMany', elementIds: ['text-1'] }],
      }),
    );
  });

  function mockImageLoad(success = true) {
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:local', revokeObjectURL });
    vi.stubGlobal(
      'Image',
      class {
        naturalWidth = 320;
        naturalHeight = 180;
        onload?: () => void;
        onerror?: () => void;
        set src(value: string) {
          if (!success) {
            this.onerror?.();
            return;
          }
          expect(value).toBe('blob:local');
          this.onload?.();
        }
      },
    );
    return revokeObjectURL;
  }

  it.each(['Insert image', 'Replace image'])(
    'rejects a renamed text file on %s',
    async (action) => {
      const revokeObjectURL = mockImageLoad(false);
      const fileToSrc = vi.fn().mockResolvedValue('ast_uploaded');
      const onError = vi.fn();
      const replace = action === 'Replace image';
      const { baseElement, onTransaction } = renderEditor({
        host: { fileToSrc, onError },
        initialSelection: replace ? { elementIds: ['image-1'], primaryId: 'image-1' } : undefined,
      });
      fireEvent.click(await screen.findByRole('button', { name: action }));
      const files = [new File(['plain text'], 'lesson.png', { type: 'image/png' })];
      if (replace) {
        fireEvent.change(baseElement.querySelector('input[type=file]')!, { target: { files } });
      } else {
        fireEvent.drop(screen.getByText('Drop a file or click to choose'), {
          dataTransfer: { files },
        });
      }
      await waitFor(() =>
        expect(onError).toHaveBeenCalledWith({
          code: 'asset-type-mismatch',
          message: 'This file is not a valid image.',
        }),
      );
      expect(fileToSrc).not.toHaveBeenCalled();
      expect(onTransaction).not.toHaveBeenCalled();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:local');
    },
  );

  it('previews a dropped SVG with an empty MIME type as an image', async () => {
    const fileToSrc = vi.fn().mockResolvedValue('data:image/svg+xml;base64,PHN2Zy8+');
    const { onTransaction } = renderEditor({ host: { fileToSrc } });
    mockImageLoad();
    fireEvent.click(await screen.findByRole('button', { name: 'Insert image' }));
    fireEvent.drop(screen.getByText('Drop a file or click to choose'), {
      dataTransfer: { files: [new File(['<svg/>'], 'diagram.SVG')] },
    });
    await waitFor(() => expect(onTransaction).toHaveBeenCalledTimes(1));
    expect(fileToSrc).toHaveBeenCalledWith(expect.objectContaining({ type: 'image/svg+xml' }));
  });

  it.each([
    ['Insert image', 'image/png', 'png', 'choose'],
    ['Insert image', 'image/png', 'png', 'drop'],
    ['Replace image', 'image/png', 'png', 'choose'],
    ['Insert video', 'video/mp4', 'mp4', 'drop'],
    ['Insert audio', 'audio/mpeg', 'mp3', 'choose'],
  ])('%s (%s, %s, %s) writes the stored file id', async (action, mime, ext, method) => {
    const file = new File(['bytes'], 'lesson.' + ext, { type: mime });
    const fileToSrc = vi.fn().mockResolvedValue('ast_uploaded');
    const replace = action === 'Replace image';
    const { baseElement, onTransaction } = renderEditor({
      host: { fileToSrc },
      initialSelection: replace ? { elementIds: ['image-1'], primaryId: 'image-1' } : undefined,
    });
    const revokeObjectURL = mockImageLoad();
    fireEvent.click(await screen.findByRole('button', { name: action }));
    if (method === 'drop') {
      fireEvent.drop(screen.getByText('Drop a file or click to choose'), {
        dataTransfer: { files: [file] },
      });
    } else {
      fireEvent.change(baseElement.querySelector('input[type=file]')!, {
        target: { files: [file] },
      });
    }
    await waitFor(() => expect(onTransaction).toHaveBeenCalledTimes(1));
    expect(fileToSrc).toHaveBeenCalledWith(file);
    const transaction = onTransaction.mock.calls[0][0];
    const original = createEditorHistory({ type: 'slide', canvas: slide });
    const edited = applyEditorTransaction(original, transaction);
    const undone = undoEditorTransaction(edited);
    expect(undone.present).toEqual(original.present);
    expect(redoEditorTransaction(undone).present).toEqual(edited.present);
    expect(fileToSrc).toHaveBeenCalledTimes(1);
    const [operation] = transaction.operations;
    if (replace) {
      expect(operation).toMatchObject({
        type: 'element.update',
        elementId: 'image-1',
        patch: { src: 'ast_uploaded' },
      });
    } else {
      expect(operation).toMatchObject({
        type: 'element.add',
        element: {
          type: mime.split('/')[0],
          src: 'ast_uploaded',
          ...(ext === 'png' ? { width: 320, height: 180 } : { ext }),
        },
      });
    }
    if (ext === 'png') expect(revokeObjectURL).toHaveBeenCalledWith('blob:local');
  });

  it('reports a failed upload without inserting anything', async () => {
    mockImageLoad();
    const onError = vi.fn();
    const { onTransaction } = renderEditor({
      host: { fileToSrc: vi.fn().mockRejectedValue(new Error('upload failed')), onError },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Insert image' }));
    fireEvent.drop(screen.getByText('Drop a file or click to choose'), {
      dataTransfer: { files: [new File(['bytes'], 'lesson.png', { type: 'image/png' })] },
    });
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'asset-read-failed',
          message: 'Unable to read file',
        }),
      ),
    );
    expect(onTransaction).not.toHaveBeenCalled();
  });

  it('keeps the image replacement picker outside the toolbar visible without host styles', async () => {
    renderEditor({
      initialSelection: { elementIds: ['image-1'], primaryId: 'image-1' },
    });

    const toolbar = await screen.findByRole('toolbar', { name: 'Image toolbar' });
    fireEvent.click(screen.getByRole('button', { name: 'Replace image' }));
    expect(toolbar.contains(screen.getByRole('dialog', { name: 'Replace image' }))).toBe(true);
    expect(getComputedStyle(toolbar).overflow).toBe('visible');
  });

  it('keeps geometry handles editable and routes canvas changes through transactions', () => {
    const { onTransaction } = renderEditor({
      initialSelection: { elementIds: ['image-1'], primaryId: 'image-1' },
    });

    expect(canvasMock.latestProps?.onElementsChange).toBeTypeOf('function');
    act(() => {
      canvasMock.latestProps?.onElementsChange?.([
        {
          type: 'element.update',
          id: 'image-1',
          props: { left: 160, top: 120, width: 300, height: 200 },
        },
      ]);
    });

    expect(onTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        operations: [
          {
            type: 'element.update',
            elementId: 'image-1',
            patch: { left: 160, top: 120, width: 300, height: 200 },
          },
        ],
      }),
    );
  });

  it.each([
    ['formula-1', 'Formula toolbar'],
    ['video-1', 'Video toolbar'],
    ['audio-1', 'Audio toolbar'],
    ['image-1', 'Image toolbar'],
    ['table-1', 'Element toolbar'],
    ['line-1', 'Line toolbar'],
  ])('provides the registered %s editing overlay', async (id, toolbarName) => {
    renderEditor({ initialSelection: { elementIds: [id], primaryId: id } });
    expect(canvasMock.latestProps?.selection).toEqual({ elementIds: [id], primaryId: id });
    expect(await screen.findByRole('toolbar', { name: toolbarName })).not.toBeNull();
  });

  it('previews the rendered audio URL and releases playback on error and unmount', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const audioSlide = (src: string): Slide => ({
      ...slide,
      elements: slide.elements.map((el) => (el.type === 'audio' ? { ...el, src } : el)),
    });
    const view = renderEditor({
      slide: audioSlide('blob:preview'),
      documentSlide: audioSlide('asset-audio-id'),
      initialSelection: { elementIds: ['audio-1'], primaryId: 'audio-1' },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview audio' }));
    await screen.findByRole('button', { name: 'Pause preview' });
    const preview = play.mock.contexts[0] as HTMLAudioElement;
    expect(preview.src).toBe('blob:preview');
    fireEvent.error(preview);
    expect(pause).toHaveBeenCalledOnce();
    expect(preview.onerror).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: 'Preview audio' }));
    await screen.findByRole('button', { name: 'Pause preview' });
    view.unmount();
    expect(pause).toHaveBeenCalledTimes(2);
  });

  it('routes an audio property edit through the canonical transaction sink', async () => {
    const { onTransaction } = renderEditor({
      initialSelection: { elementIds: ['audio-1'], primaryId: 'audio-1' },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Loop' }));
    expect(onTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        operations: [{ type: 'element.update', elementId: 'audio-1', patch: { loop: true } }],
      }),
    );
  });

  it('keeps exactly one editing style element across rerenders', () => {
    const view = renderEditor();
    expect(view.container.querySelectorAll('style')).toHaveLength(1);
    view.rerender(
      <Harness
        slide={slide}
        scale={1}
        host={{ locale: 'en-US' }}
        onTransaction={vi.fn()}
        onSelectionChange={vi.fn()}
      />,
    );
    expect(view.container.querySelectorAll('style')).toHaveLength(1);
  });

  it('uses canonical document data for clipboard commands', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText, readText: vi.fn() },
    });
    const resolved = { ...slide, elements: [{ ...elements[6], src: 'blob:preview' }] } as Slide;
    const canonical = {
      ...slide,
      elements: [{ ...elements[6], src: 'asset://image' }],
    } as Slide;
    renderEditor({
      slide: resolved,
      documentSlide: canonical,
      initialSelection: { elementIds: ['image-1'], primaryId: 'image-1' },
    });
    fireEvent.keyDown(document, { key: 'c', metaKey: true });
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(JSON.parse(writeText.mock.calls[0][0]).elements[0].src).toBe('asset://image');
  });
});
