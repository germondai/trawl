# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Index tier attempts by request so history retention does not repeatedly scan the entire attempts table when deleting old requests. Existing databases receive the index on startup.
- Ignore a `cf_clearance` cookie that was already in the browser before a Cloudflare solve. An old one sent by the client counted as newly obtained, so the page was reloaded in the middle of the running check and the attempt could end as `challenge-persisted` (#367).

## [2.1.0] - 2026-12-29

### Security

- Build the WAF evidence classifier with Go 1.27.5 and golang.org/x/net 0.64.0 for upstream security fixes.
- Use htmlparser2 11 through linkedom to remove the obsolete domutils 3 dependency while preserving existing HTML extraction behavior.

- Update node-forge to 1.6.0, Hono to 4.13.26 and the desktop zbus dependencies to 5.19.1 and 6.9.0 for upstream security fixes.

- Return only cookies applicable to the final page URL from Tier 2, keeping other sites' cookies out of native and FlareSolverr-compatible responses (#374).
- Mark successful MCP tool outputs as untrusted external content and document client-side handling. Page content remains unchanged; the marker does not detect or block prompt injection (#370).

### Fixed

- Enable JSON formatting explicitly when generating Android runtime assets so the build works with the shared formatter configuration.
- Download the pinned uBlock Origin add-on from its official GitHub release so managed browser setup does not depend on Mozilla AMO availability (#376).
- Release HTTP response bodies after the Anubis helper checks their status, including unsuccessful responses (#360).
- Check image dimensions before decoding and copying Baxia picture data (#369).
- Move the pointer along a human path in the Baxia NC solver. It relied on Camoufox's `humanize`, which is no longer enabled, so every drag jumped.
- Return browser errors promptly when a page closes during navigation instead of waiting for the request deadline (#343).
- Solve hCaptcha canvas puzzles whose sprites keep fading in and out instead of replacing every screen as "puzzle did not render". A puzzle counts as rendered when only a small part of it still moves, or when it has stayed visible for two seconds without settling, and that motion no longer reads as a new image after submitting. The vision model now gets three frames of such a puzzle, a second apart, because the item it needs can be faded out in any single one, and the prompt describes these sticker puzzles so the model recognises items such as whistles. Readiness timeouts report visible, blank and unavailable sample counts (#338).
- Keep session hover points inside clipped visible regions, reject unavailable frame geometry, and clear stale pointer state when a click moves its target (#331).
- Keep pages with a site-wide reCAPTCHA script on Tier 1 when meaningful content is present in the existing inspection preview. Handle omitted document tags and exclude explicitly hidden text; script-only shells remain detected (#366).

### Added

- Replay cached browser-verified clearance and cookies for proxy-bound sessions over Tier 1 HTTP through the same proxy route when Tier 1 can route it: HTTP(S), and SOCKS5 via the API public egress tunnel or `TIER1_TRANSPORT=wreq` (plain Bun fetch still skips SOCKS5 Tier 1). Add the optional `/v1` `httpReplay: true` field on `request.post` to opt POST requests into the same HTTP clearance replay (#365).
- Submit Anubis proofs from the browser tiers, using the same solver as Tier 1, instead of only waiting on the page's own script. The calling tier handles a failed helper; Tier 2 can return `anubis-session-expired` while the page still shows the challenge.
- Solve Baxia's puzzle-piece slider (`action=captchacappuzzle`), which chat.qwen.ai serves in place of the NC slider. The piece is matched by the outline of its hole and dropped on a human path; it is reported as `baxia-nc` and, like NC, only counts when a new `x5sec` cookie is issued. When a verdict is lost, the widget is reloaded; the operation can start over once within its original deadline. Pictures are read through a `VideoFrame`, since Camoufox adds noise to canvas readbacks under a Windows or macOS profile on another host.
- Solve CaptchaFox widgets in the browser tiers. Detection follows the documented embed (a `.captchafox` container or any captchafox.com script), and pages that load it leave the HTTP tier for the browser. The solver presses the widget's own checkbox with a human-paced click, starts hidden widgets through the page's `captchafox.execute()`, and counts a solve only once the `cf-captcha-response` token is filled. Local handling stops on cancellation and leaves pages with multiple widgets unsolved.
- Handle Kasada's challenge page, the `ips.js` page that sites such as costco.com and realestate.com.au serve with HTTP 429. The browser tier waits for the challenge to reload the page instead of returning the first 429 as a block, and the MITM proxy hands the page to the browser without `MITM_ESCALATE_429` (#340).
- Add opt-in `RESIDENTIAL_PROXY_RECONNECTS` for bounded extra GET/HEAD attempts through selected residential pool endpoints within the original request deadline. Default to `0` and exclude POST, caller-supplied proxies and datacenter fallbacks (#349).
- Add opt-in `STT_FORMAT=wav` or `flac` conversion for custom speech-to-text endpoints, preserving the original audio by default (#355).
- Add `POST /sessions/:id/hover` and `POST /sessions/:id/mouse` for kept-page sessions. They move the browser's real mouse onto an element or point along a human-paced path, so the page records trusted pointer movement before an interaction such as a CAPTCHA. `frame` reaches into iframes, nested ones included. A target that does not show up returns 422 and keeps the session. Each path continues from where the last click, type, move or hCaptcha action left the pointer. The JavaScript client adds `hover()` and `mouse()` to sessions.
- Add Tencent TCaptcha detection and browser-tier handling for embedded and popup widgets (#336). Keep request cancellation, deadlines and per-profile readiness checks. Read audio incrementally with a decoded size limit. Ordered-character graphics and the demo's audio screen remain unsupported; the popup path is not yet verified end to end.
- Add experimental Arkose FunCaptcha detection and browser-tier handling with the configured vision model (#337). Bound detection and handling by the request budget and restrict completion messages to one visible provider frame. Retained results stay bound to the original visible iframe. Session tokens and navigation alone do not count as success. Provider acceptance remains unverified.

### Changed

- Document Valkey and KiviDB as Redis-compatible session cache backends (#363).
- Upgrade the development, CI and Docker runtime to Bun 1.5.0. Use its formatter outside Vue, JavaScript/TypeScript linter and workspace type checker. Retain Nuxt component typechecks, Biome Vue formatting and Biome lint coverage for Vue, HTML, CSS and JSON.

- `/scrape` and `/sessions/:id/scrape` no longer return `body` when `html` already carries the page. Text responses had shipped every source byte a second time as a JSON object keyed by byte index, which made a 677 KB HTML page a 1.6 MB response and a 4 MB PDF a 55 MB response. Binary responses keep the byte array. The new `responseBody` request option restores it (`"raw"`) or returns a base64 string with `bodyEncoding: "base64"` (`"base64"`).

- Move the mouse along human-shaped paths throughout the hCaptcha solver instead of jumping to each target. Camoufox no longer animates pointer moves since the launcher migration. The pointer drifts around the widget during the pause before the checkbox and looks an image puzzle over before answering. Clicks, drags and the submit, refresh and audio controls glide onto their targets. The vision model's reply must now leave 6 seconds of the solve instead of 3, so the paced answer fits, and glides shorten as the deadline nears.

### Compatibility

- SDK 1.1.0 adds session `hover()` and `mouse()` methods and accepts base64 response bodies. These session methods require TRAWL 2.1.0 or newer. CLI 1.0.0 remains compatible and keeps its existing version.
- Native HTML responses omit the duplicate `body` by default. Use `html` for page text or request `responseBody: "raw"` for the previous byte representation. The default binary representation and FlareSolverr response contract are unchanged.
- FunCaptcha handling remains experimental. Provider acceptance and the actual `wreq` plus SOCKS5 network path remain unverified in the recorded local checks.


## [2.0.1] - 2026-12-16

### Security

- Require `serde_json` 1.0.157 or newer in the native application and mobile runtime to include upstream JSON parsing fixes (RUSTSEC-2026-0649, RUSTSEC-2026-0650, RUSTSEC-2026-0659, #352).

### Fixed

- Give bundled browser cache preparation a separate bounded wait before the browser launch timer starts. Report preparation failures separately and prevent a late launch after preparation times out or the pool shuts down (#339, #348).
- Accept `socks5h://` proxy URLs across configured pools, per-request overrides and browser sessions while preserving proxy-side DNS (#341, #345).
- Apply the pool's Firefox content-process preferences to Camoufox's temporary GPU probe during startup (#339, #344).
- Retry a failed initial browser launch once after backoff and confirmed cleanup; include CPU and memory limits in launch-timeout diagnostics (#339, #344).
- Add opt-in `MITM_PRESERVE_CHARSET` for clients with fixed legacy HTML encodings. Preserve a declared single-byte charset only when conversion is lossless; retain UTF-8 otherwise (#330, #346).

## [2.0.0] - 2026-12-08

- Retain the verified native GeoIP snapshot as a pinned build resource instead of relying on expiring upstream release assets; preserve release PR runtime archives and installers for publication.
- Document the v2 installation packages, upgrade precautions and direct-distribution signing limits.
- Bound native smoke-test retries for transient page-preview timeouts without changing application preview limits or accepting a permanently unavailable preview.
- Scope PR checks to affected workspaces: engine changes run a Linux headless runtime check without rebuilding applications; native desktop inputs retain platform builds, and release/manual verification retains the full gate.
- Add system, light and dark app appearance preferences, including native window and Android system bar appearance.
- Keep smooth scrolling enabled for regular trackpad gestures while isolating horizontal predictive navigation.
- Keep predictive navigation previews stable through neutral, release and direction changes, with a small edge tolerance for trackpad drift.
- Complete macOS predictive navigation when a swipe is released past halfway, animating the remaining distance.
- Add a local health API latency benchmark to the CLI.
- Present log severity and component labels in a consistent bracketed style in the interactive CLI and clear the temporary server startup message on completion.

### Added

- Support private external Android release signing profiles with password files, preserving unsigned CI builds when no profile is selected.

- Complete SDK session interaction methods with shared request types and configurable JSON response budgets.

- Add a local SDK walkthrough with asserted API responses, HTML/JSON reports, screenshots, session cleanup and explicit HTTP-only skips.

- Add `POST /sessions/:id/click`, `/type` and `/solveCaptchas` for kept pages. Click by selector, exact text or coordinates, type with real key events, then solve a CAPTCHA that only appears after the action. `awaitTypes` waits for named CAPTCHA types that are not in the page HTML yet.

- Add `BROWSER_LOCALE`. `auto` takes the browser language from the egress IP like the timezone, so the two describe the same place; a language tag pins it.

- Add `BROWSER_VIRTUAL_DISPLAY` to run the main pool behind a virtual display instead of headless. Headless browsers in the container expose no WebGL context. The main pool then serves headed requests as well, without a separate headed pool.

- Add `BROWSER_OS` to pin every browser to one advertised operating system (`windows`, `macos` or `linux`) instead of rotating the installed profiles.

- Add named CLI server profiles, a persistent default and per-command server selection with `--server` or `TRAWL_SERVER`.

- Add interactive headless runtime installation, update and removal through the CLI. Automatic downloads verify the matching GitHub release archive before activation.

- Let the desktop new-request button and page-search handle snap back after dragging, with optional synthesized pickup and release sounds, also used for request tabs. Use the same synthesized sound style for drag, sidebar and overlays.

- Add a desktop workspace context menu for navigation, page search, refresh, and copying selected text.

- Play a rising sound during the hold-to-quit gesture when interface sounds are enabled.
- Adjust desktop interface zoom with Cmd/Ctrl+= and Cmd/Ctrl+- or from App settings. The header menu offers zoom, reset and page search.

- Add interaction sounds and native haptic feedback for Android and compatible Mac trackpads, with independent controls in App settings.
- Give light tactile feedback at Android scroll boundaries, on request-tab reordering, and when a macOS trackpad history preview reaches its edge. Preview both directions during macOS trackpad swipes.

- Preview previous app pages during Android Predictive Back and restore the current page when the gesture is cancelled.

- Add instance-scoped Cloudflare, Google, Quad9 and AdGuard DNS-over-HTTPS presets plus custom IP/TCP or HTTPS servers for direct HTTP and browser traffic, including Android. Preserve upstream-proxy DNS, public-only address checks and inherited defaults.
- Localize desktop and Android interfaces in English, Czech, Slovak, Polish, German and French. Default to System with English fallback; bundle offline catalogs, flags, locale-aware formatting, native menu/notification labels and language-reactive error messages while preserving technical names and user content.
- Add a localized contextual app tour across responsive pages, with highlighted controls, safe viewport positioning, persistent navigation actions, scrollable explanations and reopening from App settings or the command palette. Avoid transient card jumps while switching tour steps.
- Retain measured request execution spans, tier/escalation reasons, session ownership and optional eval-input captures under existing authenticated retention limits. Refresh session activity automatically and support server-side pagination with compatibility for older instances.
- Keep request summaries above detail tabs, show captured headers and cookies in their own views, and group HTML, Markdown, Raw and screenshots under Response. Use shared replay/copy actions, consistent code blocks and stable dialog dimensions.
- Add phone bottom navigation with a raised New request action, one header actions menu, compact Logs filters/footer and a save bar above navigation. Keep Android TV on the desktop layout and restrict setting categories to the selected runtime's capabilities.
- Add reversible desktop trackpad history gestures, workspace find, request-tab drag/keyboard ordering, type-to-focus search/URL entry and mobile pull-to-refresh with a dedicated indicator. Coordinate drawer dragging with scrolling and keep tooltips above the workspace.
- Add preset/custom DNS controls, filesystem pickers, file/directory drops, truncated setting hints and a two-state sidebar toggle. Recognize customized resource profiles without changing unrelated environment overrides.
- Keep Android server execution in a private foreground-service process with bounded same-app Binder control, restoration without reopening the Activity, optional live activities and preserved Stop/Restart actions. Remove unused notification boot/wake declarations and narrow camera FileProvider sharing.
- Prepare signed desktop updates and Android update downloads with package/version/signing checks, explicit system installation, progress and release-feed tooling. Add optional Xiaomi Focus/HyperIsland support with standard-notification fallback; release-feed publication remains a release task.
- Preserve dark macOS application branding and proportional window resizing between displays. Track generated frontend changes for every native target to prevent stale packaged Android interfaces.

- Apply distinct browser-tag colors and shared explanatory tooltips, including explicit catalog metadata for Deprecated and Nightly. Keep experimental or deprecated builds out of Latest and Recommended selection.

- Add Android arm64-v8a and armeabi-v7a builds with a native HTTP/System WebView runtime, private authenticated local API, bounded history and a foreground server/task notification with Stop/Restart actions.
- Keep native workbench requests running when the app enters the background and send system completion/error notifications for background requests and desktop browser downloads.

- Queue additional browser downloads behind three active slots and expose a floating progress/cancel panel on other desktop pages. Resume interrupted pinned archives on retry, clean explicitly cancelled downloads, and prune abandoned download/staging data after 24 hours when idle.
- List unsupported and unknown managed browser installations with removal controls while preventing their activation.

- Show browser download progress and measured time estimates in each version row, with cancellation, up to three background downloads, navigation persistence and completion/error toasts. Keep server lifecycle controls available and stage active-version repairs for explicit application after stopping.
- Render the configured Quit shortcut as keycaps and prioritize Escape cancellation over nested controls and shortcut recording.

- Simplify desktop browser management to automatically detected TRAWL installations in fixed managed folders. Remove external linking, directory selection and import controls; leave previously linked files untouched.
- Show Offline for stopped local logs and identify only the local connection with a small monitor icon.
- Keep multiple managed Camoufox builds with per-version install, activation, repair and removal. Preserve existing active builds during additional installations and include stored versions in resource accounting.
- Add resource profile previews and reversible draft changes for Standard and Economy. Preserve browser pool size, listener and cache configuration; remove High performance and saved Custom presets without changing existing environment overrides.

- Add saved connection editing with token preservation/replacement/removal and confirmed deletion. Combine desktop/runtime storage accounting into one row, support uploads and file drops directly in multipart value fields, and extend smooth wheel scrolling to nested app views.
- Keep offline HTML previews visible when a page hides its document root until JavaScript runs, while retaining hidden child content and the existing script/network isolation.

- Include dialogs, settings categories and request tabs in desktop Back/Forward navigation while keeping Ctrl-Tab for main pages and text undo/redo unchanged. Focus confirmation actions on opening and allow arrow keys to switch dialog actions.
- Add managed capture cleanup and metrics journal cleanup, a binary-body file drop zone, and isolated HTML previews that retain supported page styles while blocking scripts and network resources.

- Add a desktop command palette for pages, actions, instances and server settings, with an editable Command/Control-K shortcut that preserves existing custom bindings.

- Add a Retina macOS installer background with TRAWL branding and drag-to-Applications layout. Use application tooltips throughout desktop controls and align all three macOS window controls during titlebar relayouts.

- Add tray instance selection and scoped Open/Start-Stop/Restart shortcuts, Ctrl-Tab page cycling, and keyboard shortcut recording with keycap previews and Escape cancellation. Stabilize page transitions and request-dialog geometry, center empty sessions, animate the sidebar wordmark and hide macOS window controls while the mobile menu is open.

- Add editable desktop keyboard shortcuts with conflict checks and native menu synchronization, Command-N requests and a Lenis preference. Clarify tray Start/Stop/Restart actions, add Server settings to tray, and refine sidebar order/header, full-height Sessions, category scrolling and instance popover alignment.

- Add configurable macOS quit gestures and Dock/menu bar visibility, native settings/page shortcuts, Lenis pane scrolling and pagination scroll-to-top. Center sidebar navigation, align preference controls and improve session search, status and creation.

- Refine desktop sidebar spacing and grouping, translucent headers, responsive request filters, centered search actions and request dialogs. Add capacity gauges, period-wide response maxima, a single tray server toggle and App settings with Command-comma. Extend the verified macOS arm64 browser catalog with Camoufox 156 builds .33, .36 and .39.

- Add request-history search, filters, sorting and centered pagination, colored/filterable logs with scroll-aware following, and visible saved request inputs with copy/replay actions. Refine desktop tabs, settings, sidebar spacing, centered translucent headers and transitions.
- Support Camoufox 156.0.1-beta.32 alongside the default 152 build on macOS Apple Silicon, and import compatible existing installations through bounded copying and verified security resources.

- Add desktop request pagination, request-first inspector tabs with bounded diagnostic metadata, and a tabbed request editor. Improve settings search and expiring links, modal sizing, sidebar alignment, mouse history navigation and guarded macOS hold-to-quit. Omit the unused Node SQLite fallback from the bundled Bun runtime.

- Add bounded request draft tabs, reset confirmation, direct links to individual settings, a supported-browser catalog and optional privacy-limited usage sharing with a separate aggregate collector. Keep reporting disabled and unconfigured by default.
- Use small request/HTML capture defaults for desktop-owned instances with authenticated observability, preserve explicit opt-outs and default new desktop profiles to continuing in the tray.

- Add opt-in JSON request capture beside saved responses, using the same private storage quota and retention. Show saved inputs in desktop request details and open them in the workbench for review before replay, preserving existing drafts.
- Add desktop session management, automatically loaded session choices, grouped navigation, a sidebar keyboard shortcut, local CPU/RAM and storage inspection, and measured browser installation/removal progress.
- Add opt-in authenticated inspection of existing browser pages, bounded single/live desktop previews and explicit headed debug sessions using the separate configured pool. Preserve page ownership, viewport profiles and normal session cleanup.
- Add optional bounded request HTML/screenshots, authenticated artifact downloads and offline desktop previews. Keep capture disabled by default, preserve HTTP-only execution and make saved content independent of later target availability.
- Add a desktop request workbench using the native client, with JSON bodies, sessions, output helpers, bounded authenticated native transport, explicit cancellation semantics and links to retained request details. Keep instance drafts in memory and bound response/diagnostic previews.
- Add opt-in authenticated instance settings, paginated request history with durable IDs, and independent request/log SSE streams. The unpublished SDK and desktop support live metadata, read-only remote settings and bounded reconnectable subscriptions; existing dashboard routes remain available.
- Prepare the unpublished CLI, standalone native runtime and Tauri desktop application for v2, with shared configuration, verified browser setup, local lifecycle controls and remote dashboard connections.
- Add grouped, searchable desktop settings and a framed workspace with a collapsible sidebar. Add managed browser status, repair, compatible version updates and uninstall while preserving settings/history and rejecting active browser replacement.
- Add guarded desktop page history, a stable animated sidebar, bundled Urbanist, DOM-aligned macOS window controls, display-aware frame restoration and generation-scoped startup recovery. Preserve tray WebView destruction and prevent placeholder configuration from being saved during startup.
- Add interactive desktop activity inspection, a browser-capacity breakdown, copyable instance addresses and request metadata details without recording response content. Overview previews the five latest requests with a Show all action opening Requests.
- Add typed dashboard metrics to the client. Native distributions remain in development; platform validation and signing are required before release.

### Changed

- Update Vue type tooling to vue-tsc 3.4.0, color-mode to 4.2.0, desktop Lucide icons to 1.2.164 and native system reporting to sysinfo 0.40.5.

- Integrate the v1.13.0 proxy replay, redirect and queued-session fixes, official Docker browser launcher and release CI while preserving managed native browser selection.

- Refresh compatible dependencies for Nuxt, native Rust components, Android Gradle tooling, Redis, and nginx. CLI and SDK start at version 1.0.0.
- Clarify requested upstream proxy use in scrape logs and keep exhaustive incomplete WAF-provider details at debug level.


- Use `com.trawltools.trawl` as the native application ID. Android installs this build separately from previews using the former ID.

- Move website and documentation URLs to trawltools.com and prepare the SDK and CLI under the @trawltools npm scope.

- Expose and validate session cache health and CAPTCHA metrics in the SDK while accepting responses from older servers.

- Hide the native menu bar on Linux and Windows and integrate Windows window controls into the TRAWL workspace header.

- Open verified Android update links in the browser and remove the in-app APK installer permission.

- Refresh Bun, frontend, cryptography, Tauri, native HTTP/parser, Go and Android dependencies with their lockfiles. Use Bun 1.4.5, Rust 1.100.0 and nginx 1.31.9; retain browser/compiler and Android toolchain compatibility pins and preserve Mozilla certificate trust during the Reqwest migration.
- Label the default verified browser Recommended and the latest supported platform build Latest. Replace browser storage navigation with cache-retention information and confirmed download-cache cleanup that keeps installed browsers and works while the server runs.
- Keep Escape-cancelled Quit holds cancelled until shortcut release, including repeated delivery of the held quit key.

- Save connection order without global loading or server refresh and remove empty browser confirmation bodies. Allow Escape to cancel hold-to-quit immediately after shortcut release.

- Add separate saved-connection edit dialogs, local instance renaming and shared instance ordering across the app and numbered tray menu. Group metrics and journals in storage accounting. Use consistent custom scrollbars with hover expansion and platform overlay idle behavior, and display configured shortcuts as tooltip keycaps.
- Refresh desktop page data in place, retaining content, filters, drafts and scroll position while reading fresh data. Replace section refresh controls with the main action, dismiss popovers and selects before Back navigation without reopening them on Forward, round setting highlights at card edges, and cancel pending Quit gestures with Escape.

- Center sidebar branding within its full header, align request-table checkboxes and managed-storage labels/actions, and add links from storage entries to their management pages. Open target headers immediately and add input examples with a shorter Bulk toggle.

- Tighten Requests pagination spacing, align the sidebar divider with the pane header, and use disabled cursors consistently. Unify request-tab styling, move editor help into a popover, and add editable Key/Value/Description rows with bulk/raw modes, URL-encoded/multipart file bodies, binary uploads, GraphQL, HTTP-only Basic/Bearer/API-key target authentication and isolated HTML response previews. Preserve exact target bytes, isolate target credentials, strip credential headers on cross-origin redirects and check older-instance capabilities. Add file-manager actions and confirmed cleanup for managed storage. Keep open macOS windows in the Dock and Command-Tab when menu-bar-only visibility is selected, restoring background visibility on close.
- Center desktop pane titles over translucent headers, group shortcut settings into App and Tray with compact keycaps, and animate New request above the settings save bar. Add Command-Up/Down group navigation in the command palette and preserve its highlighted item through unchanged status polls.
- Use Command-S for desktop Start/Stop, Command-B for the sidebar and Command-Shift-R for Restart; add editable Command-1 through Command-9 tray instance shortcuts. Migrate the previous sidebar default while preserving custom bindings. Keep the logo inside the collapsing sidebar, move its Search divider above the trigger, size shortcut recorders to their keycaps, fill stopped Requests like Overview, and show the palette sidebar icon.
- Keep tray instance selection in the background when the window is closed, and gray the tray logo while the local server is stopped. Center the stopped Overview in a full-height card and move smooth scrolling to the end of Application behavior.

### Fixed

- Preserve the Windows installer's manufacturer identity so upgrades from earlier desktop builds can find and run the previous uninstaller.
- Bound SDK cancellation and stream cleanup, validate nested response metadata, and accept documented navigation bytes and cross-realm byte streams.
- Return validation errors for malformed or non-HTTP target URLs before running native or FlareSolverr requests.

- Solve invisible hCaptcha widgets, which have no checkbox to click and open their challenge on their own.

- Report an hCaptcha as solved when the site resets the widget in its callback and clears the token before the solver reads it, including checkbox auto-pass without vision. Ignore pre-existing attribute tokens and release the token observer after the operation (#326).

- Bound discovery of empty hidden Turnstile mounts while retaining the complete discovery window for delayed rendering. Explicit GeeTest waits also cover widgets injected before their SDK is present (#326).

- Resolve known npm advisories in the documentation/build toolchain with scoped dependency overrides and a tested Node Pre Gyp archive API migration.
- Align Tauri API/CLI and Rust runtime at 2.13 with GTK 0.19 on Linux. Refresh Vue, Lenis and Lucide icons, and align the SDK/CLI bundler constraints.
- Complete the official Camoufox launcher migration, remove the retired launcher and its unused SQLite/fingerprint dependencies, and share the recommended browser catalog between Docker and native installations. Keep historical versions selectable and add verified Camoufox 159.0-beta.43 assets for all five desktop targets.
- Restore native runtime builds and managed browser installation with the verified GeoLite2 City 2026.12.01 snapshot after the previous upstream asset was removed (#322).
- Preserve managed-browser certificate data and launcher selection when integrating v1.13.0. Align shared vision settings and secret redaction, Nuxt dependencies, and the documented Android build toolchain.
- Accept dotted session IDs in `/v1`, native session APIs, MCP and the TypeScript client for hostname-based FlareSolverr clients (#310).
- Reject recognized HTTP 200 access-denied and automated-access verification pages across HTTP and browser tiers.
- Return known Cloudflare origin failures promptly instead of treating them as solvable challenges.
- Stop stale DataDome answers after document navigation and preserve successful submission-triggered navigation.
- Report persistent provider challenges without asserting a datacenter IP diagnosis.
- Stop treating an authenticating request proxy's first 407 challenge as the page on the browser tiers. A navigation whose authenticated retry failed for another reason (a bad certificate, a timeout) no longer reports `proxy-authentication-failed`, and credentials the proxy rejects now report `proxy-authentication-failed` instead of `proxy-connection-failed`. Preserve that distinction through later page loads and capture races (#323, #324).


- Center the Windows workspace header and distinguish the server stop action from the window controls. Brand the Windows installer and keep request helper processes hidden on Windows.

- Record local server startup milestones in the process log. Check only the active browser before starting the engine.

- Report the packaged CLI version and keep Debian and AppImage updater entries separate.

- Start the Linux desktop shell when WebKitGTK advertises Android compatibility in its user agent.

- Finish macOS startup while its window is hidden, avoiding a visibility/readiness deadlock, keep native controls available on the recovery screen, and preserve the tray when closing an unprepared window unless quitting is configured.
- Keep the app tour aligned when asynchronous content moves its target, preserve its step across Android backgrounding, and reveal the workspace after a fresh startup/resume snapshot instead of intermediate server and metrics states.
- Compact phone request headings into one row with icon actions, separate Android WebView descriptions from their connection action, keep managed-storage entries on one row when space permits, and tighten application-update spacing.
- Check Android application feeds directly without consuming the GitHub Releases API quota, distinguish missing feeds from access/rate-limit errors, and preserve branded Finder layout when packaging macOS DMGs in CI mode.
- Include the shared configuration catalog in both Docker API runtime variants so the server can initialize DNS and instance settings.
- Respect Android system bars, display cutouts and keyboard insets, and let Back dismiss the keyboard first. Keep foreground services independent of the recent-app task, restore controls when reopening it, expose Android background/battery settings, and inset the transparent launcher mark on a dark adaptive background.
- Close mobile navigation menus on Back without reopening them when returning to an earlier page.

- Cancel a held macOS Quit gesture from Escape key state even when a system shortcut consumes the Escape event; keep cancellation latched until the held shortcut is released.

- Animate desktop scrollbar thumbs without changing their bounds, keep the Logs footer height stable, and use consistent columns for live events and process logs. Make saved instance addresses clickable in the system browser and identify Local/Remote connections.

- Keep sidebar icons clear of scrollbars in short windows, improve small-screen menu layout and footer spacing, center its logo, and place Close on the right. Start the main scrollbar below the header, compact shortcut recorders, synchronize sidebar brand motion, and correlate macOS window drags with their original active-window mouse gesture.
- Distinguish managed browser warmup from a failed startup, retain readiness through native status queries and avoid launching a management subprocess on each startup poll. Preserve the transparent Dock logo on macOS.
- Wait through a closing control-status connection after acknowledged local-server shutdown so tray Restart can complete reliably.
- Wait for the managed API to finish initialization before reporting startup success in the CLI and desktop. Preserve actionable native startup errors and keep initializing processes protected by the lifecycle lock.
- Route the desktop application's native Quit command through unsaved-settings confirmation and owned-server cleanup, matching tray Quit behavior.
- Restore desktop macOS window-control alignment after completed native titlebar layouts, including live corner resizing, without correcting individual buttons mid-layout.
- Allow container clients to reach managed loopback instances through the exact Docker and OrbStack host aliases while retaining cross-origin browser and Host validation.

## [1.13.0] - 2026-12-03

### Added
- Add opt-in hCaptcha image solving through an OpenAI-compatible vision model (`VISION_URL`, `VISION_MODEL`, `VISION_API_KEY`). Support click points, drag pieces and tile grids with bounded image/response sizes, rendered-image checks and confirmation that the widget accepted input. Keep checkbox and audio solving available without a vision model (#318).

### Fixed
- Upgrade node-wreq to 3.2.2 so cancellation interrupts pending native response reads and releases their connections instead of waiting for the HTTP deadline.
- Read hCaptcha puzzle pixels from bounded browser screenshots so canvas fingerprint protection cannot replace the solver's input with noise (#318).
- Preserve in-flight page requests reported before navigation commits when waiting for JavaScript content.
- Accept dotted session IDs in `/v1`, native session APIs, MCP and the TypeScript client for hostname-based FlareSolverr clients (#310).
- Reject recognized HTTP 200 access-denied and automated-access verification pages across HTTP and browser tiers.
- Return known Cloudflare origin failures promptly instead of treating them as solvable challenges.
- Stop stale DataDome answers after document navigation and preserve successful submission-triggered navigation.
- Report persistent provider challenges without asserting a datacenter IP diagnosis.
- Preserve ordinary MITM redirects and their cookies for the client. Keep credentialed requests out of shared challenge routing and forward write requests only once (#314).
- Recheck eligible browser sessions when a `GET` or `HEAD` waits for a slot after a cache miss (#315).

### Changed
- Run full browser verification once per release pipeline, build each image variant/platform once, and publish only tested digests. Avoid repeated branch-push CI and unchanged scheduled nightly builds.
- Refresh compatible dependencies and build images, including Nuxt 4.7.1, Nuxt SEO 6.1.0, Node.js 26.14.0, Rust 1.100.1, Redis 8.12.0 and Nginx 1.31.10. Preserve the sitemap stylesheet when updating Nuxt SEO.
- Migrate to the official `camoufox` 0.5.9 launcher and Camoufox 159.0-beta.43 while retaining compatible Playwright Core 1.62.1. Use Camoufox's bundled uBlock Origin and filter settings in Docker (#317). Preserve offline Docker startup, read-only browser data and early certificate revocation initialization.
- Clarify requested upstream proxy use in scrape logs and keep exhaustive incomplete WAF-provider details at debug level.
- Click the hCaptcha checkbox at a human pace, with a pause capped by the remaining solve budget, off-centre aim and a held press. Scroll it into view and release held mouse input on cancellation.

## [1.12.0] - 2026-11-23

### Security
- Upgrade node-forge to 1.4.4 and the web/docs Nginx runtime to 1.31.9 for upstream security fixes.

### Fixed
- Isolate MITM challenge routing between proxy instances and cancel scrape work when the proxy client disconnects (#307).
- Preserve configured proxy failover and residential proxy selection for sessionless `/v1` requests (#295, #299).
- Stop Baxia NC interaction when the page or widget frame navigates, preserving the embedded CAPTCHA opt-out on the destination (#285, #305).
- Solve Baxia NC access walls for default `/v1` requests and reject uncleared Baxia pages from cached browser sessions (#285).
- Reuse browser sessions for repeated requests through the same explicit proxy, with separate cache entries for each proxy identity (#298).
- Include page content in the structured results of MCP `read` and `scrape` for clients that consume structured output (#294).
- Restore the Redis session cache automatically after a connection loss without blocking scrapes on reconnect (#296).
- Let queued HTTPS response bytes flush when the MITM tunnel closes, preventing truncated downloads for slow clients (#293).

### Added
- Solve Alibaba's Baxia NC "slide to verify" slider on punish pages in the browser tiers. A slide only counts when the server issues a new `x5sec` cookie; rejected slides use the widget's own retry, up to three drags.
- Show session cache connectivity and operation counters in `/health` and `/metrics` without changing readiness (#297).
- Add `BROWSER_GEOIP_IP` to start browsers with a known public egress IP when external IP-discovery services are unavailable. Keep automatic discovery by default, validate configured addresses and provide an actionable startup error (#288).
- Solve the AWS WAF CAPTCHA wall through its audio puzzle in the browser tier, using the existing speech-to-text configuration. Require an accepted answer and verified clearance, bound transcription and token validation to the local budget, and preserve configured external fallback. Transcripts without a usable answer request a fresh puzzle, and at most three answers are submitted per wall (#283).
- Add `STT_MODEL` to choose the model name sent to `STT_URL` (default `whisper-1`).
- Solve DataDome CAPTCHA walls through audio in the headful browser pool, with an opt-in experimental slider. Require a fresh cookie, a successful document response and a cleared challenge frame before reporting success; stop on cancellation and preserve external fallback (#291). DataDome can still restrict a session after a correct answer.
- Let the speech-to-text helpers take the language of the clip. The DataDome solver reads it from the clip path, so a browser in `pt-BR` no longer gets English transcription; digits are understood in English and Portuguese.
- Keep the randomised screen at least as large as the fixed browser window, so the window is never bigger than its own screen.
- Show CAPTCHA results in the local metrics dashboard: a per-solver panel with attempts, solved, failed and success rate, and a CAPTCHA column on recent activity and failures. Tier attempts in `timings` carry `captchas` when they tried one.

### Changed
- Route sessionless `/v1` GET and POST requests through the configured `PROXY_URL` pool when no request proxy is supplied (including Prowlarr's empty proxy object). Fail without sending traffic directly when the proxy is unavailable (#295).
- Increase the default browser acquisition wait from 15 to 30 seconds so bursts can wait longer for a free browser. Keep explicit `BROWSER_ACQUIRE_TIMEOUT_MS` overrides and the request's overall deadline.
- Refresh compatible dependencies, including Bun 1.4.5, Biome 2.6.8, noble-hashes 2.4.0, Rust 1.100.0 and golang.org/x/net 0.63.0. Preserve Friendly Captcha v1 proof bytes across the hash-library update. Keep the supported Camoufox/Playwright pairing and TypeScript 6 for Vue tooling.

### Upgrade notes
- No data migration is required. Recreate the container and retain existing data volumes.
- Sessionless `/v1` requests now use the configured `PROXY_URL` pool when no request proxy is supplied, including Prowlarr's empty proxy object. An unavailable configured proxy does not fall back to a direct connection.
- The optional `wreq` transport still retains an already pending native body read until its timeout. The default Bun transport is unaffected; the separate upstream fix is not included in this release.
- Redis remains at 8.10.3 until the official stable 8.12 Docker image is available. The client workspace remains at 0.1.0 and is not published to npm by this release.

## [1.11.1] - 2026-11-12

### Added
- Solve supported smallest-color Shumei spatial puzzles in the existing browser widget, preserving the page's SDK callbacks and network identity. Bound image processing and retries, and require the SDK's accepted state before reporting a solve (#280).
- Clear supported ALTCHA and Friendly Captcha v1 access forms in the HTTP tier. Preserve signed proofs, hidden fields, proxy/TLS policy and cookie scope; share one cancellable PoW process with existing solvers. Ordinary embedded forms and unsupported flows retain browser handling (#279).
- Include matched wafmeow rule references, incomplete product evaluations and diagnostic codes in native/SDK/MCP results and metric history, while retaining existing profiles and solver routing (#258, #277).

### Fixed
- Preserve pool-exhaustion responses when acquisition and the request deadline expire together.
- Avoid detecting Cloudflare and Turnstile challenges from ordinary verification text, comments and inert HTML examples. Preserve active challenge markers and prevent POST replay from resending application replies containing examples (#278).
- Avoid replaying non-safe proxy requests after ambiguous upstream failures. Close upstream work on client disconnect, accept fragmented CONNECT headers, preserve HEAD/204/304 semantics and stream unknown-length responses at the existing 8 MiB threshold.
- Preserve trusted proxy credentials in HTTP escalation and import scoped cookies for browser solving. Isolate authenticated requests from shared clearance sessions, retain native API restrictions and reject unsupported browser `Authorization` forwarding.
- Include implicit `/v1` session setup in the request deadline. Preserve non-HTML text whitespace and rendered HTML fragments with slash-separated event attributes.
- Use the same precise Cloudflare title classification in detection and challenge waiting. Include the first metrics interval and report unfinished MHTML resources as omitted.
- Apply web security headers to Nginx-served pages and assets. Allow focused benchmark runs without requiring unselected competitor images (#281).

### Changed
- Refresh compatible patch dependencies: Elysia 1.4.32, Biome 2.6.7, Node.js build tooling 26.13.1, Go 1.27.4 and golang.org/x/sys 0.50.0. Retain the tested browser/runtime and compiler constraints.
- Include existing browser resource and recovery checks in release CI and optional manual runs without extending ordinary PR checks.
- Clarify the session scrape endpoint and opt-in `keepPage` behavior in the README.

### Upgrade notes
- No configuration or data migration is required. Recreate the container and retain existing data volumes.
- Proxy `Authorization` is supported by HTTP tiers; requests requiring browser escalation must use cookies. Authenticated proxy requests no longer share clearance cache entries.
- The client workspace remains at 0.1.0; this release does not publish it to npm.

## [1.11.0] - 2026-11-09

### Added
- Solve supported NCBI and Anubis proof-of-work walls in the HTTP tier before browser escalation. Bound native work to one cancellable, short-lived process and preserve cookie scope, request identity and GET-only replay (#272).
- Add opt-in `httpReplay` for POST requests with browser-verified Cloudflare or Anubis clearance. Reuse HTTP cookies within the request deadline and permit browser recovery only after explicit challenge rejection. Guard both tier retries and browser reloads against resubmitting an accepted or ambiguous POST; retain existing routing, TLS and default POST behavior (#268, #274).

### Fixed
- Preserve successful Prowlarr proxy ping checks without cookies when `FLARESOLVERR_COOKIE_FALLBACK` is enabled, while retaining cookie handoff requirements for indexers (#273, #275).

### Changed
- Refresh compatible workspace dependencies, including Vue 3.5.45, Vite 8.3.6, Rollup 4.68.0, Undici 8.12.4, Impit 0.14.8 and MaxMind 5.0.8. Retain the tested Camoufox/Playwright/uBlock Origin combination and TypeScript 6 for Vue tooling.
- Build the native PoW solver with Rust 1.99.1 and update SHA-2, Argon2 and HashX while retaining proof compatibility checks against Anubis.
- Keep Bun 1.4.4, Node.js 26.13.0, Go 1.27.3, Nginx 1.31.8 and Redis 8.10.3.

### Upgrade notes
- No configuration or data migration is required. Native PoW solving applies to supported GET requests; POST clearance replay remains opt-in with `httpReplay: true`.
- The client workspace remains at 0.1.0; this release does not publish it to npm.

## [1.10.1] - 2026-11-06

### Added
- Add opt-in `FLARESOLVERR_COOKIE_FALLBACK` for stateless `/v1` GETs that return HTTP content without usable cookies. Try one browser tier within the remaining request deadline, retain cached HTTP clearance reuse, and report an explicit error when cookie handoff remains unavailable (#267).

### Fixed
- Decode Tier 1 HTML responses by their declared charset instead of always as UTF-8, so pages served as `Windows-1251` and other legacy charsets no longer return replacement characters once a cached clearance routes them through the HTTP tier (#266).
- Accept current GeoIP snapshots below the old 50 MB threshold and validate the bundled GeoLite2-City database with its MaxMind reader during image builds.
- Isolate the build-time OneCRL browser check in a temporary filesystem so standard and baseline images do not retain root-owned browser caches that prevent startup under a non-root UID. Run browser readiness smoke tests as UID 1000 to cover this deployment mode (#265).

### Changed
- Refresh compatible patch dependencies: Elysia 1.4.31, node-forge 1.4.3, Turndown 7.2.5, Biome 2.6.6 and tsdown 0.23.7. Keep the validated browser/runtime pairing and the independently versioned client at 0.1.0.

## [1.10.0] - 2026-11-03

### Security
- Pin MCP HTTP and browser connections to validated public IPs, including through upstream proxies. Isolate MCP clearance caching and require `publicOnly` named sessions; native operator access to local targets remains available.
- Apply numeric subnet checks to the MCP outbound URL policy, including IPv4-mapped IPv6 addresses and equivalent IPv6 spellings.
- Load the pinned Camoufox browser's bundled OneCRL certificate revocations at startup in standard and baseline API images. Add the six eMudhra intermediate revocations and check effective revocation state in a fresh profile during image builds. Thanks to [@Project516](https://github.com/Project516) for the report and backport (#263).
- Upgrade node-forge to 1.4.2 and Nuxt to 4.6.4, including the matching Nuxt build packages, for upstream security fixes.

### Added
- Add offline WAF identification through wafmeow by default, with per-request and deployment opt-outs. Include provider metadata in native/SDK/MCP results, request logs, Prometheus counters and local dashboard history without changing solver routing (#258).
- Document an optional low-resource setup with cold boot, idle retirement, clearance reuse and session limits; forward its lifecycle settings in all Compose variants.
- Add opt-in `BROWSER_COLD_BOOT` to defer browser launches until needed, reuse idle retirement, and coordinate initial setup across headless and headful pools (#256, #257).
- Add the independently versioned `@trawl/client` workspace for Node.js, Bun, Deno and browser applications, with typed native scraping, session handles, optional API authorization, explicit cancellation and structured errors.
- Add native `/read` and `/extract` endpoints sharing content processing and bounds with MCP, plus SDK `read`, `extract`, `screenshot` and `inspect` methods.
- Let the SDK accept target JSON objects and arrays in request bodies, serializing them and supplying Content-Type when absent while preserving raw strings and explicit headers.

### Fixed
- Preserve browser fallback when fresh safe HTTP requests stall before response headers, and escalate Cloudflare challenge headers without waiting for an open body. Keep full body deadlines and HTTP-only or non-safe request budgets (#259).
- Mark generated MITM proxy failures with `Proxy-Status` so nested `/scrape` and `/v1` requests report a proxy error instead of accepting a timeout response as scraped content. Preserve origin error responses and document the proxy's independent deadline (#254).

### Changed
- Refresh compatible workspace dependencies, including LinkeDOM, Biome, Nuxt Fonts, Color Mode, Vue typechecking and client build tooling. Retain the Camoufox/Playwright pairing and TypeScript 6 for Vue.
- Align web/docs builds and CI on Node.js 26.13.0, compile the offline WAF worker with Go 1.27.3, update its compatible dependencies, and refresh Redis to 8.10.3. Keep Bun 1.4.4, Nginx 1.31.8 and the compatible bundled uBlock Origin 1.75.0.

### Upgrade notes
- Recreate named sessions used by MCP with `publicOnly: true`. MCP no longer accepts unrestricted sessions and uses a separate clearance cache; native API, `/v1` and ordinary MITM access retain their trusted-operator behavior. See the [migration guide](apps/docs/deployment/configuration-migration.md#upgrading-from-v193-to-v1100) for upstream proxy requirements and optional settings.
- The client workspace remains at 0.1.0; this release does not publish it to npm.

## [1.9.3] - 2026-10-24

### Security
- Upgrade Bun to 1.4.4 and Node.js build tooling to 26.12.1 to fix the Brotli decoder out-of-bounds write in CVE-2026-111497. Keep Docker builds, CI and development instructions on the patched versions.

### Fixed
- Preserve charset-less UTF-8 HTML fragments through browser tiers and the MITM proxy instead of returning a DOM serialization decoded with the browser's fallback encoding. Fragments with passive injected scripts require matching rendered content; complete documents, JavaScript-rendered changes and solved challenges retain the rendered DOM (#251, #252).
- Keep UTF-8 HTML fragments readable through MCP's text and Markdown outputs (#251, #252).
- Stop pending Cloudflare click and keyboard fallbacks when the interstitial clears, preventing clicks on the destination page (#252).

### Changed
- Refresh compatible workspace dependencies and transitive packages, including Biome, MCP SDK, Nuxt Fonts, LinkeDOM and Bun types. Update the web/docs Nginx runtime to 1.31.8.
- Use the TRAWL logo favicon on the web and documentation sites.

## [1.9.2] - 2026-10-20

### Added
- Add opt-in `BROWSER_SHUTDOWN_DRAIN_MS` to let accepted HTTP requests finish before sessions and browser pools close during shutdown. Requests exceeding the drain window are interrupted; the default `0` keeps closing at once. The forced-exit deadline extends by the drain time, and `/stats` reports pool shutdown through `draining` (#241, #245).
- Add `GET /metrics`, the browser pool's saturation in the Prometheus text exposition format, for scrape jobs and autoscalers. It sits alongside the local metrics dashboard and reports pool utilization, waiting requests, and counters for granted checkouts, exhausted checkouts and cumulative wait time (#240, #244).
- Add opt-in `allowShortContent` to the native scrape API: Tiers 3 and 4 return a document under 100 characters instead of failing it as empty content, so a caller can judge a tiny page itself, such as a forwarder whose refresh `followMetaRefresh` does not take. Network-error pages and challenge walls are still rejected (#242, #246).

### Fixed
- Fold the MHTML archive's `Content-Type` parameters onto their own lines, as Blink writes them, so MHTML readers that find `boundary` at the start of a line can parse trawl's archives (#243).
- Pass `BROWSER_SHUTDOWN_DRAIN_MS` from `.env` in every Compose variant; retain the disabled default and document the matching supervisor stop timeout.

### Changed
- Refresh compatible transitive dependencies, including Nitro, Rollup, PostCSS and Undici. Retain the Camoufox/Playwright pairing and TypeScript 6 for Vue typechecking.

## [1.9.1] - 2026-10-19

### Added
- Add `POST /sessions/:id/scrape` for existing browser sessions, sharing native `/scrape` validation, responses, logging and metrics. Reject conflicting URL and body session IDs (#230, #238).
- Add opt-in kept pages for named browser sessions (`keepPage` at creation): `/scrape` loads or navigates the session's retained page, `POST /sessions/:id/eval` evaluates JavaScript against its live state (awaiting async expressions), and `GET /sessions/:id/cookies` reads the context cookie jar including HttpOnly cookies without navigating. Retained pages close on session expiry, destruction and timed-out operations; sessions created without the option keep the existing per-request page cleanup (#230).

### Fixed
- Run retained-session eval in the page's main JavaScript context, preserve outbound URL checks between operations, and reuse Cloudflare capture across navigations without accumulating init scripts (#230, #236, #237).
- Keep web and docs sources available in the shared Docker build context when deployment tools relocate Dockerfiles without their adjacent ignore files (#234).

### Changed
- Shorten the README, move detailed challenge coverage into the documentation, and refresh session and setup examples.

## [1.9.0] - 2026-10-19

### Added
- Skip repeated JavaScript-shell HTTP attempts for the same safe GET URL while respecting explicit request options and retrying HTTP after browser failure or fresh clearance (#229).
- Add opt-in Firefox TLS/HTTP2 impersonation for Tier 1 with `TIER1_TRANSPORT=wreq` using node-wreq. Keep Bun fetch as the default and preserve clearance replay, proxy routing, scoped certificate trust and request deadlines (#213, #217).
- Configure the default scrape deadline with `SCRAPE_MAX_TIMEOUT_MS` across the native API, FlareSolverr API, MCP and proxy scraper fallbacks. Explicit request timeouts take precedence; the default remains 60 seconds (#214).

### Fixed
- Ignore passive reCAPTCHA v3 scripts while retaining explicit v2 rendering and widgets on large documents (#229).
- Reuse direct browser sessions beyond Cloudflare and Anubis only for the verified URL and matching document content; retain browser fallback and cookie, proxy and TLS boundaries (#229).
- Encode newly generated MITM certificate serial numbers as positive, canonical DER integers even when random bytes start with zeros, avoiding intermittent rejection by strict TLS clients (#217).
- Automatically capture Turnstile render parameters on Cloudflare Challenge Pages for the opt-in 2Captcha fallback, without a site profile. Preserve local solving, browser user agent, explicit proxy routing and shared task limits; reject expired or replaced challenges and verify that the wall clears after callback delivery (#220).
- Limit Cloudflare clearance recovery to one navigation, allow refreshed clearance to finish, and retain time for an available residential fallback instead of exhausting the request in Tier 3 (#219).
- Recognize embedded Turnstile tokens consumed during widget removal without treating widget disappearance alone as success (#221).
- Bind cached browser sessions to their configured proxy and reuse that proxy in an isolated Tier 2 context. Retain direct-session reuse, invalidate removed or unavailable proxies, and ignore older Redis entries without proxy provenance (#218).
- Honor client Accept-Encoding overrides case-insensitively in Tier 1, including empty values, so the forward proxy does not advertise unsupported compression to upstream servers (#212).
- Wait for ordinary Tier 3 JavaScript requests before capturing the document, retaining selector-based readiness and challenge-specific fast paths.
- Extend direct HTTP clearance reuse to browser-verified Anubis authentication cookies, retaining origin, expiry and browser-fallback checks.
- Return loaded page content before best-effort embedded CAPTCHA solving exhausts the request budget. Add `solveEmbeddedCaptchas` to native and MCP scraping; `/v1` defaults to page delivery without optional form tokens while retaining access-challenge checks.
- Reuse browser-verified Cloudflare clearance over HTTP for direct GET/HEAD requests, preserving cookie scope, expiry, rotation and browser identity. Retain browser fallback, TLS verification, proxy isolation, named sessions and CAPTCHA checks.
- Inspect Cloudflare pages and controls immediately while retaining repeated document confirmation, request deadlines and content settling.
- Click attached Turnstile iframe elements instead of cached page coordinates, and keep embedded widgets separate from interstitial and keyboard-fallback detection.
- Overlap embedded Turnstile and Friendly Captcha verification with page settling while preserving the original widget discovery window, ordinary JavaScript settling and Cloudflare wall checks.
- Avoid repeated browser pointer animations during GeeTest drags and re-read transient invalid geometry within the existing attempt limit.
- Use Anubis document verification for cached responses after an HTTP challenge, avoiding unrelated network-idle waits while retaining normal page settling.
- Require readable content before clearing a Cloudflare wall, and restrict Cloudflare recovery cookies to the target domain boundary.
- Respect the remaining Imperva wait budget, recognize completed navigation without requiring a particular sensor cookie and restrict recovery cookies to the target domain boundary.
- Apply the ALTCHA post-verification timeout to the browser waiter options.
- Release iframe element handles after Turnstile coordinate discovery, including hidden and detached frames.
- Retry embedded Turnstile clicks after two seconds while retaining token verification, cancellation and request limits.
- Avoid redundant HTML transfers while Cloudflare activity is already confirmed, retaining full document checks before declaring the challenge resolved.
- Retry newly mounted Turnstile controls without the delay from an unsuccessful discovery attempt, and retain fallback clicks when a shadow checkbox detaches.
- Traverse Cloudflare shadow DOM once per node, release temporary browser handles and avoid keyboard clicks after the challenge clears.
- Skip reCAPTCHA, hCaptcha and Turnstile detection waits for documentation links without widget or SDK markup, and return immediately when checkbox auto-pass is confirmed.
- Avoid unnecessary GeeTest solver waits when pages only contain demo links or textual references; retain bounded detection for widgets mounted by the SDK.

### Changed
- Refresh compatible dependencies, Bun 1.4.3, camoufox-js 0.13.0, Nuxt 4.6.2, nginx 1.31.7 and the web build stack. Use Node.js 26 for web/docs builds while keeping the API on Bun. Retain Camoufox 152.0.4-beta.30 and Playwright Core 1.62.1 for camoufox-js compatibility and TypeScript 6.0.3 for Vue typechecking.
- Consolidate benchmarks into one current dataset and generated report; normalize punctuation in documentation, templates, comments and messages.
- Add README performance highlights and a benchmark guide; document automatic HTTP clearance reuse, browser fallback and cache expiry.
- Publish Cloudflare interstitial page-access comparisons of the selected economy build, FlareSolverr and Byparr, including named sessions and CPU/memory measurements. Verify content and final destinations, show NopeCHA, 1337x and EZTV request timings on the landing page and retain the complete comparison in the report.
- Remove the fixed RAM limit from production Compose while retaining the existing shared-memory capacity.
- Refresh the landing page with the dashboard wordmark, MCP tools, browser sessions, challenge support and persistent metrics setup. Publish verified public-site measurements from the development build after v1.8.0 and link documentation consistently.
- Document built-in challenge handling and optional external CAPTCHA task profiles in the README.

## [1.8.0] - 2026-10-08

### Changed
- Update MCP SDK to 1.32.1, Nuxt to 4.6.0, Biome to 2.5.15, camoufox-js to 0.12.1 and compatible Playwright to 1.62.1. Refresh transitive dependencies and use TypeScript 6.0.3 for Vue typechecking.
- Build web and docs images from the monorepo lockfile and install only their target workspaces.
- Share fresh and proxy browser execution, final wall checks, capture handling and browser result types across tiers (#209).
- Skip global network-idle waits when a content readiness selector is provided; preserve default JavaScript settling and Cloudflare iframe readiness in browser requests.
- Typecheck browser and tier tests along with their runtime code, and reuse common HTTP test fixtures.
- Drain and exit after unexpected process errors, retain the specific malformed browser page-error workaround, and coalesce shutdown signals.
- Remove an unused Turnstile detector and the redundant direct routing dependency; retain Elysia's supported dependency version.
- Share scrape deadlines across HTTP and browser work, cancel owned pages/contexts and FFmpeg processes on expiry, and limit FFmpeg threading for small CAPTCHA conversions (#191).
- Finish page cleanup before reusing browser capacity or assessing memory pressure; add opt-in idle retirement with `BROWSER_IDLE_TIMEOUT_MS` (default off) (#191).
- Aggregate dashboard history in SQLite and fetch only bounded recent-event lists without changing the dashboard response.
- Keep the tiers workspace's type-only Patchright dependency in development dependencies and strip actual Camoufox/Bun binaries in build stages before copying runtime layers.
- Wake browser acquisition queues when capacity changes instead of polling, respect the request budget while waiting, and recycle without overlapping browsers when container memory headroom is low. Recycle after browser-backed workloads under memory pressure even when count-based recycling is disabled (#191).
- Add optional `BROWSER_BLOCK_ADS=false` to omit uBlock Origin and reduce extension overhead; ad blocking stays enabled by default (#191).
- Add optional `BROWSER_HARDWARE_CONCURRENCY` to size native browser PoW workers on small deployments; skip Anubis crash retries after a confirmed container OOM kill.
- Keep Anubis PoW in the native browser with lightweight DOM polling, bounded waits, stale-session recovery and destination checks (#189).

### Added
- Preserve browser-session sessionStorage without keeping idle pages; support idempotent FlareSolverr session creation, implicit creation, age-based rotation, cookie import and screenshot/cookie-only responses (#188).
- Add isolated browser sessions shared by native `/sessions`, `/scrape` (`sessionId`), MCP requests and FlareSolverr session commands. Preserve cookies and localStorage, bound capacity and idle lifetime, close request pages, and retain proxy/TLS policy without putting login state in the shared clearance cache. Keep memory-pressure recovery active and invalidate sessions on browser loss or request deadline (#188).
- Add an opt-in 2Captcha fallback for single declarative reCAPTCHA v2 and standalone Turnstile widgets after local solving. Share paid task limits across browser tiers, honor cancellation and the request deadline, preserve explicit proxy routing, and keep provider credentials out of solver logs (#27). Add the documented API v2 task catalogue, challenge diagnostics and hostname-bound profiles for structured answers, image tasks, cookies and grid/coordinate clicks, with target verification. Include declarative reCAPTCHA v2 Enterprise. Specialized tasks require site-specific profiles; real paid-service acceptance remains unverified.
- Attempt CAP proof-of-work widgets through their native component and confirm a response token without submitting the surrounding form.
- Detect Anubis (TecharoHQ) proof-of-work and metarefresh interstitials, which are served at HTTP 200 and were previously returned to callers as successful Tier 1 content. Escalate them to the browser tiers, whose JS resolves the challenge by itself; a wall that persists after waiting reports `anubis-persistent` (#189).
- Add opt-in `USER_PREFS` for Firefox launch preferences, including `network.dns.blockDotOnion` for existing Tor deployments. Validate preference values at startup, forward the setting through Docker Compose and retain proxy fail-closed and remote SOCKS DNS settings (#202).
- Add opt-in `MITM_ESCALATE_429` for proxy HTTP 429 responses. Keep the default pass-through behavior, avoid caching plain rate limits as host-wide challenges, and preserve the original response when scraping fails (#181).
- Add opt-in `followMetaRefresh` to the native scrape API: HTTP forwarders escalate to browser tiers, which follow bounded meta refresh redirects using the document base URL and existing proxy, cookies, outbound policy and TLS checks. Browser navigation interruptions are handled within the same deadline; network error documents, failed navigation, loops and spent refresh budgets fail the attempt instead of returning forwarding content. Addresses the request in #184 and the gaps identified in #185.

### Fixed
- Name the real cause instead of `failed (success)` in Tier 3/4 failure messages (#208).
- Solve visible CAP widgets sequentially within one request budget and require a response for every visible widget before reporting completion.
- Route embedded Turnstile and other CAPTCHA widgets to their token solvers instead of waiting for their iframe to disappear as a Cloudflare interstitial. Reuse the existing shadow-DOM click path without keyboard fallback or token previews.
- Avoid missing-element waits in GeeTest slide solving, match the piece texture against the challenge image, refresh geometry after popup animation, and require an explicit verified widget state. Recalculate refreshed puzzles and release the mouse on cancellation.
- Stop Akamai press-and-hold input when the main document navigates, avoid blind pointer sequences after completion, and bound recovery waits by the remaining request budget.
- Look for hCaptcha audio controls in the challenge iframe while retaining verification in the checkbox iframe.
- Read current document headers while waiting for Cloudflare clearance and verify the destination after recovery navigation instead of passing a persistent wall to embedded CAPTCHA solvers (#191).
- Recognize the observed `Pardon Our Interruption` bot wall instead of reporting its HTML as successful content.
- Reject disconnected browsers during acquisition and recover when a browser or its retained context closes, without waiting for the next health check. Discard warm replacements superseded by crash recovery and close browsers whose retained context fails to initialize (#191).
- Detect proxy redirects to Google Search's `/sorry/` challenge and enter the existing scraper ladder instead of forwarding the redirect to the client. Escalate final HTTP challenge pages and reject browser results that remain on the challenge URL (#180).
- Return the raw document for non-HTML text responses: browser tiers no longer expose Firefox's plain-text viewer shell as `html`, and the MCP `read` tool passes plain-text, JSON and XML documents through untouched instead of readability-parsing them. Preserve text whitespace and empty files across tiers, honor declared charsets with a UTF-8 fallback, and accept short non-HTML text documents in fresh browser tiers (#198).
- Avoid false Imperva challenge detection from documentation, cookie-name mentions, inactive markup, and ordinary CDN response headers; retain active resource frames, sensor bootstrap shells, and Imperva error response detection (#182).
- Serve browser-rendered HTML through the MITM proxy with a UTF-8 charset while preserving the original bytes and charset of Tier 1 HTML responses (#186).
- Send the Firefox navigation header set (`Accept`, zstd `Accept-Encoding`, `Upgrade-Insecure-Requests`, `Sec-Fetch-Dest/Mode/Site/User`, `Priority`) from Tier 1, matching what the Camoufox browser tiers present, and drop the extra `Cache-Control`/`Pragma` so plain HTTP requests no longer diverge from browser requests on header fingerprints (#190).

## [1.7.0] - 2026-09-28

### Added

- Add persistent, bounded SQLite scrape metrics and a local dashboard with live activity, readable history charts and hover details, optional loopback tokenless access, early request failures, request and failure details, and local JSON export (#178).
- Capture a selected page element in MCP and native browser screenshots (#175).
- Allow MCP extraction to render JavaScript pages and wait for visible content before selecting fields (#173).
- Add bounded full-page screenshots and visible-selector waits to browser screenshot requests and the MCP `screenshot` tool.
- Add an MCP `extract` tool for bounded, CSS-selected JSON records from known public URLs.

### Changed

- Bump all application and internal package versions to `1.7.0`, refresh compatible transitive dependencies, update the standard API runtime base to Debian 13, and update the web and docs images to nginx `1.31.6`. Retain Debian 12 for the baseline image's legacy kernel target.
- Align the local dashboard's typography, colors, and controls with the TRAWL landing page (#178).

### Fixed

- Reclaim a browser that disconnects during an active checkout at the next health check, and expose queue depth and checkout age in `/stats` for diagnosing pool contention.
- Keep tier attempt histories and MCP scrape metadata limited to status, duration and reason, excluding response bodies, headers and cookies.

## [1.6.5] - 2026-09-24

### Changed

- Bump all application and internal package versions to `1.6.5` and refresh all dependencies to their latest mutually compatible releases.
- Default the browser pool to one warm Camoufox instance for memory-efficient Prowlarr and ordinary scraper deployments; larger pools remain opt-in for concurrent browser solves (#164).
- Emit correlated request, tier, success, failure, and memory-pressure logs at the default `info` level. Add `LOG_LEVEL` controls, redact sensitive request metadata from correlated entries, and expose cgroup memory/OOM diagnostics on `/health` (#164).

## [1.6.4] - 2026-09-23

### Changed
- Bump all application and internal package versions to `1.6.4`.

### Fixed
- Trust the active local TRAWL MITM proxy CA only for requests explicitly routed back through that listener, fixing `/v1` and `/scrape` self-proxy failures without changing system trust or weakening TLS for other proxies (#160).

## [1.6.3] - 2026-09-22

### Changed
- Bump all application and internal package versions to `1.6.3`.
- Refresh compatible transitive dependencies and Redis to `8.10.2`; all direct package, browser, container, and CI dependencies are at their latest mutually compatible versions.

### Added
- Optional invalid-certificate loading: `ignoreCertificateErrors: true` on `POST /scrape` loads a page whose TLS certificate fails verification (expired, self-signed, issued for another host) instead of failing the fetch, and reports why verification failed in `ScrapeResult.certificateError`. Off by default and per request: Tier 1 retries only the failed TLS hop without replaying successful requests, Tiers 3 and 4 set it on the temporary context created for that one request, and the pooled contexts every other caller uses stay verified. Tier 2 is skipped for these requests - it replays its session inside the shared pool context, whose TLS policy cannot be changed per request - and is reported as `skipped` in `timings`. Because an unverified connection no longer proves whose page came back, an opted-in request also runs a crossed-landing guard: a scrape that ends on a host the requested URL is not part of is re-checked with a plain HTTP fetch over the same egress, and only when that probe stays on the requested host is the landing refused (`crossed-landing on <host>` in `timings`, the ladder moving to the next tier, and a terminal error naming the refused landing when no tier returns an uncrossed page). An inconclusive or equally off-host probe keeps the page, and the same off-host landing reached from two independent egresses is accepted as a browser-only redirect. The probe shares the request's remaining `maxTimeout` across every redirect and validates every hop against the configured outbound policy.
- Optional favicon collection: `favicons: true` on `POST /scrape` returns the page's icons in `ScrapeResult.favicons` (`url`, `contentType`, base64 `data`, or `error`). A page may declare several icons - size and device variants, `apple-touch-icon`, `mask-icon` - and the browser renders exactly one; this returns the whole declared set plus the apex `/favicon.ico`, resolved against `document.baseURI` and de-duplicated. Each is fetched with `fetch()` **in page context**, so the requests carry the origin's cookies and the session's challenge clearance rather than arriving as an unauthenticated stranger a bot wall answers 403. Off by default - without the flag nothing is resolved and no request is made. Icon count, streamed body bytes, metadata length, per-fetch time and total collection time are bounded and tunable via `FAVICON_*`, and the request's own remaining `maxTimeout` caps the last of them. An icon that could not be read comes back with its own `error` rather than vanishing, and collection runs after the response listeners are drained so these fetches never land in `networkLogs`, `capturedResponses`, `timings` or the MHTML archive.

### Fixed
- Preserve encoded Tier 1 response bodies so MITM clients do not attempt to decompress already-decoded content (#152).

## [1.6.2] - 2026-09-17

### Changed
- Bump all application and internal package versions to `1.6.2`.
- Refresh Biome, nginx, and uBlock Origin to their latest mutually compatible releases.

### Fixed
- Return terminal challenge HTML and its upstream status through the MITM proxy, allowing downstream clients to distinguish blocked targets from gateway failures while retaining `502 Bad Gateway` for infrastructure errors (#147).

## [1.6.1] - 2026-09-16

### Changed
- Bump all application and internal package versions to `1.6.1`.
- Publish rolling nightly images from the latest verified `dev` revision every day at 02:00 UTC instead of on stable `main` pushes, allow manual nightly dispatch, and cancel superseded nightly runs (#137).
- Stop publishing the optional `-fonts` release flavor automatically. Published images remain compact and use Linux fingerprints; deployments needing the complete Windows/macOS/Linux font pool can build with `CAMOUFOX_KEEP_SPOOFED_OS_FONTS=1`.

### Fixed
- Detect dynamic ALTCHA challenge pages beyond the former 4 KiB inspection window, classify only strong interstitial markers as walls, and keep post-verification settling within the request deadline (#140).
- Resolve destination hostnames through configured SOCKS5 proxies instead of the container's local DNS, preventing DNS leaks and restoring access when the local resolver blocks or poisons the target domain (#136).

## [1.6.0] - 2026-09-15

### Changed
- Bump all application and internal package versions to `1.6.0`.
- Refresh compatible runtime, browser, build, and container dependencies for the release.

### Added
- Add `SCRAPE_PROXY_SELECTION=failover|roundrobin|random` for Tier 3 and Tier 4 proxy pools. The default preserves sticky per-domain challenge sessions, while opt-in round-robin or random selection can spread proxy-backed scrape requests across healthy endpoints (#129).
- Add `SCRAPE_MIN_TIER=1|2|3|4` as a deployment-wide floor for `/scrape`, FlareSolverr `/v1`, MCP, and MITM scraper fallback requests. This lets operators bypass plain HTTP, cached sessions, or fresh direct browser solves when an earlier attempt would poison a target's fingerprint or bypass the intended proxy tier (#128).
- Optional MHTML archive: `mhtml: true` on `POST /scrape` returns a bounded `multipart/related` archive of successful HTML pages from browser tiers. The rendered document is followed by the safely readable stylesheets, scripts, images, and fonts observed during the normal page lifetime; omitted resources are reported inside the archive (#125).
- Optional `blockedEvidence` diagnostics for terminal `/scrape` failures, returning bounded challenge-wall HTML and an optional screenshot without changing the HTTP 500 failure semantics. Evidence covers all browser challenge detectors, stays within the request budget, and is omitted unless explicitly requested (#124).
- Publish a `-fonts` flavor of every release image (`:X.Y.Z-fonts`, `:latest-fonts`) with the complete spoofed Windows/macOS font bundles. Compact images now limit their runtime fingerprint pool to Linux when those bundles are absent, preventing rendered output and font probes from contradicting the advertised OS (#123).
- Pluggable session cache driver selectable via `SESSION_CACHE_DRIVER` (`redis` default, bounded `memory` for single-instance deployments). The minimal Compose variant uses memory by default; `MEMORY_SESSION_CACHE_MAX_ENTRIES` limits it with LRU eviction (#117).
- Local, provider-specific solving for embedded ALTCHA and Friendly Captcha v1/v2 proof-of-work widgets in browser tiers (#121).

### Fixed
- Remove stale content-encoding and representation metadata from browser-backed MITM proxy responses after Playwright has decoded their bodies, preventing clients such as .NET `HttpClient` from attempting a second decompression while preserving raw Tier 1 responses (#126).
- Detect DuckDuckGo anomaly challenge walls in Tier 1 and the MITM proxy, escalating them to browser tiers instead of returning challenge HTML as successful content (#119).

## [1.5.0] - 2026-09-04

### Changed
- Bump all application and internal package versions to `1.5.0`.
- Updated all direct and compatible transitive dependencies to their latest available releases, including Bun 1.4.0, Camoufox 152.0.4-beta.29, uBlock Origin 1.74.0, Biome 2.5.12, Elysia 1.4.30, Zod 4.5.4, and Patchright 1.62.3. Playwright Core remains on 1.60.0 for Camoufox compatibility, and the Nuxt app remains on TypeScript 5.9.3 for vue-tsc compatibility.
- Reorganized runtime configuration into concise subsystem namespaces. Console/network limits now use `DIAGNOSTICS_*`, redirect-chain limits use `REDIRECT_*`, response-body limits remain under `CAPTURE_*`, forward-proxy settings use `MITM_*`, and Redis session expiry is `REDIS_SESSION_TTL_SECONDS`. `BROWSER_MAX_CONTENT_PROCESSES` now makes the process cap explicit; the unused `CHROME_EXECUTABLE` entry was removed. These names replace the previous environment variables without compatibility aliases; the [configuration migration guide](apps/docs/deployment/configuration-migration.md) contains the complete mapping.
- An empty or unset `REDIS_URL` now disables the optional session cache without attempting a localhost connection or requiring a separate enable flag.
- Supplied Compose variants now explicitly pass every supported runtime tuning variable from `.env` into the container instead of silently ignoring screenshot, diagnostics, redirect, response-capture, and CAPTCHA settings.
- Renamed internal byte/character limits to `STREAM_THRESHOLD_BYTES` and `MCP_HTML_MAX_CHARS`, and namespaced the Camoufox font-retention build argument as `CAMOUFOX_KEEP_SPOOFED_OS_FONTS`.

### Added
- Expanded the optional MCP server with purpose-specific `read`, `scrape`, `screenshot`, and `inspect` tools. AI clients can now receive readability-extracted Markdown/text, native image content, richer scrape metadata, or bounded browser diagnostics without exposing cookies, sessions, request headers, proxy credentials, or captured API response bodies. The original `scrape_url` remains as a compatibility alias.
- Optional `MITM_ALWAYS_SCRAPE=true` mode skips the forward proxy's direct Tier 0 probe and routes ordinary HTTP requests immediately into the existing scraper ladder for sites where the probe itself triggers a temporary ban (#93). WebSocket relays remain direct; the mode is off by default and documented as unsuitable for general media/download traffic because it bypasses Tier 0 streaming.
- **DataDome support.** Detect Device Check, slider CAPTCHA and `t=bv` hard blocks from challenge markers and `x-dd-b`. Device Check uses a dedicated waiter and an optional headful Xvfb pool; the slider is reported as `datadome-captcha-required`. Enable startup-warmed capacity with `BROWSER_HEADFUL_POOL_SIZE=1` (off by default).
- **AWS WAF Challenge support.** Detect the documented `202` Challenge and `405` CAPTCHA responses from their `x-amzn-waf-action` header, with a conservative two-marker HTML fallback. Silent challenges use a dedicated browser waiter for the domain-matching `aws-waf-token`; interactive CAPTCHA is surfaced as `aws-waf-captcha-required` for a future solver.
- Optional response-body capture: `captureResponses` on `POST /scrape` takes URL patterns (a substring, or a glob when the pattern contains `*` or `?`) and returns the matching responses' bodies in `ScrapeResult.capturedResponses`, so a page that ships an empty shell and loads its content over a background request is still readable. `settleTimeout` holds the page open after load waiting for a match and `waitForSelector` ends that window early. Off by default - without patterns no listener is attached. Pattern count, body count, per-body bytes and total bytes are bounded and tunable via `CAPTURE_*`; a body over its budget comes back trimmed and flagged `truncated`, a binary or unknown content type comes back base64, and a body that cannot be read carries its own `error` rather than failing the scrape.
- Optional console, network and redirect-chain capture: `consoleLogs`, `networkLogs` and `redirectChain` on `POST /scrape` return the page's console messages, per-request resource timings, and the URLs the main document walked (`ScrapeResult.consoleLogs` / `networkLogs` / `redirectChain`), captured by the browser tiers (2-4). Each flag is independent and off by default - without it no listener is attached and nothing is buffered. Diagnostics use `DIAGNOSTICS_*` limits and redirect chains use independent `REDIRECT_*` limits; anything past a cap is dropped whole rather than truncated, and a capture failure leaves the field unset rather than failing the scrape.
- Optional viewport screenshot: `screenshot: true` on `POST /scrape` returns a base64 JPEG of the viewport in `ScrapeResult.screenshot`, captured by the browser tiers (2-4) immediately before the HTML read so image and markup describe the same moment. Off by default; a stock request attaches nothing and does no extra work. Settle wait, capture timeout, JPEG quality, and maximum image size are bounded and tunable via `SCREENSHOT_*`, and a capture failure leaves the field unset rather than failing the scrape.

### Fixed
- Gate every nightly, release, and baseline container publish on a successful clean `bun run verify`, preventing images from being pushed when CI fails. Update the Biome schema and web formatting for Biome 2.5.12.
- Add RFC 5280 Subject Key Identifiers to generated MITM roots and leaf certificates and a matching Authority Key Identifier to leaves, restoring compatibility with strict TLS clients such as Python 3.13 (#113). Existing roots missing SKI are re-signed once with the same CA key and identity fields; initialization is serialized across processes and invalid existing identifiers fail safely. Because migration changes the certificate fingerprint, existing MITM deployments should download and re-import the updated `ca.crt` into client trust stores.
- Recover the Redis-backed Tier 2 cache after a transient startup timeout without restarting TRAWL. Connection attempts are bounded by `REDIS_CONNECT_TIMEOUT_MS`, retry in the background after `REDIS_RETRY_DELAY_MS`, and stop cleanly during shutdown; setting the retry delay to `0` disables reconnects for intentionally cacheless deployments (#92).
- Correct Docker troubleshooting commands to use the actual `trawl` Compose service name, and distinguish Prowlarr's always-available FlareSolverr API on port 8191 from the opt-in forward proxy on port 8192 (#96).
- Wait for the bundled Redis service to pass a `PING` healthcheck before starting TRAWL, preventing a transient Compose startup race from disabling the Tier 2 session cache for the process lifetime (#90).
- Reap orphaned Camoufox processes in both API container variants by running Bun under Tini (#79).
- Preserve every upstream `Set-Cookie` field across direct, Tier 1, and browser-backed proxy responses, serializing each cookie as its own HTTP header instead of dropping or malformedly folding repeated values (#64).
- Treat an explicit request-level `proxy` as a strict routing guarantee: route HTTP(S) Tier 1 requests through it, skip direct Tier 1 for SOCKS, bypass the unproxied Tier 2 cache, prevent proxy-derived sessions from entering the shared domain cache, disable Firefox direct failover, and surface authentication, transport, protocol, and `Proxy-Status` failures as errors instead of successful content (#73).

## [1.4.2] - 2026-08-22

### Changed
- Bump all application and internal package versions to `1.4.2`.

### Fixed
- Detect and resolve DDoS-Guard JS interstitials without misclassifying them as Cloudflare challenges (#66).

## [1.4.1] - 2026-08-21

### Changed
- Bump all application and internal package versions to `1.4.1`.
- Update the container and development runtime to Bun 1.4.0, Biome to 2.5.10, Bun types to 1.4.0, Patchright to 1.62.1, Nuxt SEO to 5.3.14, and vue-tsc to 3.3.11.
- Update GeoLite2 City to 2026.08.19 after the previously pinned upstream release became unavailable.
- Keep Playwright Core on 1.60.0 for Camoufox compatibility and the Nuxt app on TypeScript 5.9.3 for vue-tsc compatibility; other workspaces use TypeScript 7.0.2.

### Fixed
- Remove the unused native TypeScript compiler from both production API images and fail image builds if a native `@typescript/typescript-*` artifact is present, eliminating its fixable HIGH runtime CVEs (#68).

## [1.4.0] - 2026-08-10

### Changed
- **Cold-start performance milestone:** TRAWL's complete first request, including browser launch, is now nearly **4x faster** in like-for-like Docker benchmarks. Redis validation and browser warmup now run concurrently, Tier 0 becomes available immediately, and browser capacity is published progressively. Warm-request timings vary with browser state, session caching, and challenge behavior and are not included in this cold-start comparison.
- Bump all application and internal package versions to `1.4.0`.
- Update Biome to 2.5.7, Memoirist to 1.2.2, Nuxt to 4.5.2, and Nuxt SEO to 5.3.11. TypeScript remains on 5.9.3 for the Nuxt app and Playwright remains on 1.60.0 for Camoufox compatibility.
- Update GitHub Actions to their current stable major releases and make the CI release gate read-only and reproducible.
- Pin the runtime to Bun 1.3.14, Camoufox v152.0.4-beta.28, GeoLite2 City 2026.08.07, and Redis 8.8.1, with SHA-256 verification for downloaded browser/runtime data assets.
- The remaining audit findings are confined to Nuxt/VitePress development and build-time dependency trees; no compatible upstream update is currently available for those transitive packages.

### Fixed
- Support explicit non-root Docker users by baking the pinned uBlock Origin addon into both API image variants and using a writable temporary home directory. Document CA volume ownership and read-only container requirements (#60).
- Reduce cold-start latency by warming Redis alongside the browser pool, publishing the first browser immediately, warming the remaining browsers concurrently, and accepting Tier 0 proxy traffic during warmup. Unavailable Redis now disables Tier 2 promptly instead of delaying the first request. Tier 0 also handles informational HTTP responses correctly and escalates authoritative `cf-mitigated: challenge` headers immediately.
- Keep browser-tier status, headers, content type, and raw body aligned with the latest main-frame navigation response across redirects, and prevent persistent Cloudflare challenges from being returned as successful rendered pages (#53).
- Translate Prowlarr's serialized `headers.contentType` metadata at the FlareSolverr `/v1` compatibility boundary and discard `contentLength`, allowing form POST requests to enter the scraper pipeline (#50).
- Bound Camoufox memory growth by counting every Tier 3/4 temporary context and rolling-replacing browsers at `BROWSER_RECYCLE_AFTER_CONTEXTS`, while keeping existing capacity available during warm-up. Replacement launches are serialized, cleanup is timeout-bounded, and failed launches retain the usable browser (#52).

## [1.3.1] - 2026-08-02

### Fixed
- Keep pooled browser contexts under `BrowserPool` ownership so repeat Tier 2 requests cannot reuse a context closed by a separate cache (#45).

### Changed
- Bump all application and internal package versions to `1.3.1`.

## [1.3.0] - 2026-08-02

### Added
- Detect and resolve Akamai Bot Manager behavioral interstitials across scraper tiers and the HTTP/HTTPS proxy (#33).
- Document supported upstream proxy formats, local Compose configuration, and residential proxy pools (#26).

### Fixed
- Reject non-object request bodies and missing, non-string, or blank `url` values with HTTP 400 before scraper-tier execution (#34).
- Recover stalled browser checkouts and bound browser close/launch operations so wedged Firefox processes cannot silently exhaust the pool (#36, #37, #48).
- Report HTTP 503 from `/health` whenever the browser pool has no live capacity.
- Pass authenticated proxy credentials to Firefox separately from the proxy server URL in Tier 3 and Tier 4 (#40).
- Return complete Tier 1 text responses instead of the 4 KiB challenge-detection preview (#46, #47).
- Record the correct architecture-specific Camoufox release metadata in API images.

### Changed
- Bump all application and internal package versions to `1.3.0`.
- Update workspace dependencies to their latest compatible releases. TypeScript remains on 5.9 for the Nuxt app until `vue-tsc` supports TypeScript 7.

## [1.2.0] - 2026-07-26

### Added
- **Tier 0 direct forward in the MITM proxy** (`apps/api/src/proxy/directForward.ts`): the proxy at `:8192` now forwards requests directly to upstream via raw TCP/TLS instead of spinning up a browser for every request. Pool is reserved for the requests that actually need CF bypass; Netflix/YouTube/banks/etc. flow at near-direct speed.
- **Smart adaptive streaming** (`apps/api/src/proxy/streaming.ts`): small JSON/HTML/text responses are buffered so the challenge detector can inspect them; video/audio/binary files (`.mp4`, `.mkv`, `.m3u8`, `.zip`, `.exe`, `.dmg`, etc.) are streamed straight through to the client. Default threshold: 8 MiB.
- **Per-hostname challenge cache** (`apps/api/src/proxy/challengeCache.ts`): the proxy remembers which hostnames recently returned Cloudflare challenges and sends repeat visits directly to the tiered solver for 5 minutes.
- **Persistent browser context cache**: solved sessions retain their browser fingerprint, cookies, cache, and storage across proxy requests, with bounded per-proxy reuse and cleanup.
- **General HTTP/HTTPS proxy support**: CONNECT tunneling, plain HTTP absolute-form requests, WebSocket upgrades, request bodies, redirects, authentication headers, cookies, and HTTP Range/206 responses are forwarded with their required semantics.
- **`proxySanitizeHeaders()`** (`packages/tiers/src/utils/sanitize.ts`): permissive header sanitizer for the transparent MITM proxy - passes `Authorization`, `Cookie`, `Range`, `User-Agent`, `Referer`, and custom API tokens through, strips only RFC 7230 hop-by-hop headers.
- **Raw bytes in `@trawl/tiers`**: `ScrapeResult` and tier results now expose `body?: Uint8Array`, `responseHeaders?: Record<string,string>`, and `contentType?: string` alongside the existing `html` field. The proxy uses these fields to preserve binary content without HTML normalization.
- **Tier 1 method handling fix**: `runTier1()` now forwards the request body for `PUT`, `PATCH`, `DELETE`, `QUERY` (was only `POST`).
- **Graceful proxy shutdown** (`shutdownMitmProxy()`): the API captures the proxy handle on startup and `lifecycle.ts` calls `shutdownMitmProxy()` on `SIGTERM`/`SIGINT` before the browser pool shutdown, so in-flight connections drain.
- **MITM proxy port + CA volume in docker-compose**: `8192:8192` port mapping, `MITM_PROXY_*` env vars, and a persistent `trawl_proxy_ca` volume so the CA survives container restarts.
- **Proxy tests**: header sanitization, response policy, adaptive streaming, challenge caching, direct HTTP forwarding, Range/206 handling, chunked responses, compressed challenge detection, and explicit media streaming.
- **Proxy documentation**: architecture, configuration, client setup, and CA installation guides for operating systems, browsers, Java/JDownloader, containers, and application-specific trust stores.

### Changed
- `packages/types/src/index.ts` - `ScrapeResult` extended additively with optional `body`, `responseHeaders`, and `contentType`; native `/scrape` consumers should tolerate these additional fields.
- `apps/api/src/proxy/server.ts` - `fetchRaw`/`reissue` replaced by `proxyRequest()` (Tier 0 with `scrape()` fallback) for both CONNECT-based HTTPS and plain HTTP traffic.
- `lifecycle.ts` - `registerLifecycleHandlers()` accepts an optional `{ onShutdown }` callback.
- `apps/api/src/index.ts` - captures the proxy handle on startup and wires it into `registerLifecycleHandlers`.
- All application and internal package versions bumped to `1.2.0`.

## [1.1.0] - 2026-07-22

### Added
- **Browser-backed MITM forward-proxy mode** (`MITM_PROXY_ENABLED`, off by default): HTTP(S) forward proxy that re-issues requests through the browser pool so clients like Prowlarr, Jackett, JDownloader, and changedetection.io can hit fingerprint-bound Cloudflare sites that the `/v1` cookie handoff cannot. The generated root CA is persisted, per-host certificates are minted in memory, and the root is downloadable at `GET /proxy-ca.crt`. New env: `MITM_PROXY_{ENABLED,PORT,HOST,CA_DIR,MAX_TIER,DEBUG}`.

### Changed
- `fetchRaw` rotates `proxyPool` on Cloudflare challenge (same `markBad → next()` pattern as Tier 3) instead of retrying on the same IP.
- Main MITM proxy listener supports a configurable bind address through `MITM_PROXY_HOST`.
- `ci.yml` runs on PRs targeting `dev` in addition to `main`.
- `publish.yml` inspects the actually-pushed tag from `docker/metadata-action` instead of re-deriving from `github.sha` (which previously mismatched the 7-char short SHA).
- `node-forge ^1.3.1` runtime dep for CA + per-host leaf cert generation.

## [1.0.1] - 2026-07-18

### Changed
- `packages/browser/src/pool.ts` - renamed Firefox prefs key from `prefs` (silently ignored by camoufox-js@0.11.1) to `firefox_user_prefs` (which camoufox-js maps to Playwright's `firefoxUserPrefs`). The prefs are now actually applied.
- `packages/browser/src/pool.ts` - added the safe-only subset of Firefox prefs: telemetry off (`datareporting.*`, `toolkit.telemetry.*`, `app.crashreporter`, `breakpad.*`), dead UI features off (`extensions.screenshots.*`, `browser.sessionstore.max_tabs_undo`), dead network services off (`browser.safebrowsing.*`, `extensions.update.*`, `browser.fixup.alternate.*`, `app.normandy.*`, `app.shield.*`, `network.connectivity-service.*`, `network.captive-portal-service.*`, `network.prefetch-next`, `beacon.enabled`), `security.OCSP.enabled: 0`, and tightened network timeouts (`tls-handshake-timeout: 30`, `connection-timeout: 60`, `response.timeout: 120`). None of these touch the JS/CSS fingerprint surface.
- `apps/api/Dockerfile` - stage-3 prune of apt cache + `/usr/share/{locale,doc,man}` (image-size win, runtime-neutral).
- `apps/api/Dockerfile` - added 9 Bun runtime ENV flags (`BUN_DISABLE_CJS=1`, `BUN_DEBUG=0`, `BUN_DISABLE_SOURCEMAPS=1`, `BUN_HTTP_KEEPALIVE=0`, `BUN_AGENT_DISABLE=1`, `BUN_INSPECT=0`, `BUN_LOCKFILE_MIGRATION=false`, `MIMALLOC_PURGE_DELAY=0`, `NODE_NO_WARNINGS=1`). All verified runtime-neutral in smoke tests.
- `packages/browser/package.json` - moved `patchright` + `playwright-core` from `dependencies` to `devDependencies` (build hygiene; camoufox-js bundles both transitively at runtime).
- All packages bumped to `1.0.1`.

### Added
- `scripts/bench-targets.sh`, `scripts/bench-success-rate.sh`, `scripts/bench-compare.sh` - observability harnesses for measuring CF challenge latency + bypass success rate.
## [1.0.0] - 2026-07-10

### Changed
- Shared types (`BrowserHandle`, `BrowserFingerprint`, `SupportedMethod`) centralized instead of
  being duplicated per-package
- `packages/tiers` split into `tiers/` and `utils/`, deduplicating cookie and network-failure
  helpers; `apps/api`'s entrypoint split into `config`, `deps`, and `routes`, adding a proper
  root status route
- Evaluated switching the cache backend to [Dragonfly](https://www.dragonflydb.io/) and reverted:
  benchmarking showed Dragonfly only wins throughput when load is spread across multiple
  connections, but `packages/browser`'s `SessionCache` holds a single shared `RedisClient`
  connection for the process lifetime - so at TRAWL's actual access pattern, plain Redis is
  faster at every scale tested, regardless of `BROWSER_POOL_SIZE`. Docker Compose configs
  (`docker-compose.yml`, `.full.yml`, `.prod.yml`) now pin `redis:8.8-alpine`; the `redis`
  service name and `REDIS_URL` env var are unchanged from before the Dragonfly experiment.

### Added
- Landing page shows a live GitHub star count

## [0.7.0] - 2026-07-08

### Added
- Audio STT fallback for the hCaptcha solver

### Fixed
- JS-only challenge pages that only look like plain HTML now correctly escalate from Tier 1 to
  the browser tiers (#22, #23)

## [0.6.0] - 2026-07-08

### Added
- `BROWSER_RECYCLE_AFTER_CONTEXTS` env var (default `8`, set `0` to disable) bounds long-running
  browser process growth by recycling the pooled Camoufox/Firefox instance after a configurable
  number of Tier 3/Tier 4 temporary context creations
- `BROWSER_CONTENT_PROCESSES` env var (default `2`) caps Firefox content processes per pooled
  browser via the `dom.ipc.processCount` Firefox pref. Firefox's default of 8 lets thread count
  climb when Tier 3/Tier 4 churn disposable contexts (see #13). The cap bounds the leak at the
  source without needing to restart the browser.
- Browser fingerprints now randomize OS/screen/window per instance and match the HTTP
  `User-Agent` to the emulated platform

### Changed
- `BROWSER_RECYCLE_AFTER_CONTEXTS` no longer recycles preemptively after every N temporary
  contexts. The pool now recycles only when Tier 3 or Tier 4 returns a `blocked` / `needs-js`
  outcome, preserving cookies, `cf_clearance`, and warm fingerprint state across successful
  solves. This eliminates the HTTP-429 storm observed in single-browser setups where the
  previous "recycle every N uses" logic left the only browser `restarting=true` for ~13s during
  every recycle window (#17, thanks @CoolDotty)
- Tier detection now recognizes more block/error page variants; Tier 4 gains full captcha
  parity, with proxy/timing info surfaced in responses (#19, thanks @edasque)

### Fixed
- Missing `curl` in the API runtime image broke healthchecks (#20, #21)
- Missing GeoLite2 mmdb caused a GeoIP startup crash on boot; now baked into the image (#20, #21)

## [0.5.0] - 2026-07-06

### Added
- Native `method` + `body` support across all four scraper tiers - the
  `FlareSolverrRequest.cmd=request.post` body is now actually delivered upstream instead of
  being silently dropped (thanks @whoshoe for the original POST support)
- `ScrapeRequest.method` accepts the full standard verb set: `GET`, `POST`, `PUT`, `PATCH`,
  `DELETE`, `HEAD`, `OPTIONS`, `TRACE`, `QUERY` (RFC 9341). `CONNECT` is intentionally excluded
  (tunneling verb, inappropriate for a proxy)
- POST / `*` request bodies are forwarded **uncapped** - operators who want a byte ceiling
  should impose it at their ingress / fronting proxy
- Body-bearing requests require a `Content-Type` header; the tier functions no longer
  auto-inject `application/x-www-form-urlencoded`, which previously mislabelled JSON / XML
  bodies
- `ScrapeRequest` field renamed from `postData` → `body` for REST-idiomatic naming.
  (`FlareSolverrRequest.postData` is unchanged because it's the upstream wire contract.)
- Native Imperva/Incapsula WAF challenge detection and solving in Tier 3 and Tier 4
- Proxy rotator reworked into a sticky, failure-aware pool with per-request override support
- `PORT_API` env var renamed to `PORT` and made properly configurable (#9, #10)

### Security
- Reserved-name header denylist prevents callers from spoofing `cf_clearance` cookies,
  overriding the per-tier `User-Agent`, or rewriting routing signals (`X-Forwarded-For`, `Host`)
  during a POST bypass flow

### Fixed
- `/v1` now accepts Prowlarr's Cardigann `FlareSolverrProxy` object shape
  (`{url, username, password}`) for the per-request `proxy` field, instead of crashing with
  `proxy.server: expected string, got object` when Prowlarr sends it through (#12, #15). The
  boundary normalises both the object form and a plain URL string into a single URL string
  before the orchestrator forwards it to Playwright/Camoufox. Credentials are URL-encoded so
  embedded `@`/`:` characters survive the round-trip.

### Limitations
- The Playwright `page.route(url, ...)` interceptor only handles the first top-frame GET to that
  exact URL. Server redirects to a different URL, XHR sub-resources, and chained `POST→POST`
  form flows do not have the `postData` override applied
- No idempotency-key support; transient network failures and pool churn can re-fire a POST
  (separate ticket)

### Tests
- `packages/tiers/tests/sanitize.test.ts` - header sanitiser, method allowlist, postData size
  cap, Content-Type enforcement
- `packages/tiers/tests/runTier1Post.test.ts` - tier1 GET/POST round-trip and User-Agent
  non-override
- Run via `bun --cwd packages/tiers test`

## [0.4.0] - 2026-07-01

### Added
- `:baseline` Docker image variant for pre-AVX2 CPUs and older kernels, published to its own
  GHCR tag - confirmed working on a Synology DS920+ (DSM 7.3.2, kernel 4.4.302), see #1

### Fixed
- Docker healthchecks failing, root-caused to `wget` vs. the runtime image; switched to a
  `curl`-based healthcheck with a proper timeout and start period (#3, #4)
- Startup crash loop (`EISDIR`, missing `memoirist`/`camoufox-js`) fixed by switching
  `bun install` to `--linker=hoisted` (#1, #6)
- `/health` now correctly returns 503 while the browser pool is still initializing

## [0.3.0] - 2026-06-30

### Added
- Configurable browser pool concurrency limiter to guard against OOM under burst load
- `BROWSER_ACQUIRE_TIMEOUT_MS` env var, default 15s

### Changed
- A saturated browser pool now returns HTTP 429 instead of a raw 500
- Default `BROWSER_POOL_SIZE` raised to 3

## [0.2.0] - 2026-06-26

### Added
- Custom `headers` field on `ScrapeRequest`, forwarded through Tier 1-4 via URL-scoped route
  interception and exposed on `/v1` and `/scrape` with CORS support
- `cmd` is now optional on `/v1`, defaulting to `request.get`

### Changed
- Multi-arch Docker publish now runs on native arm64 runners with a two-phase per-digest build
  and manifest merge

## [0.1.0] - 2026-06-26

### Added
- Initial release with 4-tier execution engine
- Native captcha solving for Cloudflare Turnstile, reCAPTCHA v2 (audio STT), hCaptcha (audio
  bypass), and GeeTest v3 slider
- Persistent browser pool with real Camoufox Firefox
- Session caching via Redis
- FlareSolverr v2-compatible `/v1` endpoint
- WebSocket live scrape streaming at `/scrape/live`
- Self-healing browser pool with automatic restart on crash
- Sticky domain routing to maximize session cache hits
- Nuxt 4 landing page with live stats
- VitePress documentation site
- Docker Compose deployment with amd64/arm64 platform targeting
