---
title: Browser Sessions
description: Reuse an isolated browser context across native API, MCP and FlareSolverr requests.
---

# Browser sessions

A named session preserves cookies, localStorage, sessionStorage and browser identity between requests. Use it for login flows or a sequence of requests that must share state. Each session has its own context; it does not read or write the shared domain clearance cache.

## Native API

Create a session with `POST /sessions`. Send `{}` for a generated UUID or provide an ID:

```sh
curl -X POST http://localhost:8191/sessions \
  -H 'Content-Type: application/json' \
  -d '{"id":"account"}'
```

The response is HTTP 201 with `{ "id": "account", "createdAt": 1770000000000, "expiresAt": 1770003600000, "busy": false, "keepPage": false }`. Timestamps are Unix milliseconds. IDs accept 1-128 ASCII letters, digits, dots, underscores or hyphens. The IDs `.` and `..` are reserved because URL paths normalize those segments. Names are preserved exactly; `account.example` and `account_example` identify different sessions.

Creation options:

| Field                     | Default                                 | Description                                                             |
| ------------------------- | --------------------------------------- | ----------------------------------------------------------------------- |
| `id`                      | UUID                                    | Unique session ID; duplicates return 409                                |
| `proxy`                   | Configured proxy pool, otherwise direct | HTTP, HTTPS or SOCKS5 URL; fixed for the life of the session            |
| `headful`                 | `false`                                 | Use the headful pool; requires `BROWSER_HEADFUL_POOL_SIZE > 0`          |
| `ignoreCertificateErrors` | `false`                                 | Context TLS policy; certificate verification remains enabled by default |
| `publicOnly`              | `false`                                 | Restrict all context connections to public IPs; required for MCP       |
| `keepPage`                | `false`                                 | Keep one main page open across operations; enables session eval         |

Use `POST /sessions/:id/scrape` with ordinary `/scrape` options, including POST bodies, screenshots and diagnostics. The session must already exist. The ID comes from the URL, so omit `sessionId` from the body; if provided, it must match the URL or the request returns 400. `POST /scrape` with the same `sessionId` remains equivalent, including session isolation, fixed proxy/TLS policy, busy handling and deadlines.

```sh
curl -X POST http://localhost:8191/sessions/account/scrape \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/login","method":"POST","headers":{"Content-Type":"application/x-www-form-urlencoded"},"body":"username=example&password=example"}'

curl -X POST http://localhost:8191/sessions/account/scrape \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/account"}'

curl http://localhost:8191/sessions
curl -X DELETE http://localhost:8191/sessions/account
```

`GET /sessions` returns `{ "sessions": [...] }` with ID, timestamps, busy state and the `keepPage` flag, plus `publicOnly: true` when enabled. It does not expose cookies or proxy credentials. `DELETE /sessions/:id` closes the context and returns `{ "status": "ok" }`.

## Kept pages: eval and cookies

A session created with `"keepPage": true` retains one main page in its context instead of closing request pages after each operation. `/sessions/:id/scrape` or `/scrape` with that `sessionId` loads or navigates the retained page rather than opening a fresh one, so in-page JavaScript state (globals, the DOM and sessionStorage) survives between operations until the next navigation. This supports load → eval → cookies flows such as login or challenge sequences driven from outside.

```sh
curl -X POST http://localhost:8191/sessions \
  -H 'Content-Type: application/json' \
  -d '{"id":"web","keepPage":true}'

curl -X POST http://localhost:8191/sessions/web/scrape \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/login"}'

curl -X POST http://localhost:8191/sessions/web/eval \
  -H 'Content-Type: application/json' \
  -d '{"expression":"document.querySelector(\"#token\").value"}'

curl http://localhost:8191/sessions/web/cookies
```

`POST /sessions/:id/eval` evaluates `expression` in the retained page's main JavaScript context, including globals and functions defined by the site's scripts, and returns `{ "value": ... }`. A result of `undefined` is returned as `null`; returned promises are awaited, so async expressions such as `fetch(...).then(r => r.json())` resolve before the response. `maxTimeout` (milliseconds, optional) bounds the operation like a scrape deadline and defaults to the deployment scrape maximum. A JavaScript exception returns HTTP 500 with the error message. A timed out eval retires the session, because the page may still be mutating.

