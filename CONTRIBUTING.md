# Contributing to TRAWL

Thanks for your interest in contributing! TRAWL is a self-hosted web scraping engine released under [AGPL-3.0](LICENSE). By submitting a contribution, you agree to license your work under the same terms.

## Code of Conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). Be respectful, assume good faith, and focus on the technical merits.

## Reporting bugs & requesting features

Please use the GitHub issue templates - they ensure we have the context we need:

- **Bug reports:** [`.github/ISSUE_TEMPLATE/bug_report.md`](.github/ISSUE_TEMPLATE/bug_report.md)
- **Feature requests:** [`.github/ISSUE_TEMPLATE/feature_request.md`](.github/ISSUE_TEMPLATE/feature_request.md)

For security issues, **do not open a public issue** - see [SECURITY.md](SECURITY.md).

## Development setup

Requirements depend on the workspace:

- **API and shared packages:** Bun 1.5.0 is the runtime and package manager.
- **Web and docs:** Node.js 26.14.0 runs the Nuxt and VitePress build tools; Bun installs dependencies.
- **Integration tests:** Docker provides Redis and the Linux browser environment.
- **Native preview:** Rust and Go build the standalone runtime; Tauri additionally needs the platform's WebView development libraries. See [native development](packages/runtime/README.md) and [desktop setup](apps/desktop/README.md).

The scraper service runs on Bun. Its Docker runtime does not require Node.js.

The browser workspace uses the official `camoufox` 0.5.9 launcher and Camoufox
159.0-beta.43. Playwright Core stays at 1.62.1 because the launcher requires
`<1.63`. The browser includes the eMudhra OneCRL revocations; the API images initialize
those revocations before pooled use. A scoped Playwright patch preserves in-flight
requests Firefox reports before navigation commits. Docker uses Camoufox's bundled
uBlock Origin and its packaged filter settings, including disabled filter auto-updates.
Docker also bundles the launcher's GeoIP data, fingerprint model and fontconfig,
then seeds its writable cache at startup. The browser bundle can stay read-only;
`/tmp` (or the configured user cache) must remain writable. A small Bun patch
adds `CAMOUFOX_GEOIP_AUTO_UPDATE=0`, set by both images so browser restarts keep
using the bundled data without requiring a network refresh. Managed installations
also use their verified bundled GeoIP snapshot; repairs and application/runtime
updates supply the pinned data instead of fetching it during browser startup.
The patch also forwards content-process preferences to the launcher's temporary
GPU probe without changing which rendering settings identify a cached GPU reading.
It marks a failed probe close as `CamoufoxGpuCleanupError` so startup cannot retry
while that browser may still be running.
Docker and managed native installations use only the official `camoufox` launcher.
`packages/browser/browser-catalog.json` owns the recommended version, platform
assets, sizes, digests and verified security resources. Both Docker image variants
and the native browser manager read it. Keep historical builds selectable for
rollback; adding a build requires a verified artifact and target smoke checks.
Web and desktop workspaces keep TypeScript 6.0.3 because vue-tsc
needs its JavaScript compiler API. Other workspace typechecks use Bun 1.5's built-in
TypeScript 7.1 checker. Existing TypeScript build dependencies are unchanged.

Scoped root overrides keep VitePress 1.6.4 on patched Vite 6, Archiver 8 on
Readdir Glob 4, and Node Pre Gyp 2.0.3 on Tar 8. The Node Pre Gyp patch migrates
its archive calls to Tar 8's async API and preserves local file URL handling.
These are build tools and require the documented Node 26/Bun 1.5.0 toolchain;
the published SDK/CLI runtime requirements are unchanged. Remove the scoped
rules and patch when upstream declares compatible fixed dependencies.

Docker builds the native PoW solver with Rust 1.100.1 and checks its protocol vectors
and runtime ABI. It builds the offline WAF worker with Go 1.27.4. Rod requires `got/lib/lcs`,
removed in `got` 0.43.0, and the constructor API removed in `fetchup` 0.4.0; keep
`got` at 0.42.4 and `fetchup` at 0.3.0. The module retains Go 1.26 as its minimum
language version.

