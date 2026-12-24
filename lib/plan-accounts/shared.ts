/** What the settings page and the server exchange while a plan account is connected. */

export type PlanAccountStart = {
  attemptId: string;
  /** The page to open. */
  url: string;
  /** Epoch ms. */
  expiresAt: number;
} & (
  | { flow: 'browser' }
  /** The user enters `userCode` on that page. Ask for the outcome every `interval` seconds. */
  | { flow: 'code'; userCode: string; interval: number }
);

export type PlanAccountOutcome =
  | 'pending'
  | 'connected'
  | 'denied'
  | 'expired'
  | 'failed'
  | 'cancelled';
