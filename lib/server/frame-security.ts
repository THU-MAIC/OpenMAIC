/**
 * The anti-framing response headers for `ALLOWED_FRAME_ANCESTORS`. Always has
 * CSP `frame-ancestors`; the legacy `X-Frame-Options: SAMEORIGIN` only when no
 * other origins are configured, since it has no allow-list syntax and would
 * block approved cross-origin embeds.
 */
export function buildFrameSecurityHeaders(
  rawAllowedAncestors?: string,
): { key: string; value: string }[] {
  const configuredAncestors = (rawAllowedAncestors ?? '').trim().split(/\s+/).filter(Boolean);

  if (configuredAncestors.length === 0) {
    return [
      { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
      { key: 'Content-Security-Policy', value: "frame-ancestors 'self'" },
    ];
  }

  return [
    {
      key: 'Content-Security-Policy',
      value: `frame-ancestors 'self' ${configuredAncestors.join(' ')}`,
    },
  ];
}

/** Adds them to an answer that does not set its own. */
export function applyFrameSecurityHeaders(headers: Headers): void {
  for (const { key, value } of buildFrameSecurityHeaders(process.env.ALLOWED_FRAME_ANCESTORS)) {
    if (!headers.has(key)) headers.set(key, value);
  }
}
