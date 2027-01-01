/** Layout rules, independent of the request's device classification. */
export const MOBILE_LAYOUT_QUERY = '(max-width: 767px), (max-height: 500px) and (pointer: coarse)';
/** Tailwind's `md` seen from below: the workspace has no rail, only its phone bars. */
export const WORKSPACE_PHONE_QUERY = '(max-width: 767px)';
export const WORKSPACE_NARROW_QUERY = '(max-width: 1023px)';
