import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

it.each([
  'examples/interactive/popbook-engine.js',
  'skills/agent-runtime/papercraft-genui/references/page-template.html',
  'skills/agent-runtime/papercraft-genui/references/sample-water-cycle.html',
])('fits the spread after portrait and landscape resizes in %s', (file) => {
  // Both HTML files ship a self-contained engine. Run each distance calculation
  // with the same camera settings, without requiring a WebGL context.
  const source = readFileSync(file, 'utf8');
  const distanceCode = source.match(/const D\s*=[\s\S]*?(?=function place\()/)?.[0];
  expect(distanceCode).toBeDefined();
  const camera = { aspect: 1 };
  const distance = runInNewContext(distanceCode + '\nD', {
    GW: 80,
    GD: 56,
    pitch: 50,
    fov: 26,
    camera,
  });
  for (const aspect of [390 / 844, 16 / 9, 3]) {
    camera.aspect = aspect;
    const d = distance({ dist: 'fit', at: [0, 0] });
    // The near edge of the tilted page is the widest edge on screen.
    const tilt = (50 * Math.PI) / 180;
    const near = d - 28 * Math.cos(tilt);
    const halfHeight = near * Math.tan((13 * Math.PI) / 180);
    expect(halfHeight * aspect).toBeGreaterThanOrEqual(40);
    expect(halfHeight).toBeGreaterThanOrEqual(28 * Math.sin(tilt));
    expect(distance({ dist: 34, at: [20, 0] })).toBe(34);
  }
});
