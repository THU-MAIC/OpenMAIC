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
}
