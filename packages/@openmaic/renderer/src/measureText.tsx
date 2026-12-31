'use client';

import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import type { PPTTextElement, PPTShapeElement, Slide } from '@openmaic/dsl';
import { SlideCanvas } from './SlideCanvas';
import { SlideRendererProvider } from './context';
import { completeInlineMath } from './utils/inlineMath';

/** Local logical pixels before outer rotation. Each side is overflow beyond the frame. */
export interface TextLayout {
  /** Rounded up, including classroom padding for text, label only for shapes. */
  naturalHeight: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

type TextMetricsResult = TextLayout | Pick<TextLayout, 'naturalHeight'>;

function read(
  root: HTMLElement,
  element: PPTTextElement | PPTShapeElement,
): TextMetricsResult | undefined {
  const shape = element.type === 'shape';
  const frame = root.querySelector(shape ? '.base-element-shape' : '.base-element-text');
  const prose = frame?.querySelector('.ProseMirror-static');
  const box = frame?.getBoundingClientRect();
  if (
    !prose ||
    !box ||
    !box.width ||
    !box.height ||
    Math.abs(box.width - element.width) > 0.02 ||
    Math.abs(box.height - element.height) > 0.02
  )
    return;
  const body = prose.getBoundingClientRect();
  const padded = prose.parentElement!.getBoundingClientRect();
  const naturalHeight = Math.ceil(shape ? body.height : padded.height);
  const range = document.createRange();
  range.selectNodeContents(prose);
  let { left, top, right, bottom } = shape ? body : padded;
  const include = (rect: DOMRect) => {
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  };
  for (const rect of range.getClientRects()) include(rect);
  // Range misses nested boxes with no text. Include each formula's own line
  // fragments, but skip its clipped SVGs and other KaTeX positioning helpers.
  for (const node of prose.querySelectorAll(':not(.katex *)')) {
    if (node.tagName === 'LI') {
      const style = getComputedStyle(node);
      // Outside ::marker has no DOM rect. Do not certify zero overflow.
      if (
        style.listStylePosition === 'outside' &&
        (style.listStyleType !== 'none' || style.listStyleImage !== 'none')
      )
        return shape ? undefined : { naturalHeight };
    }
    for (const rect of node.getClientRects()) include(rect);
  }
  const outward = (value: number) => Math.max(0, Math.ceil(value * 64) / 64);
  return {
    naturalHeight,
    left: outward(box.left - left),
    top: outward(box.top - top),
    right: outward(right - box.right),
    bottom: outward(bottom - box.bottom),
  };
}

// Trigger unicode-range fonts for the actual runs before consulting fonts.ready.
// The probe is hidden, so waiting for a paint to request a face is unreliable.
async function settleTextFonts(host: HTMLElement) {
  const runs = new Map<string, string[]>();
  for (const prose of host.querySelectorAll('.ProseMirror-static')) {
    const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.parentElement || !node.textContent) continue;
      const style = getComputedStyle(node.parentElement);
      const spec =
        style.fontStyle + ' ' + style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
      const parts = runs.get(spec) ?? [];
      parts.push(node.textContent);
      runs.set(spec, parts);
    }
  }
  await Promise.all(Array.from(runs, ([spec, parts]) => document.fonts.load(spec, parts.join(''))));
  await document.fonts.ready;
}

/**
 * Measure sanitized horizontal text and shape labels in the current browser.
 * A missing ID means unknown, including when cancelled or fonts fail to settle.
 * Callers own any resizing decisions. The supplied slide is never edited.
 */
export async function measureClassroomText(
  slide: Slide,
  ids: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Map<string, TextLayout>> {
  const complete = new Map<string, TextLayout>();
  for (const [id, result] of await measureClassroomTextMetrics(slide, ids, signal)) {
    if ('left' in result) complete.set(id, result);
  }
  return complete;
}

/**
 * Measure sanitized classroom text, keeping heights for horizontal text with outside
 * list markers. Check for 'left' before using any of the four overflow sides.
 */
export async function measureClassroomTextMetrics(
  slide: Slide,
  ids: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Map<string, TextMetricsResult>> {
  const empty = new Map<string, TextMetricsResult>();
  if (
    !ids.size ||
    signal?.aborted ||
    typeof document === 'undefined' ||
    !document.body ||
    !document.fonts ||
    typeof requestAnimationFrame !== 'function' ||
    typeof cancelAnimationFrame !== 'function' ||
    typeof ResizeObserver !== 'function'
  )
    return empty;
  const elements = slide.elements
    .filter(
      (e): e is PPTTextElement | PPTShapeElement =>
        ids.has(e.id) &&
        ((e.type === 'text' && !e.vertical) || (e.type === 'shape' && !!e.text?.content.trim())),
    )
    .map((e) => ({ ...e, rotate: 0, left: 0, top: 0 }));
  if (!elements.length) return empty;
  const host = document.createElement('div');
  host.style.cssText =
    'position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;contain:strict;width:100vw;height:100vh';
  host.inert = true;
  const root = createRoot(host);
  document.body.appendChild(host);
  const copy = { ...slide, background: undefined, elements };
  let frame = 0;
  let timer = 0;
  let cancel: () => void = () => {};
  try {
    const stop = new Promise<Map<string, TextMetricsResult>>((resolve) => {
      cancel = () => resolve(empty);
      timer = window.setTimeout(cancel, 500);
      signal?.addEventListener('abort', cancel, { once: true });
    });
    const run = async () => {
      flushSync(() =>
        root.render(
          <SlideRendererProvider slide={copy} classroomSizing>
            <SlideCanvas
              mathPriority="background"
              scale={1}
              chrome={false}
              slide={copy}
              elementIdPrefix="layout-probe-"
            />
          </SlideRendererProvider>,
        ),
      );
      completeInlineMath(host);
      try {
        await settleTextFonts(host);
      } catch {
        return empty;
      }
      if (!host.isConnected || signal?.aborted) return empty;
      const sample = async () => {
        await new Promise<void>((resolve) => {
          frame = requestAnimationFrame(() => resolve());
        });
        const result = new Map<string, TextMetricsResult>();
        if (document.fonts.status !== 'loaded') return result;
        const nodes = new Map(
          Array.from(
            host.querySelectorAll<HTMLElement>('[id^="layout-probe-"]'),
            (n) => [n.id, n] as const,
          ),
        );
        for (const element of elements) {
          const node = nodes.get('layout-probe-' + element.id);
          const layout = node && read(node, element);
          if (layout) result.set(element.id, layout);
        }
        return result;
      };
      const first = await sample();
      const second = await sample();
      for (const [id, value] of second)
        if (JSON.stringify(first.get(id)) !== JSON.stringify(value)) second.delete(id);
      return second;
    };
    return await Promise.race([stop, run()]);
  } finally {
    signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    try {
      cancelAnimationFrame(frame);
    } finally {
      try {
        root.unmount();
      } finally {
        host.remove();
      }
    }
  }
}
