let servesPublicly = false;

/** This process serves browsers publicly, for as long as it runs. */
export function secureCookiesForPublicSite(): void {
  servesPublicly = true;
}

/**
 * Whether the app's own cookies (the anonymous owner cookie and the
 * ACCESS_CODE cookie) carry `Secure`. Production sets it by default, and so
 * does a Runtime that serves browsers publicly, whatever its `NODE_ENV`;
 * plain-HTTP deployments opt out with the exact value COOKIE_SECURE=0
 * (browsers keep a `Secure` cookie only over HTTPS or on localhost, and Safari
 * not even there, so without the opt-out every request mints a fresh owner and
 * the access code is asked for again).
 */
export function cookiesAreSecure(): boolean {
  return (
    (process.env.NODE_ENV === 'production' || servesPublicly) && process.env.COOKIE_SECURE !== '0'
  );
}
