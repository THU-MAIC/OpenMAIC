import type { LinePoint } from '@openmaic/dsl';

type ActiveLinePoint = Exclude<LinePoint, ''>;

export interface LinePointMarkerProps {
  id: string;
  position: 'start' | 'end';
  type: ActiveLinePoint;
  baseSize: number;
  color?: string;
}

const MARKER_PATHS: Record<ActiveLinePoint, string> = {
  dot: 'm0 5a5 5 0 1 0 10 0a5 5 0 1 0 -10 0z',
  arrow: 'M0,0 L10,5 0,10 Z',
};

export function LinePointMarker({ id, position, type, baseSize, color }: LinePointMarkerProps) {
  const unitSize = Math.max(2, baseSize);
  const rotation = type === 'arrow' && position === 'start' ? 180 : 0;
  const scaleFactor = unitSize * 0.3;

  return (
    <marker
      id={`${id}-${type}-${position}`}
      markerUnits="userSpaceOnUse"
      orient="auto"
      markerWidth={unitSize * 3}
      markerHeight={unitSize * 3}
      refX={unitSize * 1.5}
      refY={unitSize * 1.5}
    >
      <path
        d={MARKER_PATHS[type]}
        fill={color}
        transform={`scale(${scaleFactor}, ${scaleFactor}) rotate(${rotation}, 5, 5)`}
      />
    </marker>
  );
}
