import { describe, expect, it } from 'vitest';
import type { PPTElement, PPTLineElement, Slide } from '@openmaic/dsl';
import {
  createElementIdMap,
  createSlideIdMap,
  getElementListRange,
  getLineElementLength,
  getRectRotatedOffset,
  isElementInViewport,
} from '@/lib/utils/element';

describe('element utilities', () => {
  it('computes rotated bounding corner offset', () => {
    expect(getRectRotatedOffset({ left: 10, top: 20, width: 100, height: 40, rotate: 0 })).toEqual({
      offsetX: 0,
      offsetY: 0,
    });

    const rotated90 = getRectRotatedOffset({
      left: 0,
      top: 0,
      width: 100,
      height: 50,
      rotate: 90,
    });
    expect(rotated90.offsetX).toBeCloseTo(25);
    expect(rotated90.offsetY).toBeCloseTo(-25);
  });

  it('computes combined bounds across mixed elements', () => {
    const elements: PPTElement[] = [
      {
        id: 't1',
        type: 'text',
        left: 20,
        top: 30,
        width: 100,
        height: 40,
        rotate: 0,
        content: '<p>A</p>',
        defaultFontName: 'Arial',
        defaultColor: '#000',
      },
      {
        id: 'l1',
        type: 'line',
        left: 200,
        top: 100,
        width: 2,
        start: [0, 0],
        end: [50, 0],
        curve: [25, 80],
        style: 'solid',
        color: '#000',
        points: ['', ''],
      },
    ];

    expect(getElementListRange(elements)).toEqual({
      minX: 20,
      maxX: 250,
      minY: 30,
      maxY: 180,
    });
  });

  it('computes line length via Euclidean distance', () => {
    const line: PPTLineElement = {
      id: 'l1',
      type: 'line',
      left: 0,
      top: 0,
      width: 2,
      start: [10, 20],
      end: [13, 24],
      style: 'solid',
      color: '#000',
      points: ['', ''],
    };
    expect(getLineElementLength(line)).toBe(5);
  });

  it('remaps slide and element IDs while preserving shared groupId pairing', () => {
    const slides = [{ id: 's1' }, { id: 's2' }] as Slide[];
    const slideMap = createSlideIdMap(slides);
    expect(Object.keys(slideMap)).toEqual(['s1', 's2']);
    expect(slideMap.s1).not.toBe('s1');
    expect(slideMap.s1).not.toBe(slideMap.s2);

    const elements = [
      { id: 'e1', groupId: 'g1' },
      { id: 'e2', groupId: 'g1' },
      { id: 'e3' },
    ] as PPTElement[];
    const { elIdMap, groupIdMap } = createElementIdMap(elements);
    expect(Object.keys(elIdMap)).toEqual(['e1', 'e2', 'e3']);
    expect(Object.keys(groupIdMap)).toEqual(['g1']);
    expect(elIdMap.e1).not.toBe(elIdMap.e2);
    expect(groupIdMap.g1).not.toBe('g1');
  });

  it('checks whether an element fits vertically inside a scroll container', () => {
    const makeEl = (top: number, bottom: number) =>
      ({ getBoundingClientRect: () => ({ top, bottom }) }) as unknown as HTMLElement;

    const parent = makeEl(100, 500);
    expect(isElementInViewport(makeEl(100, 500), parent)).toBe(true);
    expect(isElementInViewport(makeEl(150, 450), parent)).toBe(true);
    expect(isElementInViewport(makeEl(99, 450), parent)).toBe(false);
    expect(isElementInViewport(makeEl(150, 501), parent)).toBe(false);
  });
});
