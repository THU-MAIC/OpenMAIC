import 'server-only';

export function pblWhiteboardEnabled() {
  return ['true', '1'].includes(process.env.OPENMAIC_PBL_V3_WHITEBOARD ?? '');
}

export function pblWhiteboardTeachingRole(role: string) {
  return ['mentor', 'discussion', 'planner', 'coder'].includes(role);
}

export const pblWhiteboardLayout =
  'Whiteboard layout: the learner can use a speech bubble beside the tutor avatar, a floating conversation window, or a docked assistant. The active layout is unobserved. The whiteboard can be closed and reopened from the workbench header.';
