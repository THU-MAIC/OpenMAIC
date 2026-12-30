import type { LinePoint, LineStyleType } from '@openmaic/dsl';

/** Preset descriptor for inserting a straight, elbow, or curved connector line. */
export interface LinePoolItem {
  path: string;
  style: LineStyleType;
  points: [LinePoint, LinePoint];
  isBroken?: boolean;
  isBroken2?: boolean;
  isCurve?: boolean;
  isCubic?: boolean;
}

export interface LinePresetGroup {
  type: string;
  children: LinePoolItem[];
}

const STRAIGHT_LINE_PRESETS: LinePoolItem[] = [
  { path: 'M 0 0 L 20 20', style: 'solid', points: ['', ''] },
  { path: 'M 0 0 L 20 20', style: 'dashed', points: ['', ''] },
  { path: 'M 0 0 L 20 20', style: 'solid', points: ['', 'arrow'] },
  { path: 'M 0 0 L 20 20', style: 'dashed', points: ['', 'arrow'] },
  { path: 'M 0 0 L 20 20', style: 'solid', points: ['', 'dot'] },
];

const CONNECTOR_LINE_PRESETS: LinePoolItem[] = [
  {
    path: 'M 0 0 L 0 20 L 20 20',
    style: 'solid',
    points: ['', 'arrow'],
    isBroken: true,
  },
  {
    path: 'M 0 0 L 10 0 L 10 20 L 20 20',
    style: 'solid',
    points: ['', 'arrow'],
    isBroken2: true,
  },
  {
    path: 'M 0 0 Q 0 20 20 20',
    style: 'solid',
    points: ['', 'arrow'],
    isCurve: true,
  },
  {
    path: 'M 0 0 C 20 0 0 20 20 20',
    style: 'solid',
    points: ['', 'arrow'],
    isCubic: true,
  },
];

export const LINE_LIST: LinePresetGroup[] = [
  { type: 'Straight', children: STRAIGHT_LINE_PRESETS },
  { type: 'Connectors & Curves', children: CONNECTOR_LINE_PRESETS },
];
