/**
 * Sections of the settings dialog: Models and services shows the workspace's
 * model configuration, which lives on the server; Skills and General are the
 * user's own, and General holds where course code runs. The capability values
 * (`providers`, `image`, ...) and the retired section names (`token-plan`,
 * `sandbox`, `course-models`) are still accepted from openers so an old link
 * lands on the page that holds them now.
 */
export type SettingsSection =
  | 'general'
  | 'skills'
  | 'model-services'
  | 'providers'
  | 'tts'
  | 'asr'
  | 'pdf'
  | 'image'
  | 'video'
  | 'web-fetch'
  | 'web-search'
  /** Retired: lands on Models and services. */
  | 'token-plan'
  /** Retired: lands on General. */
  | 'sandbox'
  /** Retired: lands on Models and services. */
  | 'course-models';

/** The settings sections where users manage their model providers. */
export type ProviderSettingsSection = 'model-services';
