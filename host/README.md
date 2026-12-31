# Your deployment's own code

OpenMAIC calls the four files here and ships them empty. Replace them, and add
any others beside them, to connect your accounts, limits and interface without
editing other files. An upgrade then has nothing to conflict with.

| File | Called |
| --- | --- |
| `server.ts` | Once at the start of the web server and of the Runtime |
| `web.tsx` | Around every page |
| `proxy.ts` | First for every request, with a standard `Request`. Restart `pnpm dev` after a change |
| `next.ts` | When Next.js reads its configuration |

Build again after a change. Examples and the exact rules are in
[Hosting and identity](../packages/docs/content/docs/hosting.mdx#the-host-directory).
