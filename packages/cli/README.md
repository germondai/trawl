# TRAWL CLI (unreleased)

The installed `trawl` command uses Node.js 22+. The bundled JavaScript can also be run explicitly with Bun or Deno 2.

The CLI uses the native TRAWL API and manages an optional local server. The package is prepared as `@trawltools/cli`. Its npm installation does not download or install a local runtime.

Run `trawl install` to download and verify the runtime for your platform and install the recommended browser. The command prompts before downloading each component. Use `--yes` for unattended setup and `--start` to also start the server in the background. Automatic setup requires a matching runtime archive on the latest stable GitHub release. Local bundles can be installed with `trawl runtime install --from`.

Terminal results use readable labels and installation steps with a known total show a progress bar. Server startup shows how long it has been waiting. Use `--format json` for structured results and errors. Redirecting stdout retains JSON for ordinary results. `trawl serve --format json` streams one JSON log entry per line.

`trawl update` replaces the local runtime. `trawl uninstall` removes it. Both keep browsers, settings, and user data. Use your package manager to update or remove the CLI itself.

To test local tarballs before publication, install both in the same project:

```sh
npm install ./trawltools-client-1.0.0.tgz ./trawltools-cli-1.0.0.tgz
npm exec -- trawl --help
```

From the checkout:

```sh
bun install --frozen-lockfile
bun --cwd packages/client build
bun --cwd packages/cli build
node packages/cli/dist/index.mjs --help
```

## How the pieces fit

```mermaid
flowchart LR
  CLI[CLI commands] --> SDK[Typed TypeScript SDK]
  App[Desktop / Android UI] --> API[TRAWL instance API]
  SDK --> API
  API --> HTTP[HTTP engine]
  API --> Browser[Camoufox / Android WebView]
  CLI --> Manager[Local runtime manager]
  Manager --> Local[Local instance process]
```

The CLI is command → result, suitable for terminals, shell scripts and automation. It currently has no interactive wizard, TUI or graphical window. Use the desktop/mobile app for graphical management. The SDK shares request/response TypeScript definitions and checks response shapes at runtime. CLI argument parsing and server validation also exist, but arbitrary `--options` JSON is not fully schema-validated by the CLI; TypeScript types alone do not validate external JSON.

With an existing installation, `trawl health` checks the selected API, `trawl read URL` returns readable content, and `trawl server status` checks the locally managed process. `--server` selects a server by its saved name or an absolute HTTP(S) URL for that invocation; `--home` chooses an isolated local instance/configuration. Remote API commands do not install a browser or start a server on the remote host.

## Existing server

Save a named server and optionally select it as the default:

```sh
trawl server add production --url https://trawl.example.com
trawl server list
trawl server use production
trawl health
trawl health --server local
trawl server use local
trawl server remove production
```

Names are case-insensitive and use letters, numbers, hyphens or underscores. The built-in `local` (also `localhost`) detects the local managed server, falling back to `http://localhost:8191`. CLI server profiles and the saved default are stored per `--home`. Removing the selected server restores the local default. `server start`, `stop`, `restart`, `status` and `logs` always manage the local process.

API commands choose the server in this order: `--server`, `TRAWL_SERVER`, the saved default, then the built-in local instance. `TRAWL_SERVER` accepts a name or an absolute URL. Set `TRAWL_API_KEY` for the selected API when it requires authentication; saved server addresses do not store credentials.

```sh
export TRAWL_SERVER=http://localhost:8191
# Optional; keep credentials on the server side.
export TRAWL_API_KEY=your-api-token
trawl health
trawl scrape https://example.com --format html
trawl read https://example.com --format markdown
trawl extract https://example.com --options ./extract.json
trawl screenshot https://example.com --output page.jpg
trawl inspect https://example.com --output diagnostics.json
trawl metrics --minutes 60
```

Request options match the SDK. For example, `extract.json`:

```json
{"fields":{"title":{"selector":"h1"}}}
```

Use `--options -` for JSON on stdin. Target JSON bodies are serialized by the SDK, including their content type. Scrapes are not retried implicitly. `--timeout 60000` sets the client deadline; `maxTimeout` in request JSON sets the server budget. Ctrl+C cancels the client request; work already accepted by the server follows its own budget.

```sh
trawl sessions create --options ./session.json
trawl sessions scrape SESSION_ID https://example.com
trawl sessions eval SESSION_ID --options ./eval.json
trawl sessions cookies SESSION_ID
trawl sessions destroy SESSION_ID
```

Use `{"keepPage":true}` in `session.json` and `{"expression":"document.title"}` in `eval.json`. Only use eval on instances you trust.

## Local server

Install a platform-matching, trusted runtime directory built from this checkout:

```sh
trawl runtime install --from /path/to/runtime
trawl browser install
trawl browser status
# Stop the local server before repair or removal:
trawl browser repair
trawl browser uninstall
trawl browser install
trawl config profile balanced
trawl server start
trawl server status
trawl server logs
trawl server stop
```

Browser installation downloads pinned assets and verifies SHA-256 and size before activation. Runtime manifests detect incomplete or changed bundles; they are integrity checks, not proof of publisher identity. Use trusted build/release artifacts only. First setup requires internet access and at least 4 GiB free disk space. There is no browser download during npm installation.

`trawl serve` runs in the foreground. `trawl service install` enables a visible per-user login job (LaunchAgent, systemd user service or Windows scheduled task). `trawl service uninstall` removes it. This is opt-in and does not require root. Install the browser first. Desktop autostart is a separate setting; avoid enabling both managers for the same home.

The native preset binds `127.0.0.1`, uses a bounded in-memory session cache and preserves the engine's warm browser behavior. `trawl config profile economy` starts the browser on demand and closes it after 30 minutes idle; the next browser request includes launch time. It also disables optional WAF diagnostics. The scraping implementation is shared with Docker.

## Configuration

Settings resolve as flags, then environment, then the private JSON config, then defaults. A runtime setting requires a restart. All catalog flags use kebab case and explicit values:

```sh
trawl server start --port 8195 --browser-pool-size 1
trawl config set DNS_RESOLVER cloudflare
trawl server restart
trawl config set STT_API_KEY - < ./private-key.txt
trawl config show
trawl config export > settings.env
trawl config import settings.env
trawl doctor
```

`--home` / `TRAWL_HOME` selects an isolated configuration and instance. Defaults are `~/Library/Application Support/TRAWL` on macOS, `%LOCALAPPDATA%\TRAWL` on Windows and `$XDG_DATA_HOME/trawl` (or `~/.local/share/trawl`) on Linux. Back up `config.json` privately. Exports and displayed settings exclude secrets unless `config export --include-secrets` is explicit.

Stdout contains results; stderr contains errors. Exit codes: 0 success, 2 invalid input/local configuration, 3 API/network/protocol error, 4 client timeout, 130 cancelled request.

## Local diagnostics

```sh
trawl doctor --format json --output ./trawl-report.json
trawl bench --runs 20
trawl bench --runs 20 --format json
```

`doctor` reports local configuration and instance status. Review saved reports before sharing: they contain local paths. `bench` measures latency and readiness of the running local health API (1–100 sequential requests, 20 by default), not external HTTP requests or browser operations. It ignores remote server selection and reports min, p50, p95, max and mean latency.
