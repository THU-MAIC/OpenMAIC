const HEADER = 'x-openmaic-slide-sizing';
export const SIZING_UPGRADE_REQUIRED = 'SLIDE_SIZING_UPGRADE_REQUIRED';
// Intermediate clients deliberately send no capability until manual sizing is wired.

// Deployment barrier, not authorization. Enforce only after all write hosts and
// draft recovery clients have been upgraded, before issuing the first marker.
export function needsSizingUpgrade(request: Request): boolean {
  return (
    process.env.OPENMAIC_REQUIRE_SLIDE_SIZING_WRITER === '1' &&
    request.method === 'PUT' &&
    request.headers.get(HEADER) !== '1'
  );
}

export function isSizingUpgradeError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === SIZING_UPGRADE_REQUIRED
  );
}