Native dependency maintenance also covers the four Cargo lockfiles and Android's
Gradle dependencies. Tauri API/CLI and Rust runtime use the 2.13 line; its
Linux integration uses GTK 0.19. Keep these bindings aligned when upgrading. The current native toolchain is Rust 1.100.0. Reqwest 0.13
keeps the bundled Mozilla root certificates through an explicit client builder;
it does not switch API, update or DNS requests to platform certificate trust.
JNI 0.22 callbacks borrow their environment explicitly and retain global Java
references behind `Arc` while background calls are pending.

Android uses Kotlin 2.4.21, Gradle 9.7.0 and AGP 9.3.1. Keep the Tauri 2 legacy
DSL opt-outs until its Android template supports the replacement DSL. Newer
AGP 9.5.2 and Gradle 9.9.2 are outside Kotlin 2.4.21's fully supported range;
see the [Kotlin compatibility matrix](https://kotlinlang.org/docs/gradle-configure-project.html).
The Android Jackson BOM aligns the mapper and Tauri's JSON-org module on the
latest 2.x line. Tauri's `Invoke` constructor exposes the `com.fasterxml.jackson`
mapper type; Jackson 3 uses a different package and is not a drop-in replacement.

```bash
git clone https://github.com/germondai/trawl.git
cd trawl
bun install
cp .env.example .env
```

Keep optional dependencies enabled when installing: `TIER1_TRANSPORT=wreq` needs
the platform-specific node-wreq binding. The default Bun transport does not load it.

### Running the apps

```bash
bun run dev:api     # Elysia API on :8191
bun run dev:web     # Nuxt 4 landing page
bun run dev:docs    # VitePress docs site
```

Redis is the default session cache. Start it with `docker compose up -d redis`, or use
`SESSION_CACHE_DRIVER=memory` for a process-local cache.

### Linting & formatting

Bun 1.5 formats source outside Vue with `bun fmt` and lints JavaScript/TypeScript with `bun lint`.
Biome remains for Vue, HTML, CSS and JSON lint coverage, which the native Bun linter
does not replace. Vue formatting also stays on Biome: Bun 1.5 removes required statement
separators from inline event handlers. A template compilation regression test guards this
boundary. Markdown, YAML and native TOML files retain their current formatting.

```bash
bun run check       # read-only Bun format and lint checks, plus remaining Biome lint
bun run format      # format with Bun; use Biome for Vue templates
bun run lint        # lint JavaScript/TypeScript with Bun and other source with Biome
bun run fix         # apply formatting and safe lint fixes
bun run typecheck   # typecheck TypeScript workspaces, including browser/tier tests
bun run build       # build SDK, CLI, desktop frontend, web and docs
bun run verify      # full release gate: check, types, tests, and builds
```

`bun run check` keeps its existing style/lint role. To invoke Bun's built-in type
checker directly, use `bun check --no-script -p apps/api`; the root `check` script
otherwise takes precedence. `bun run typecheck` checks workspaces sequentially and
retains Nuxt's component typechecks. Import ordering is preserved during formatting.

PR checks are selected by `scripts/ci-scope.py` from the complete merge-base diff,
including deleted files and both sides of moves. Formatting always runs. Engine
changes run shared-package typechecks/tests, packed SDK/CLI checks and one Linux
headless runtime smoke check; they do not build Nuxt applications or Tauri.
Website and documentation changes build only their respective applications.
Desktop frontend changes run its typecheck, tests and frontend build without
compiling Tauri. Shared client/configuration/type contracts also check the desktop
frontend because it consumes them.

Runtime/launcher/platform changes and the browser catalog/security resources use
all five headless targets. Tauri builds,
app sealing and native lifecycle tests run only for native desktop inputs, such
as `src-tauri`, desktop scripts/assets and its package manifest, plus the shared
locale/shortcut JSON files embedded by Rust. Global dependency or build
configuration changes, unknown inputs, workflow changes and manual or
release verification retain the full gate. The shared lockfile is deliberately
conservative: it can change application dependencies even when the edited source
is elsewhere. Workspace typechecks remain sequential to bound memory use.

Use the corresponding scoped checks locally; run `bun run verify` before a
release. `Native distributions` can be dispatched manually for the complete
platform matrix, including installers. Enable its `checks_only` input to verify
a branch without packaging release archives or installers. Release PRs from this
repository's `dev` to `main` also retain their verified runtime archives and
installers for publication; ordinary PRs do not package distributions. Local commands are
`bun run build:native` and `bun run dev:desktop`; they do not publish anything. Check disk and memory
before native builds and keep `CARGO_BUILD_JOBS=2` on shared development machines.
The SDK and CLI use the `@trawltools` npm scope. Native distributions are attached
to the matching GitHub Release. Publishing either requires maintainer approval.

If an upstream GeoIP snapshot is removed, retain the exact verified bytes in a
prepared build-resource release before changing the pinned URL. The manual
`bootstrap_geoip_resource` input completes that prepared resource on a GitHub
runner, checks its size and SHA-256, and leaves the latest application release
unchanged. This mode does not build applications or receive signing keys.

### Browser integration tests

Terminal response tests cover HTTP 200 denial pages, upstream Cloudflare errors,
normal content and resolving challenges through both `/scrape` and `/v1`, directly
and through an explicit proxy. They use local fixtures and are included in the
browser smoke runner:

```bash
TRAWL_TERMINAL_RESPONSE_TESTS=1 CAMOUFOX_EXECUTABLE_PATH=/path/to/camoufox/camoufox bun test apps/api/src/terminalResponses.integration.test.ts
```


Meta refresh integration tests use a real Camoufox browser with local HTTP fixtures,
including a simulated cross-host challenge. They are skipped in the default test suite.
Install the compatible browser version pinned in `apps/api/Dockerfile` (currently
159.0-beta.43), then run:

```bash
TRAWL_BROWSER_TESTS=1 CAMOUFOX_EXECUTABLE_PATH=/path/to/camoufox/camoufox bun test packages/browser/tests/metaRefresh.integration.test.ts
```

`CAMOUFOX_EXECUTABLE_PATH` points to the extracted browser executable. Docker sets
it automatically. Without it, the official launcher uses its managed installation.
For the Linux security check, also set `CAMOUFOX_INSTALL_DIR` to the bundle directory
and apply the same startup patch used by the images to a fresh extracted bundle:

```bash
python3 packages/browser/security/prepare-onecrl.py "$CAMOUFOX_INSTALL_DIR"
bun packages/browser/security/check-onecrl.ts
```

The patch checks the pinned manifest hash and rejects an unexpected or already
patched bundle. It schedules the bundled import before the first window
opens, because pooled browsers have no page until a request arrives. The check requires a real Linux browser and verifies the six
eMudhra revocations in a fresh profile with external connections blocked. Both
API Dockerfiles run this check without network access before completing the image.

Cached proxy-session integration tests cover `/scrape` and `/v1`, original proxy/cookie identity,
external solver proxy propagation, context cleanup on deadline and the direct-session fast path.
They use owned HTTP and provider fixtures without paid requests:

```bash
TRAWL_PROXY_SESSION_TESTS=1 CAMOUFOX_EXECUTABLE_PATH=/path/to/camoufox/camoufox bun test apps/api/src/proxySessions.integration.test.ts
```

Turnstile lifecycle tests use owned widgets to check consumed tokens, removal without
a solution, cancellation, and both API routes in cached and fresh browser sessions:

```bash
TRAWL_TURNSTILE_TESTS=1 CAMOUFOX_EXECUTABLE_PATH=/path/to/camoufox/camoufox bun test apps/api/src/turnstile.integration.test.ts
```

Cloudflare fallback tests use owned challenge pages and two local HTTP proxies. They cover
both API routes, persistent clearance, a stalled recovery navigation and context cleanup:

```bash
TRAWL_CLOUDFLARE_FALLBACK_TESTS=1 CAMOUFOX_EXECUTABLE_PATH=/path/to/camoufox/camoufox bun test apps/api/src/cloudflareFallback.integration.test.ts
```

Shumei browser tests cover SDK acceptance/rejection, puzzle replacement, cancellation,
image limits and both API routes with direct and proxied browser requests:

```bash
TRAWL_SHUMEI_TESTS=1 CAMOUFOX_EXECUTABLE_PATH=/path/to/camoufox/camoufox bun test apps/api/src/shumei.integration.test.ts
```

DataDome browser tests use a local audio widget and an independent answer check, plus
both API routes with ordinary content, persistent CAPTCHA walls and hard blocks:

```bash
TRAWL_DATADOME_TESTS=1 CAMOUFOX_EXECUTABLE_PATH=/path/to/camoufox/camoufox bun test apps/api/src/datadome.integration.test.ts
```

The fixture injects transcription and audio bytes; it does not measure live STT or
DataDome acceptance. No fixture requests reach external services.

Baxia tests use a local NC slider with independent server verification through both
API routes. They cover fresh and cached sessions, rejected or missing widgets,
and the embedded CAPTCHA opt-out:

```bash
TRAWL_BAXIA_TESTS=1 CAMOUFOX_EXECUTABLE_PATH=/path/to/camoufox/camoufox bun test apps/api/src/baxia.integration.test.ts
```

Raw text browser integration tests use owned HTTP fixtures and a local forward proxy:

```bash
TRAWL_RAW_TEXT_TESTS=1 CAMOUFOX_EXECUTABLE_PATH=/path/to/camoufox/camoufox bun test packages/browser/tests/rawText.integration.test.ts
```

They check TXT, JSON, XML, charset-less HTML fragments, whitespace, empty files and
declared charsets in browser tiers, plus rejection of empty HTML and HTTP blocks.

Firefox preference integration tests cover both headless and virtual-display pools:

```bash
TRAWL_USER_PREFS_TESTS=1 CAMOUFOX_EXECUTABLE_PATH=/path/to/camoufox/camoufox bun test packages/browser/tests/userPrefs.integration.test.ts
```

They use owned HTTP fixtures and local DNS mapping to check JavaScript preferences
and `.onion` blocking without requiring access to Tor.

Browser pool resource integration tests exercise the actual `/scrape` and `/v1`
HTTP routes, queue deadlines, recycling and crash recovery. Run in a Linux
container with a 1 GiB memory/swap limit and the installed Camoufox runtime:

```bash
TRAWL_POOL_RESOURCE_TESTS=1 BROWSER_BLOCK_ADS=false BROWSER_HARDWARE_CONCURRENCY=4 SESSION_CACHE_DRIVER=memory METRICS_DB_PATH=:memory: bun test apps/api/src/poolResources.integration.test.ts
```

The fixtures simulate a challenge page; they do not establish live CAPTCHA
success rates. Heavy browser workloads may require a larger memory limit.

PRs run formatting and the affected typechecks, tests, builds and package checks.
Branch pushes do not repeat CI. Reusable release and nightly verification still
run `bun run verify`. Full browser checks run once in the release pipeline,
including resource tests, on the built standard AMD64 image with Bun and wreq.
Both standard and baseline images are built once for AMD64 and ARM64, then checked
with non-root/read-only startup and `/v1` fixtures. Only their tested digests are
promoted to versioned and rolling tags after every build and check succeeds.
Baseline-only publishing uses the same pipeline and tests its AMD64 image instead.

Nightly builds test the built standard AMD64 image; scheduled runs skip an unchanged
dev commit when a published nightly or stable image already contains both platform
revisions. Existing images are retagged by digest; manual runs can rebuild them.
Run CI manually with `resource_tests` enabled for the full browser suite, or use
`TRAWL_POOL_RESOURCE_TESTS=1 bash scripts/browser-checks.sh trawl-smoke` with an
already built image. Resource tests run once, with a 1 GiB memory/swap limit;
session, shutdown, terminal-response and readiness suites use 2 GiB.

External CAPTCHA integration tests use owned widgets, a local provider API fixture
and real Camoufox. They never submit a paid task:

```bash
TRAWL_EXTERNAL_CAPTCHA_TESTS=1 BROWSER_BLOCK_ADS=false BROWSER_HARDWARE_CONCURRENCY=4 SESSION_CACHE_DRIVER=memory METRICS_DB_PATH=:memory: bun test apps/api/src/externalCaptcha.integration.test.ts apps/api/src/externalCaptchaProfiles.integration.test.ts
```

These tests cover native and Prowlarr routes, reCAPTCHA without an anchor iframe,
page callbacks, custom Turnstile response fields, callback-only widgets, task
limits, CSP failure, structured answers, screenshot tasks, grid/coordinate clicks
and site-scoped cookie delivery. The target fixture independently checks answers.
They do not establish live 2Captcha success rates.

### Docker browser smoke tests

CI builds the standard runtime and exercises owned HTTP fixtures with a 1 GiB
container limit, or 2 GiB for session, shutdown, terminal-response and readiness
suites. Readiness tests wait until the bundled ad blocker blocks an owned ad fixture
and allows its control script before measuring page readiness. These tests cover delayed JavaScript content, readiness
with ongoing traffic, raw text, redirects, and native/FlareSolverr sessions. They
do not contact CAPTCHA providers or establish live bypass success rates.

```bash
docker build -f apps/api/Dockerfile -t trawl-smoke .
bash scripts/browser-smoke.sh trawl-smoke
```

Pages that load their desired content asynchronously should set
`contentWaitForSelector`; response capture has its own settle window. With an
explicit content selector, ongoing analytics or streaming requests do not need
to finish before returning content. Without one, browser tiers retain their
default settling behavior within the request deadline.

## Project layout

This is a Bun monorepo with workspaces:

```
apps/
  api/      Elysia API (the scraper service)
  web/      Nuxt 4 landing page
  docs/     VitePress documentation
packages/
  browser/  Camoufox Firefox pool
  tiers/    Tier 1-4 execution engine
  types/    Shared TypeScript types
  client/   Portable npm client for the native HTTP API
```

Apps are independently deployable; `packages/*` are imported via the workspace protocol (e.g. `workspace:*`).

The client has its own release version. `packages/types/src/api.ts` holds public HTTP
contracts; the existing types entry point also exports internal server types. Client
builds bundle the public declarations, so published consumers do not need a private
workspace package. Run `bun --cwd packages/client build` and
`bun --cwd packages/client lint:package` before preparing an npm tarball. Client changes
do not require changing the scraper service version. npm publication requires a separate
maintainer-approved release.

`bun scripts/check-client-package.ts` installs the built tarball outside the monorepo
and checks its declarations, Node/Bun/Deno imports, CommonJS exports and browser bundle.
It requires Node.js, Bun and Deno on `PATH`; CI runs it after the normal verification gate.

## Commit conventions

We use [Conventional Commits](https://www.conventionalcommits.org/). Recent examples:

```
ci(publish): build images for linux/amd64, linux/arm64, linux/arm/v7
chore: add .gitignore files for api, docs, web, and browser packages
fix(browser): restore pool after worker crash
```

The `type` is one of `feat`, `fix`, `chore`, `docs`, `ci`, `refactor`, `test`, `perf`. Keep the subject under 72 chars and in the imperative mood.

## Pull request process

1. **Open an issue first** for non-trivial changes. A two-paragraph problem statement is enough.
2. **Branch from `main`.** Use a descriptive name (`feat/captcha-hcaptcha`, `fix/redis-reconnect`).
3. **Run the affected checks before pushing.** Formatting, relevant types/tests and affected builds must pass. Run `bun run verify` for release preparation and global build/dependency changes.
4. **Update `CHANGELOG.md`** under `## [Unreleased]` for any user-visible change.
5. **Fill out the PR template** - the checklist catches the easy-to-miss items.
6. **Keep PRs focused.** One feature or fix per PR; large refactors should be split.

## Adding a new tier or solver

TRAWL's design centers on a 4-tier escalation ladder (HTTP → cached session → fresh CF solve → residential proxy). If your contribution introduces a new tier or a new solver:

- Put tier logic in `packages/tiers/`.
- Put browser/solver adapters in `packages/browser/`.
- Update the tier diagram in `README.md`.
- Add an entry to `CHANGELOG.md`.

## License

TRAWL is licensed under **AGPL-3.0**. By submitting a pull request, you affirm that your contribution is your own work and you agree to license it under AGPL-3.0. AGPL is more restrictive than MIT/Apache - if your employer might claim ownership of your work, get explicit approval first.
