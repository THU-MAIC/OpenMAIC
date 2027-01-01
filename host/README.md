# Your deployment's own code

OpenMAIC calls the four files here and ships them empty. Replace them, and add
any others beside them, to connect your accounts, limits and interface without
editing other files. An upgrade then has nothing to conflict with.

| File | Called |
| --- | --- |
| `server.ts` | `registerHost()` once at the start of the Runtime; `renderBootstrap()` and `renderHtmlHead()` for every page |
| `web.tsx` | In the browser: providers around every page, pages of your own, a wrapper for the classroom, what `/` is |
| `proxy.ts` | First for every request, with a standard `Request`. In `pnpm dev` not for the files Vite serves itself, such as scripts. Restart `pnpm dev` after a change |
| `vite.ts` | When Vite reads its configuration, for the build and for `pnpm dev` |

`web.tsx` is part of the browser's bundle and read synchronously. What differs by request,
such as the site's name by domain, comes from `renderBootstrap()`, and the page reads it
with `useBootstrap()`. Those values are sent without the access code: put nothing private
in them. `renderHtmlHead()` gives the title, icons and share tags; it is put in as it is, so
escape what comes from a request. `extraRoutes` come after core's pages and cannot replace
one: `resolveHomeMode` and `ClassroomWrapper` change those two.

A Runtime entry of your own passes `await webApp()` (`runtime/web-app.ts`) to
`startRuntime()`, together with what it adds.

Build again after a change. Examples and the exact rules are in
[Hosting and identity](../packages/docs/content/docs/hosting.mdx#the-host-directory).
