import { describe, expect, it } from 'vitest';
import { isTextOverflow, normalizeElement, validateScene } from '@openmaic/dsl';

const overflow = { key: 'v1:' + 'a'.repeat(64), left: 0, top: 0, right: 0, bottom: 0 };
const text = {
  type: 'text',
  id: 'a',
  rotate: 0,
  width: 220,
  height: 182,
  left: 10,
  top: 20,
  content: 'short',
};
function validate(element: unknown) {
  return validateScene({
    id: 's',
    stageId: 'c',
    type: 'slide',
    title: 'one',
    order: 1,
    content: { type: 'slide', canvas: { elements: [element] } },
  });
}
describe('optional slide sizing', () => {
  it('leaves legacy frames unmarked and preserves measured zero on round trip', () => {
    const legacy = normalizeElement(text);
    expect(legacy).not.toHaveProperty('autoHeight');
    expect(legacy).not.toHaveProperty('textOverflow');
    expect(validate(legacy).valid).toBe(true);
    const current = { ...legacy, autoHeight: true, textOverflow: overflow };
    expect(normalizeElement(JSON.parse(JSON.stringify(current)))).toEqual(current);
    expect(validate(current).valid).toBe(true);
  });
  it('keeps asymmetric extents independent of shape geometry', () => {
    const shape = normalizeElement({
      ...text,
      type: 'shape',
      text: { content: 'label' },
      textOverflow: { ...overflow, top: 17.5, bottom: 44.5 },
    });
    expect(validate(shape).valid).toBe(true);
    expect(shape).toMatchObject({ height: 182, textOverflow: { top: 17.5, bottom: 44.5 } });
  });
  it.each([
    null,
    {},
    { ...overflow, key: 'bad' },
    { ...overflow, top: -1 },
    { ...overflow, left: NaN },
    { ...overflow, right: Infinity },
    { ...overflow, bottom: '0' },
    { ...overflow, extra: 1 },
  ])('rejects invalid extents %j', (value) => {
    expect(isTextOverflow(value)).toBe(false);
    expect(validate({ ...text, textOverflow: value }).valid).toBe(false);
  });
  it.each([
    { autoHeight: false },
    { autoHeight: 'true' },
    { autoHeight: true, rotate: 15 },
    { autoHeight: true, vertical: true },
    { autoHeight: true, groupId: 'g' },
    { type: 'shape', autoHeight: true },
    { type: 'table', textOverflow: overflow },
    { type: 'shape', textOverflow: overflow },
  ])('rejects unauthorized layout %j', (props) => {
    expect(validate({ ...text, ...props }).valid).toBe(false);
  });
});
