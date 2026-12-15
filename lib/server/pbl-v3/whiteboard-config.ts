import 'server-only';

export function pblWhiteboardEnabled() {
  return ['true', '1'].includes(process.env.OPENMAIC_PBL_V3_WHITEBOARD ?? '');
}

export function pblWhiteboardTeachingRole(role: string) {
  return ['mentor', 'discussion', 'planner', 'coder'].includes(role);
}

export const pblWhiteboardLayout =
  'When a drawing would help, read the board teaching guide with wb_read({includeGuide: true}) before composing the drawing, unless the guide is already in context. Introduce one idea in the reply, draw its related strokes together, and explain what the learner should notice. Introduce the next idea before drawing its picture, including across model requests. When replacing a page, keep the current diagram during the introduction, then draw the first new stroke with newPage: true to switch pages in that write. If the learner asks only to clear the board, clear it immediately. A layout correction can be silent. The learner can use the tutor avatar, a floating conversation window, or a docked assistant. They can close and reopen the whiteboard from the workbench header. The saved board in the request tail describes your work. The learner’s current layout, visible board and playback position are unobserved.';
