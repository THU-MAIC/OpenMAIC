# Host auth methods

This directory is where a deployment keeps its own owner auth methods (see
"Owner identity" in the repository README): a session cookie, an API key, or
a gateway-signed token such as the README's JWT recipe. OpenMAIC ships nothing
here.

Together with `host/` it is the only place outside core that may read identity headers: the
boundary test (`tests/server/identity/cookie-guard.test.ts`) fails on gateway
identity headers (`cf-access-*`, `x-goog-iap-jwt-assertion`,
`x-forwarded-user`, ...) and on reads of an incoming `Authorization` header
anywhere else, including the rest of `lib/server/identity/`. Code here uses
the public surface (`@/lib/server/identity`), not the resolution internals.

Register the methods in `host/server.ts` with
`configureOwnerAuthentication({ methods: [...] })`. New methods can be kept in
`host/` as well, which is where all other code of a deployment goes (see
[host/README.md](../../../../host/README.md)); this directory keeps working.

The request gate (`runtime/server/gate.ts`) mints the anonymous owner cookie on page navigations (see
`../navigation.ts`). It decides from environment settings alone. Set
`OWNER_ANONYMOUS_PREMINT=false` only when your registration sets
`anonymousFallback: false`. The server warns at startup if pre-minting stays on
in that configuration. If you allow anonymous visitors, keep pre-minting on and
answer `anonymousOwner: false` in `host/proxy.ts` only for requests your methods
authenticate.