`GET /sessions/:id/cookies` returns `{ "cookies": [...] }` from the browser context, including HttpOnly cookies that page JavaScript cannot see, without navigating. Cookie entries use the same shape as `/scrape` results. This endpoint works on any named session; it does not require `keepPage`.

Both operations share the session's existing busy handling: they wait for no one, and a concurrent scrape, eval or deletion while busy returns 409. Errors otherwise mirror the scrape paths: 400 for invalid input or eval on a session without a kept page, 404 for an unknown or expired session, 410 after the underlying browser was replaced, 503 while sessions are unavailable.

The retained page closes with its context on session expiry, deletion, a timed-out operation or browser replacement. A failed scrape that does not time out keeps the page, so an eval can inspect the state a failure left behind.

An outbound URL policy installed by a restricted client such as MCP remains active on the retained page, including background requests and eval. Later native requests do not remove that protection. Request-specific headers and capture listeners are removed after each scrape. The optional Cloudflare solver capture is installed once per page and reused across navigations.

## Kept pages: click, type and CAPTCHAs

Some pages only show a CAPTCHA after an action, such as pressing a "Send code" button. These
operations drive the retained page with real mouse and keyboard input and then run the solvers on
whatever the action produced. All three require a `keepPage` session, accept an optional
`maxTimeout` in milliseconds and share the busy handling described above.

```sh
curl -X POST http://localhost:8191/sessions/web/type   -H 'Content-Type: application/json'   -d '{"selector":"input[type=email]","text":"user@example.com"}'

curl -X POST http://localhost:8191/sessions/web/click   -H 'Content-Type: application/json'   -d '{"text":"Send code"}'

curl -X POST http://localhost:8191/sessions/web/solveCaptchas   -H 'Content-Type: application/json'   -d '{"awaitTypes":["hcaptcha"]}'
```

`POST /sessions/:id/click` clicks one target: `selector` (a CSS or Playwright selector), `text`
(an element whose text matches exactly) or the viewport coordinates `x` and `y`. It returns
`{ "status": "ok" }`.

`POST /sessions/:id/type` clears the field matched by `selector` and types `text` one key at a
time with short pauses, so the page receives ordinary `keydown`, `input` and `keyup` events. The
selector must match a single element. It returns `{ "status": "ok" }`.

`POST /sessions/:id/solveCaptchas` detects and solves the CAPTCHAs on the retained page and
returns `{ "attempted": [...], "solved": [...] }`. Detection normally starts from markers in the
page HTML. A widget injected after a click may not be there yet, so `awaitTypes` names the types to
wait for (up to 15 seconds each) regardless of the HTML: `turnstile`, `recaptcha`, `hcaptcha`,
`geetest`, `altcha`, `friendly-captcha`, `cap`, `shumei`, `baxia-nc`, `captchafox`, `tcaptcha`, `funcaptcha`.

Local CaptchaFox handling requires one unambiguous widget. Pages with multiple widgets
are left unsolved. A response field records client state; this method does not check
whether the target server accepts it.

TCaptcha handling uses the request's remaining time and cancellation signal. Audio is read
incrementally in the widget's document and rejected above 2,000,000 decoded bytes. Browser
access rules, including CORS and CSP, can prevent that read; it does not fall back to a
server-side download. Configured external profiles retain their own readiness checks, so a
local pass does not suppress another widget's profile.

Ordered-character graphic challenges and the demo's audio screen remain unsupported. The
popup path has not been verified end to end. A client-side pass signal does not establish
that the target server accepted it.

FunCaptcha support is experimental and requires both `VISION_URL` and `VISION_MODEL`.
Without them, an explicitly awaited FunCaptcha request returns no attempts without scrolling
or probing the page. Local handling requires one unambiguous visible provider frame.
Completion messages must come from that frame; another widget's result, a session token
or navigation alone does not count as success.

A completion can be retained between detection and handling while the same document remains
loaded and its original frame remains the visible widget. Replacing, hiding or reloading that
frame discards the completion. If navigation destroys an unread result, the adapter reports no confirmed success.
Nested-frame message delivery and provider acceptance remain unverified. The original PR
reported two unsuccessful live demo runs; local fixture tests do not establish effectiveness
against those challenges.

### Hover and mouse

These endpoints require the unreleased server changes.

