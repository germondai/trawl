---
title: FlareSolverr Compat
description: POST /v1 - the drop-in FlareSolverr v2 endpoint.
---

<span id="post-v1-&#8212;-flaresolverr-compatible"></span>

# `POST /v1` - FlareSolverr Compatible

This endpoint supports FlareSolverr request commands and explicit browser session management. See [Browser Sessions](/api-reference/browser-sessions) for lifecycle commands and compatibility limits.

**No authentication required.**

## Request

```typescript
interface FlareSolverrRequest {
  cmd?: 'request.get' | 'request.post'  // default: 'request.get'
  url: string           // required for request.get / request.post
  session?: string      // reuse a named browser session
  session_ttl_minutes?: number // rotate sessions older than this value
  cookies?: InputCookie[]      // import cookies before navigation
  returnOnlyCookies?: boolean // omit solution.response
  solveEmbeddedCaptchas?: boolean  // TRAWL extension, default false
  httpReplay?: boolean  // TRAWL extension: let request.post reuse HTTP clearance, default false
  returnScreenshot?: boolean  // include solution.screenshot
  maxTimeout?: number   // milliseconds, default SCRAPE_MAX_TIMEOUT_MS (60000)
  postData?: string     // body for request.post
  headers?: Record<string, string>
  proxy?: string | { url: string; username?: string; password?: string }
}
```

### Fields

Session names may contain 1-128 ASCII letters, digits, dots, underscores or hyphens, including hostname-based names such as `webstreamr_vixsrc.to`. The names `.` and `..` are reserved. See [Browser Sessions](/api-reference/browser-sessions) for session lifecycle and limits.

| Field        | Type   | Required | Description                                                                                                                                                                                                                                                                                                              |
| ------------ | ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cmd`        | string | No       | `"request.get"` or `"request.post"` (default `"request.get"`)                                                                                                                                                                                                                                                            |
| `url`        | string | Yes      | The URL to scrape                                                                                                                                                                                                                                                                                                        |
| `maxTimeout` | number | No       | Max wait in ms (default `SCRAPE_MAX_TIMEOUT_MS`, initially 60000); explicit values take precedence                                                                                                                                                                                                                                                                                           |
| `postData`   | string | No       | POST body (only for `request.post`); defaults to form encoding when no content-type header is supplied. On native `/scrape` this field is named `body`.                                                                                                                                                                  |
| `headers`    | object | No       | Custom headers forwarded to the target across all tiers - see [Custom Headers](/api-reference/custom-headers). For Prowlarr compatibility, `contentType` is accepted as `Content-Type`; serialized `contentLength` is ignored and recalculated by the HTTP client. An explicit standard `Content-Type` takes precedence. |
| `proxy`      | string | No       | Per-request strict proxy route for browser tiers and, when the transport supports it, Tier 1 (HTTP(S); SOCKS5 with node-wreq or the public egress tunnel); with a session, set it on `sessions.create` instead, see [Configuration § Proxies](/getting-started/configuration#proxies)                                                                                                                                                      |
| `httpReplay` | boolean | No       | TRAWL extension, default `false`. Let `request.post` reuse browser-verified Cloudflare or Anubis clearance over HTTP Tier 1 before escalating to the browser, including through the same proxy route when the cached session is proxy-bound. Without it, a POST first makes its ordinary HTTP attempt without cached cookies and can escalate to the browser if needed; GET/HEAD requests already use HTTP clearance replay when eligible - see [Session Cache](/architecture/session-cache#automatic-http-clearance-reuse) |

Detected blocking challenges must still pass the normal solver and wall checks. Optional form widgets on an accessible page
are not solved by default, matching this endpoint's page-delivery purpose. To request their
tokens too, set the TRAWL extension `solveEmbeddedCaptchas: true`. Solving is best effort;
`status: "ok"` confirms page delivery, not a token from every widget. The native `/scrape`
endpoint defaults to attempting embedded widgets.

For cookie-handoff clients such as Prowlarr, the server can enable
[`FLARESOLVERR_COOKIE_FALLBACK`](/getting-started/configuration#flaresolverr-cookie-handoff).
It keeps HTTP first and permits one bounded browser attempt when a successful stateless
GET returns no usable cookies. No client-side field is required; the default is off.

## Response

```typescript
interface FlareSolverrResponse {
  status: 'ok' | 'error'
  message: string
  startTimestamp: number       // unix ms
  endTimestamp: number         // unix ms
  version: '2.0.0'
  solution: {
    url: string                // final URL after redirects
    status: number             // HTTP status code
    headers: Record<string, string>
    response?: string          // raw HTML; omitted with returnOnlyCookies
    screenshot?: string        // base64 image when returnScreenshot is true
    cookies: Cookie[]
    userAgent: string
  }
}

interface Cookie {
  name: string
  value: string
  domain: string
  path: string
  expires: number
  httpOnly: boolean
  secure: boolean
  sameSite?: string
}
```

## Examples

### GET request (curl)

```bash
curl -s -X POST http://localhost:8191/v1 \
  -H "Content-Type: application/json" \
  -d '{
    "cmd": "request.get",
    "url": "https://nowsecure.nl",
    "maxTimeout": 60000
  }'
```

### GET request (JavaScript)

```javascript
const res = await fetch('http://localhost:8191/v1', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    cmd: 'request.get',
    url: 'https://nowsecure.nl',
    maxTimeout: 60000,
  }),
})

const data = await res.json()
// data.status === 'ok'
// data.solution.response  → HTML string
// data.solution.cookies   → Cookie[]
// data.solution.userAgent → browser UA
```

### GET request (Python)

```python
import requests

res = requests.post('http://localhost:8191/v1', json={
    'cmd': 'request.get',
    'url': 'https://nowsecure.nl',
    'maxTimeout': 60000,
}, timeout=65)

data = res.json()
assert data['status'] == 'ok'

html    = data['solution']['response']
cookies = data['solution']['cookies']
```

### POST request

POST requests with `postData` must supply a content type. TRAWL accepts either a standard
`Content-Type` header or Prowlarr's serialized `headers.contentType` representation at this
compatibility endpoint. Native `/scrape` requests continue to require the standard header.

```bash
curl -s -X POST http://localhost:8191/v1 \
  -H "Content-Type: application/json" \
  -d '{
    "cmd": "request.post",
    "url": "https://example.com/api/login",
    "postData": "username=user&password=pass",
    "headers": { "Content-Type": "application/x-www-form-urlencoded" },
    "maxTimeout": 30000
  }'
```

## Error response

When the request fails, the response is still a FlareSolverr v2 envelope with `status: "error"` and an empty `solution`. The HTTP status code carries the failure class:

| Code | Meaning                                                              |
| ---- | -------------------------------------------------------------------- |
| 200  | `status: "ok"` (request succeeded)                                   |
| 400  | Malformed request body                                               |
| 429  | Pool exhausted - all browsers busy past `BROWSER_ACQUIRE_TIMEOUT_MS` |
| 500  | Internal error                                                       |

Example - pool exhausted (HTTP 429):

```json
{
  "status": "error",
  "message": "Browser pool saturated, retry shortly",
  "startTimestamp": 1700000000000,
  "endTimestamp": 1700000015000,
  "version": "2.0.0",
  "solution": {
    "url": "https://nowsecure.nl",
    "status": 0,
    "headers": {},
    "response": "",
    "cookies": [],
    "userAgent": ""
  }
}
```
