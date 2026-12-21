# Host auth methods

This directory is where a deployment keeps its own owner auth methods (see
"Owner identity" in the repository README): a session cookie, an API key, or
a gateway-signed token such as the README's JWT recipe. OpenMAIC ships nothing
here.

It is the only place outside core that may read identity headers: the
boundary test (`tests/server/identity/cookie-guard.test.ts`) fails on gateway
identity headers (`cf-access-*`, `x-goog-iap-jwt-assertion`,
`x-forwarded-user`, ...) and on reads of an incoming `Authorization` header
anywhere else, including the rest of `lib/server/identity/`. Code here uses
the public surface (`@/lib/server/identity`), not the resolution internals.

In `lib/server/instrumentation-node.ts`, call
`configureOwnerAuthentication({ methods: [...] })` before
`validateOwnerIdentityConfiguration()`.

The proxy mints the anonymous owner cookie on page navigations
(`anonymousOwnerForNavigation` in `proxy.ts`, see `../navigation.ts`). It decides
from environment settings alone. Set `OWNER_ANONYMOUS_PREMINT=false` only when
your registration sets `anonymousFallback: false`. The server warns at startup
if pre-minting stays on in that configuration. If you allow anonymous visitors,
keep pre-minting on and skip it only for requests your methods authenticate.
