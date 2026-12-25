# Service calls

Every request to a paid service passes the hook a host registers with
`configureServiceCalls`. The host's side is in
[Hosting](../../../packages/docs/content/docs/hosting.mdx) under "Service calls".
This note is for code that calls a service, or moves such a call.

A request meets the hook in its transport: `providerFetch`, `proxyFetch`, and the
deployment's model transport. The transport needs two things from its callers.

**What the call is.** The function that calls each kind of service says so, and
nothing else has to: `callLLM` and `streamLLM`, `generateTTS`, the voice registration
adapters, `transcribeAudio`, `generateImage`, `generateVideo`, `searchWeb`,
`fetchAndExtractUrl`, `parsePDF`, `parseMedia`. Call these wherever the code runs. A
new adapter goes behind one of them and sends with a transport. A new kind of call
gets a function of its own around `runServiceCall`. An SDK that must send by itself
goes through `serviceSdkCall`.

**Whom it is for.** Set once, where the work starts:

| Work that starts in | Is attributed by |
|---|---|
| A page's route | `withRequestServiceCaller(req, handler)`, which also answers with a refusal. `answerForOwner` for a route that resolved the owner itself. Both read the course from the header that the page sets with `courseHeader` (`lib/service-course.ts`). |
| A request of the Runtime | `runtime/server/http.ts`, for every operation |
| A claimed execution in the background | `runGenerationExecution`, from its context |
| Anything else that outlives its request | `withServiceCaller({ ownerId, … }, work)` |

So when a call moves from a page's route to the Runtime:

- In an operation's handler nothing is needed.
- In a background worker, run it inside `runGenerationExecution`, or
  `withServiceCaller` with the current owner and the course or conversation. A queue
  that is woken by a request does not inherit the right owner.
- A failure is told by `runFailureCode(error)`, which knows a refusal. `lastError` and
  `cause` must still lead to it: keep `cause` when wrapping an error.
- Work that a restart resumes stores `acceptedServiceCallId()` with the task and
  passes it back as `resume`.
- Delete the old route together with its `withRequestServiceCaller`.

`tests/server/service-calls/coverage.test.ts` lists every file that can send a
request. It fails when a file starts sending, or a route starts calling a service,
without being accounted for.
