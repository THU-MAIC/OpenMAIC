/** Observed speech lifecycle; callbacks never imply that synthesis was audible. */
export interface DiscussionPlaybackEvent {
  messageId: string;
  partId: string;
  state:
    | 'queued'
    | 'started'
    | 'ended'
    | 'failed'
    | 'paused'
    | 'resumed'
    | 'cancelled'
    | 'muted'
    | 'disabled';
  audible?: boolean;
  errorCode?: string;
  attempt?: PlayAttempt;
  failureReason?: PlayFailure | 'element_error';
  cancelSource?: PlaybackCancellation;
}

export type PlaybackCancellation =
  | 'manual_stop'
  | 'soft_close_confirmed'
  | 'scene_switch'
  | 'new_message'
  | 'unmount'
  | 'disabled'
  | 'muted'
  | 'error'
  | 'session_end'
  | 'unknown';

export type PlayFailure = 'not_allowed' | 'abort' | 'not_supported' | 'other';

export interface PlayAttempt {
  readonly sequence: number;
  readonly trigger: 'auto' | 'resume' | 'retry_click';
}

/** Diagnostics never advance the speech lifecycle. A late rejection belongs to the original attempt. */
export type PlayDiagnostic = Pick<DiscussionPlaybackEvent, 'messageId' | 'partId'> & {
  attempt: PlayAttempt;
} & (
    | { kind: 'attempt' }
    | { kind: 'stale'; reason: PlayFailure; cause: PlaybackCancellation | 'pause' | 'replaced' }
  );
