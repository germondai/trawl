# @trawltools/client

A typed HTTP client for TRAWL's native API. Uses ofetch and standard Web APIs in
Node.js 22+, Bun, Deno 2 and modern browsers. Both ESM and CommonJS exports include
TypeScript declarations. The client does not install or launch a browser.

## Install

Install with `npm install @trawltools/client@1.0.0`, `bun add @trawltools/client@1.0.0`
or `deno add npm:@trawltools/client@1.0.0`.

## Build and install locally

From the repository root:

```sh
bun install --frozen-lockfile
bun --cwd packages/client build
npm pack ./packages/client --ignore-scripts
npm install ./trawltools-client-1.0.0.tgz
```

## Scrape

```ts
import { Trawl } from "@trawltools/client"

const trawl = new Trawl({ baseURL: "http://localhost:8191" })
const page = await trawl.scrape({
  url: "https://nopecha.com/demo/cloudflare",
  maxTimeout: 60_000,
  screenshot: true,
})

console.log(page.html, page.totalMs, page.timings)
```

All native scrape options are available, including cookies, an upstream proxy,
screenshots, response capture, MHTML, favicons and blocked evidence. Requests return
`ScrapeResponse`, the JSON API representation. Use `html` for decoded text.
The `responseBody` option controls whether `body` is omitted, kept in its legacy
byte representation or returned as base64. See [Response body bytes](#response-body-bytes).

Offline WAF provider metadata appears in `page.waf` by default on supported servers.
Set `detectWaf: false` to opt out, or disable it instance-wide with `WAF_DETECTION_ENABLED=false`.
It identifies signatures without changing challenge solving. Failures retain the
metadata in `TrawlError.waf`. This feature requires the server changes
under Unreleased and its local wafmeow helper; older servers may omit the field.

### Send JSON to the target

```ts
await trawl.scrape({
  url: "https://example.com/search",
  method: "POST",
  body: { query: "developer", page: 1 },
})
```

A plain object or array in `body` is JSON-serialized and gets a target
`Content-Type: application/json` unless you supplied a Content-Type header.
The SDK does not change the target method or mutate your options. This works with
scrape, read, extract, browser helpers and session scraping.

String bodies are forwarded unchanged and still need an explicit target
Content-Type when non-empty. Use strings for form-encoded, XML or other raw text.
FormData, binary buffers, streams and other non-plain objects are not automatically
encoded; unsupported or unserializable bodies reject with TypeError before sending.
The native HTTP API receives a string body; this convenience belongs
to the SDK. For explicit binary input, send a canonical base64 string with
`bodyEncoding: "base64"` and a target Content-Type. POST supports browser replay;
other binary methods require `maxTier: 1` without browser state. Check the instance
capabilities before using this feature. Constructor headers authenticate the API connection, separately from
the target headers in the scrape options.

Target Basic, Bearer and API-key authentication use `targetAuth` with explicit
`maxTier: 1`, independently of constructor `apiKey`. Browser sessions, imported
cookies, skipHttp and screenshots cannot be combined with target Auth. Header
credentials are stripped on cross-origin redirects, and authenticated requests
do not share clearance sessions. See the native API reference for the union and limits.

## Read, extract and browser helpers

```ts
const article = await trawl.read({
  url: "https://example.com/article",
  format: "markdown", // or "text"
  maxCharacters: 20_000,
})
console.log(article.title, article.text, article.truncated)

const records = await trawl.extract({
  url: "https://example.com/articles",
  itemSelector: ".card",
  fields: {
    title: { selector: "h2" },
    link: { selector: "a", attribute: "href" },
  },
  maxItems: 25,
  render: true,
  contentWaitForSelector: ".card",
})
console.log(records.items, records.matched, records.truncated)

const image = await trawl.screenshot({ url: "https://example.com", screenshotFullPage: true })
console.log(image.screenshot) // base64 JPEG

const diagnostics = await trawl.inspect({ url: "https://example.com" })
console.log(diagnostics.consoleLogs, diagnostics.networkLogs, diagnostics.redirectChain)
```

`read()` and `extract()` call the native `/read` and `/extract` endpoints. The server
shares their content processing and limits with MCP. Read defaults to Markdown with
50,000 characters, capped at 100,000. Extraction accepts 1-20 fields and 1-100 records
(25 by default); missing values are `null` and attributes are returned as written.
These responses contain content and page metadata, without the raw HTML or cookie jar.

`screenshot()` and `inspect()` call `/scrape` once and force browser rendering.
They use the native option names and return the full scrape result; screenshot
requires an actual image or throws a `TrawlError` with kind `protocol`. Browser
helpers require `maxTier` 2 or higher. Native diagnostics can contain sensitive
URLs and page logs.

All four methods accept `sessionId` and the same second argument for client
timeouts and cancellation as `scrape()`. Set `render: true` for JavaScript-driven
extraction; `contentWaitForSelector` also implies rendering on `/extract`.

## Sessions

```ts
const session = await trawl.sessions.create({ keepPage: true })
try {
  await session.scrape({ url: "https://example.com/account" })
  const title = await session.eval("document.title")
  await session.type({ selector: "#query", text: "owned input" })
  await session.click({ selector: "#submit" })
  const cookies = await session.cookies()
  console.log(title, cookies)
} finally {
  await session.close()
}
```

`session.id` identifies the remote session. `session.details` is an immutable
creation snapshot; use `trawl.sessions.list()` for current metadata. The server
controls session expiry and concurrency: operations in one session must be
sequential, and a busy session can return HTTP 409. Eval requires `keepPage: true`.
Create sessions intended for MCP with `publicOnly: true`; ordinary sessions keep
trusted-operator access to private targets and cannot be used by MCP.

For a saved ID, use `trawl.sessions.scrape(id, options)`, `.eval(id, expression)`,
`.cookies(id)`, `.click(id, target)`, `.type(id, input)`, `.hover(id, target)`,
`.mouse(id, point)`, `.solveCaptchas(id, options)` and `.destroy(id)`. Session mutations are not retried. The selectors above are
illustrative; derive them from the page you control.

`click()` accepts one target: `{ selector }`, `{ text }` (exact text), or `{ x, y }`
in viewport CSS pixels. `type({ selector, text })` clears the field and enters the
text with key events; an empty string clears it. Both resolve to `undefined` on
success. On a session handle, the second argument accepts client `timeoutMs`,
`maxResponseBytes` and `signal`; server `maxTimeout` belongs in the first argument.
For `trawl.sessions` calls with a leading ID, client options are the third argument.

`hover({ selector | text, frame?, steps? })` and `mouse({ x, y, frame?, steps? })` move
the real mouse along a human-paced path without clicking. `frame` is an iframe selector,
or a list from the outermost frame to the innermost; with it, mouse coordinates count
from that frame's content edge. Both resolve to `{ status: "ok", x, y }`, where the
pointer rests in viewport CSS pixels.
Destinations use whole viewport pixels, so scaled iframe coordinates can be rounded.

These two methods require the unreleased server and SDK changes. The published
`@trawltools/client@1.0.0` does not provide `hover()` or `mouse()`.

`solveCaptchas({ awaitTypes?, maxTimeout? })` returns `{ attempted: string[],
solved: string[] }`. An empty result means no widget was attempted; an attempted
kind missing from `solved` did not succeed. Use this operation only on applications
you maintain or through the provider's supported test flow. The SDK forwards the
request; it does not implement a solver. A server without these session endpoints
returns an API error; the client does not emulate them through eval.

Use `try/finally` to close each session. Client cancellation stops waiting; it does
not establish that a remote mutation was rolled back or a session was closed.
Do not blindly replay a timed-out click, type or create. Check remote state first.

## Connection options

`new Trawl()` defaults to `http://localhost:8191`. Options:

| Option | Purpose |
| --- | --- |
| `baseURL` | HTTP(S) API URL, including an optional reverse-proxy path prefix. Browsers may use a root-relative prefix. |
| `apiKey` | Optional bearer token for a gateway or instance that verifies API keys. |
| `headers` | Additional headers sent to the TRAWL API. These are separate from target-site `scrape({ headers })`. |
| `timeoutMs` | Optional client deadline, including response-body consumption. |
| `maxResponseBytes` | JSON response budget in UTF-8 bytes; defaults to 64 MiB. Overridable per request. |
| `fetch` | Optional implementation of the standard fetch function. |

Credentials, query strings and fragments are rejected in `baseURL`. API redirects
are not followed; configure the final API URL. This avoids sending a key or replaying
a scrape to an unexpected endpoint.

TRAWL currently has no general API-key authentication. Providing `apiKey` only
sends a header; it does not secure an open server. Use an authenticated gateway or
private network. Keep long-lived keys in backend configuration. For browser apps,
prefer an application backend that authorizes requests and calls TRAWL. Direct
cross-origin browser access requires CORS on that gateway; the SDK cannot add it.

## Deadlines and cancellation

```ts
await trawl.scrape(
  { url: "https://example.com", maxTimeout: 60_000 },
  { timeoutMs: 70_000, signal: controller.signal },
)
```

The first argument is sent to TRAWL. The second controls the client connection and
is also accepted by session operations, `info()`, `health()` and `stats()`.
Session eval accepts `{ maxTimeout, timeoutMs, signal }` as its options argument.

`maxTimeout` bounds server work; `timeoutMs` bounds the client request. There is no
extra client deadline unless configured. Set the client deadline above the server
budget when you need its full error response. Aborting the client does not guarantee
immediate cancellation on the server. Automatic retries are disabled for every method.

JSON reading stops at `maxResponseBytes`, including when `Content-Length` is
missing or inaccurate. Oversized responses throw a `protocol` error and cancel
the source. Lower this budget for small metadata calls, or raise it deliberately
for large HTML, screenshot or MHTML responses. Binary artifacts retain their own
8 MiB limit; browser previews keep their smaller server-advertised budget.
Timeouts and cancellation also bound waiting for a custom fetch that ignores its
signal. Such a provider still owns its underlying work; the SDK cancels a late
response body when it becomes available.

## Errors and instance information

```ts
import { TrawlError } from "@trawltools/client"

try {
  await trawl.scrape({ url: "https://example.com", blockedEvidence: true })
} catch (error) {
  if (error instanceof TrawlError) {
    console.error(error.kind, error.status, error.message)
    console.log(error.timings, error.blockedEvidence)
  }
}
```

Error kinds: `api`, `network`, `timeout`, `aborted`, `protocol`. API errors retain
the response in `data` and any `Retry-After` header in `retryAfter`. Request options
and transport errors containing credentials are not retained. Server response data
may contain sensitive page content; decide what your application can log.

| Error | Meaning | What to check |
| --- | --- | --- |
| `api` | The TRAWL API returned a non-2xx HTTP status. | Inspect `status`, `message`, `data` and any `requestId`; use the ID to correlate server logs. Respect `retryAfter` when supplied. |
| `network` | The API connection or response stream failed. | Check API availability, DNS, TLS and the gateway/custom fetch. Raw transport exceptions are omitted to avoid retaining credentials. |
| `timeout` | The configured client deadline expired. | The server may still be working. Check its state before repeating a mutation; align the client deadline with the server budget. |
| `aborted` | The caller's AbortSignal cancelled the operation. | Treat the remote outcome as unknown until checked; cancellation does not roll back server work. |
| `protocol` | The response failed schema, byte-budget or stream validation. | Check SDK/server compatibility, gateway responses and the configured size limit. `status` and `data` are available when retained for that failure. |
| `TypeError` | Local input validation failed before sending the operation. | Fix the reported option, body, identifier or connection setting. This is separate from `TrawlError`. |

`timings`, `blockedEvidence` and `waf` are present only when the server supplied
valid metadata. Their absence means unavailable, not zero attempts or no block.
No error automatically retries the operation.

`result.statusCode` is the target website's status. A fetched 404 or 502 can be a
valid API result. Failed API requests throw instead. `health()` also throws while
the server returns HTTP 503; its parsed readiness response is available in `error.data`.

Use `info()`, `health()` and `stats()` for the current instance. MCP and the MITM
forward-proxy protocol use their own integrations; this package calls the native
JSON API. Core SDK operations target TRAWL 1.9.1 and newer. The new `read()` and
`extract()` endpoints require the server changes currently under Unreleased;
earlier releases return HTTP 404. The client does not silently repeat the operation
through another endpoint.

## Response body bytes

`scrape().html` is the decoded document. On servers with the response-body changes
under Unreleased, `responseBody: "auto"` is the default: `body` is omitted when
`html` is non-empty. Binary responses keep the legacy numeric-keyed object or
`{ type: "Buffer", data: number[] }` representation. Use `responseBody: "raw"`
to retain that representation for text responses too.

`responseBody: "base64"` returns a string in `body` with `bodyEncoding: "base64"`.
The SDK validates and retains each wire form without converting it. These are
the target's original representation bytes, which may still be compressed;
check `responseHeaders["content-encoding"]` before decoding them as text.

The published SDK 1.0.0 accepts the default HTML and legacy binary responses,
but rejects base64 response bodies. Use a client containing the response-body
changes before requesting that mode. Older servers may ignore `responseBody`
and return the legacy representation. Use `html` for ordinary text processing.

## Dashboard metrics

```ts
const snapshot = await trawl.metrics(60)
console.log(snapshot.requests, snapshot.averageMs)
```

The server must have its dashboard enabled. Supply its dashboard token as `apiKey` when required. Supported ranges in minutes: 15, 60, 1440, 10080, 43200. Keep credentials in backend code; frontend connections need an appropriate authenticated proxy.

`maximumMs`, when supplied by a compatible metrics endpoint, is the longest request in the selected period, including rows outside the recent-event preview.

## Instance observability

The unpublished client also supports `capabilities()`, read-only `settings()`,
`requests.list()` / `requests.get()` / `requests.events()` and
`logs.list()` / `logs.events()`. These require compatible server support and the
appropriate observability token. Stream iterators accept an AbortSignal and replay
cursor, report reset events explicitly, and close when the caller exits the iterator.
See the instance observability API reference for replay and retention limits.

When `capabilities().requestQuery` is true, `requests.list({ page: 2, limit: 20,
search: 'example.test', source: 'native', result: 'success', tier: 3,
sort: 'slowest' })` searches the retained history and returns a filtered `total`.
Use `before` separately for cursor pagination on older instances.

When `capabilities().captures` is true, `requests.captures(id)` returns saved-content
metadata and `requests.artifact(id, 'html' | 'screenshot' | 'request', { signal })` downloads its
bytes. Capture is opt-in on the server. Downloads are bounded to 8 MiB with a 15-second
default deadline and no retries. Treat saved HTML as untrusted; these methods do not
render it or contact the target again.

Existing-page inspection is separate from a new scrape: `browser.list()` returns
observed operation/session main pages and `browser.preview(pageId, { signal })`
returns a bounded JPEG of that page. The host must explicitly enable authenticated
browser inspection. Previews do not acquire or navigate a browser. Visible sessions
can use the existing `sessions.create({ headful: true, keepPage: true })` API when
the host's separate headed pool and graphical environment support it.

## Runnable examples

See the [examples guide](examples/README.md) for a local walkthrough that pairs
SDK calls with asserted, actual JSON responses and a screenshot, plus the
single-job and backend integration demos.
