import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';

// Onboarding alone takes several minutes with two workers. Split its tests
// across three jobs with fullyParallel, then group the other files by time.
// The last job takes everything else, including new specs.
const onboarding = /[\\/]pbl-v3-onboarding\.spec\.ts$/;
const groups = [
  /[\\/](pbl-(course-end|preview-activity|v3-(application|conversation|report|workspace))|whiteboard-pick-transition)\.spec\.ts$/,
  /[\\/](mobile-home|mobile-classroom|generation-flow|slide-editor-double-click-insert)\.spec\.ts$/,
  /[\\/](mobile-(home-materials|home-recording|classroom-panels|classroom-suggested-replies|discussion-toolbar|settings-scroll)|export-pptx-submenus|slide-editor-drag-without-touch-events)\.spec\.ts$/,
  /[\\/](runtime-client|course-end|cue-user-options)\.spec\.ts$/,
];

function ciShard(value: string | undefined): PlaywrightTestConfig {
  if (!value) return {};
  if (!/^[1-8]$/.test(value)) throw new Error(`Invalid E2E_SHARD: ${value}`);
  const current = Number(value);
  if (current <= 3) return { testMatch: onboarding, shard: { current, total: 3 } };
  if (current === 8) return { testIgnore: [onboarding, ...groups] };
  return { testMatch: groups[current - 4] };
}

export default defineConfig({
  testDir: './e2e/tests',
  ...ciShard(process.env.E2E_SHARD),
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // CI builds the production bundle in a dedicated workflow step, so this
  // process only drives Chromium. Two workers fit a 4-core runner.
  workers: process.env.CI ? 2 : undefined,
  // CI names every test as it finishes (`list`): with `html` alone the run
  // printed one unflushed line of dots, so a stall said nothing about which
  // test it was.
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  // Every test, its hooks and fixtures included, gets 30 s (Playwright's
  // default, stated so a spec that raises it does so explicitly).
  timeout: 30_000,
  // Each shard's run stops inside the job's 20-minute budget (a passing shard
  // takes about 3 minutes after a 4-minute setup): Playwright then reports the
  // tests still running by name, and the report is uploaded, instead of the job
  // being cancelled with neither.
  globalTimeout: process.env.CI ? 13 * 60_000 : undefined,
  use: {
    baseURL: 'http://localhost:3002',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    // In CI the production build runs as a dedicated workflow step before
    // Playwright, so this only boots the already-built server (`pnpm start`).
    // The 120s budget covers startup, not the (much slower) build. Locally we
    // run the dev server.
    //
    // The server refuses to start without DATABASE_URL (courses are stored in
    // PostgreSQL). CI provides a Postgres service and sets it for the job;
    // locally run `pnpm db:up` and set it in .env.local or the environment.
    // Specs seed their courses through the app's course commands
    // (e2e/fixtures/server-seed.ts), each under a fresh id.
    command: process.env.CI ? 'pnpm start' : 'pnpm dev',
    url: 'http://localhost:3002',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    // Enable the MAIC Editor (Pro mode) so editor e2e can reach it. This is a
    // build-time NEXT_PUBLIC_* flag: in CI it must be set on the dedicated
    // `pnpm build` step; locally `pnpm dev` reads it here.
    env: {
      PORT: '3002',
      NEXT_PUBLIC_MAIC_EDITOR_ENABLED: 'true',
      NEXT_PUBLIC_COURSEWARE_REFERENCE_ENABLED: 'true',
    },
  },
});