`POST /sessions/:id/hover` scrolls the element matched by `selector` or `text` into view and moves
the mouse onto it, resting off-centre inside it. `POST /sessions/:id/mouse` moves the mouse to the
viewport point `x`, `y`. Neither clicks. Both return `{ "status": "ok", "x": ..., "y": ... }` with
the resting point in viewport pixels, accept the same optional `maxTimeout` and also take `frame`
and `steps`.

```sh
curl -X POST http://localhost:8191/sessions/web/mouse   -H 'Content-Type: application/json'   -d '{"x":500,"y":300}'

curl -X POST http://localhost:8191/sessions/web/hover   -H 'Content-Type: application/json'   -d '{"selector":"#checkbox","frame":"iframe[src*=\"frame=checkbox\"]"}'
```

`frame` reaches into iframes. It is a CSS selector for the iframe element, or a list of them from
the outermost frame to the innermost for nested iframes. Hover then resolves `selector` or `text`
inside that frame. For mouse, `x` and `y` become relative to the innermost frame's content edge,
inside any border or padding, and count the frame's own pixels. That is how the framed document's
own `clientX` and `clientY` count, also when a CSS transform scales the frame, and the point must
fall inside the frame's content. A hover `selector` or `text` that matches more than one element,
or a frame selector that matches more than one iframe, returns 422, so make it specific.

The pointer does not jump to the target. It follows a curved path that starts and ends at rest,
overshoots slightly before settling and reports at a steady but slightly irregular rate, so the page
sees a stream of trusted `mousemove`/`pointermove` events, plus `mouseover`/`mouseenter` and their
counterparts as the path crosses elements. A longer distance takes longer, and a movement never uses
more than half of the remaining `maxTimeout`; when the browser is slow to take the moves, the path is
cut short and finishes on the target. `steps` (1-500) sets how many points the path has; by default
there is about one per frame. Hover waits for its element, and mouse for its frame, until shortly
before `maxTimeout` runs out. A target that does not show up by then returns 422 and leaves the
session usable. A frame whose content dimensions cannot be measured also returns 422;
its border box is not used as a substitute for its content. Hover measures DOM clipping
regions and containing frames, then confirms that the target receives the pointer.
An obscured target returns 422. Mouse destinations are rounded to the nearest reachable
whole viewport pixel, which can slightly change coordinates inside a scaled iframe.

Each path starts where the previous click, type, hover or mouse call left the pointer when that
position is known. A click that moves or replaces its own target clears the recorded position.
A pointer the page has not seen yet enters from a random point a short distance from the target. The hCaptcha
solver moves the mouse the same way and keeps track of the pointer, so a warm-up with hover and
mouse runs straight into its approach to the checkbox. A scrape solves embedded CAPTCHAs as soon as
the page loads, so load the page with `"solveEmbeddedCaptchas": false`, warm up, then call
`solveCaptchas`. Other solvers and scrapes do not track the pointer, and after one the next path
starts as if the pointer were unseen.

## FlareSolverr compatibility

These `/v1` commands use the same sessions as the native API:

```json
{ "cmd": "sessions.create", "session": "account" }
{ "cmd": "sessions.list" }
{ "cmd": "request.get", "url": "https://example.com/account", "session": "account" }
{ "cmd": "sessions.destroy", "session": "account" }
```

`sessions.create` accepts an optional `session` ID and `proxy` (URL string or FlareSolverr proxy object). Lifecycle commands do not require a URL. Their responses carry the usual `status`, `message`, timestamps and `version`, plus `session` for creation or an array of ID strings in `sessions` for listing.

Repeated `sessions.create` calls with the same ID reuse the existing session. Native creation still rejects duplicate IDs. A `/v1` scrape with an unknown or idle-expired `session` creates one automatically, subject to the same capacity limit. Such implicit creation ignores the request proxy, matching FlareSolverr; set a fixed proxy through `sessions.create`.

`session_ttl_minutes` optionally replaces a session when its age exceeds this value. Zero disables age-based rotation. Rotation retains the fixed proxy, headful mode and TLS policy. The deployment idle TTL still applies independently.

`request.post` accepts `session` and `postData`. Without a content-type header it defaults to `application/x-www-form-urlencoded`; explicit headers retain their existing behavior. A per-request proxy is ignored when `session` is provided.

