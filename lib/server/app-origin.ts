/**
 * Where the app is on the web, as its operator says (`OPENMAIC_APP_ORIGIN`), or
 * undefined. For work without a request of the browser to learn it from.
 */
export function configuredAppOrigin(): string | undefined {
  const configured = process.env.OPENMAIC_APP_ORIGIN?.trim();
  if (!configured) return undefined;
  try {
    const url = new URL(configured);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
      return undefined;
    }
    return url.origin;
  } catch {
    return undefined;
  }
}