`cookies` accepts an array with `name`, `value`, optional `domain`, `path`, `expires` (or Selenium's `expiry`), `httpOnly`, `secure` and `sameSite`. A non-empty import replaces browser cookies before navigation. Domain and path default to the target hostname and `/`. Import is also available on native `/scrape`, forces a fresh/session browser context, and never publishes login cookies to the shared clearance cache. Input is limited to 200 cookies and 1,000,000 name/value characters.

`returnOnlyCookies: true` omits `solution.response`. `returnScreenshot: true` returns a base64 screenshot in `solution.screenshot`. Both request a browser rather than an HTTP-only result. This compatibility covers session lifecycle and these scrape options; it does not emulate every FlareSolverr-specific browser setting or its exact error messages/status codes.

## MCP

Create a session with `POST /sessions` and `{"publicOnly":true}` before passing its `sessionId` to `scrape`, `read`, `extract`, `screenshot` or `inspect`. MCP rejects ordinary sessions because they may already contain unrestricted pages or background requests. Existing sessions must be recreated with this option; it cannot be added to a live context.

Public-only sessions resolve and validate destinations at connection time through a local forwarding proxy. Redirects, subresources, popups, background requests and retained-page eval use that same policy. HTTPS keeps the target hostname and the session's certificate policy; configured upstream proxies receive approved literal destination IPs. This option also applies when the session is used through native API or `/v1`.

MCP does not expose login credentials or a POST login tool. Authenticate through `/sessions/:id/scrape` first, on the public-only session. The SDK accepts the same creation option: `trawl.sessions.create({ publicOnly: true, keepPage: true })`.

## Limits and lifecycle

- `BROWSER_SESSION_MAX_ENTRIES=4` caps contexts per TRAWL instance. A full registry returns 429 rather than evicting another user's session. For a small container, start with one session and measure your target workload.
- `BROWSER_SESSION_TTL_SECONDS=3600` expires idle sessions. Each completed request renews the idle TTL; an active request is bounded by its own `maxTimeout`. Creation waits at most 30 seconds for browser capacity.
- Requests in one session must be sequential. Concurrent use or deletion while busy returns 409. Different sessions share the configured browser pool and its existing acquisition timeout.
- Named requests always use their browser context, report Tier 3 (Tier 4 when required by `SCRAPE_MIN_TIER=4`) and require `maxTier >= 3`. They do not fall back to a different proxy, browser identity or context, or replay a POST on another tier. A Tier 4 deployment requires a session proxy and selects the residential proxy pool by default.
- Proxy, headful mode and TLS policy are fixed at creation. Native requests cannot override proxy or TLS policy. Opting out of TLS verification retains the crossed-landing guard.
- By default, request pages, including popups, close after each operation; sessions created with `keepPage` retain their one main page instead (see [Kept pages: eval and cookies](#kept-pages-eval-and-cookies)). Cookies and localStorage remain in the context. sessionStorage is snapshotted by origin and restored before page scripts on the next request; a retained page keeps its sessionStorage live and needs no snapshot. Snapshots are limited to 32 origins and 5,000,000 key/value characters per session; exceeding a bound or failing to capture storage retires the session. The restore script is removed after initial navigation so subsequent challenge reloads can update or clear storage normally. Without `keepPage`, open tabs and in-memory page JavaScript do not persist.
- A live session postpones idle retirement and count-based recycling of its browser, without holding a pool lease while idle. The container memory guard and crash recovery remain active. If the browser is replaced, the context closes and the session becomes unavailable (404 or 410); create a new session and authenticate again.
- A request deadline invalidates its context before capacity is reused, because a timed out operation may still be changing storage. A failed page request without a deadline does not discard the session automatically.
- Sessions live in the current process, are not saved in Redis and do not survive a TRAWL restart. Use the same instance for creation and subsequent requests. These endpoints use the same trusted-network access model as `/scrape` and `/v1`; a session ID grants access to its stored login state.

Public-only egress requires a trusted forwarding upstream that honors the CONNECT destination IP. HTTP(S) upstreams must allow literal-IP CONNECT to every target port, including port 80 for plain HTTP URLs; ordinary HTTP forwarding alone is insufficient. TRAWL's own intercepting MITM listener is rejected for MCP and `publicOnly` sessions because it routes by the HTTP hostname instead; ordinary native MITM use is unchanged.
