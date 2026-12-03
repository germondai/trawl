---
title: CLI and Headless Runtime
description: Use the TRAWL CLI with an existing API or run a local server without Docker or a GUI.
---

# CLI and headless runtime

The CLI connects to a TRAWL API and manages an optional headless server. The npm command requires Node.js 22 or newer. The bundled JavaScript also runs explicitly under Bun or Deno.

The packages are prepared as `@trawltools/cli` and `@trawltools/client`. Until the first npm publication, use the [local package build instructions](https://github.com/germondai/trawl/tree/main/packages/cli).

Run `trawl` for the command overview, `trawl server` or `trawl config` for group help, and `trawl server start --help` for command usage. Use `--format json` for machine-readable results and errors. In a terminal, install commands show progress bars when a step has a known total.

## Connect to a running instance

```sh
trawl health --server http://127.0.0.1:8191
trawl read https://example.com --format markdown
trawl screenshot https://example.com --output page.jpg
trawl sessions list
```

You can also save named instances and select a persistent default.

```sh
trawl server add production --url https://trawl.example.com
trawl server list
trawl server use production
trawl health
trawl health --server local
trawl server use local
trawl server remove production
```

The CLI selects the API using `--server`, then `TRAWL_SERVER`, then the saved default. Both the flag and environment variable accept a saved name or absolute HTTP(S) URL. The built-in `local` (also `localhost`) automatically detects the local managed server and falls back to port 8191. Names are case-insensitive. Server profiles are scoped to `--home`; removing the default restores `local`.

Use `TRAWL_API_KEY` if the selected instance requires authentication. Server profiles save addresses, with credentials supplied separately. The local lifecycle commands `start`, `stop`, `restart`, `status` and `logs` always manage the local process.

## Start a headless server

Use a trusted runtime bundle for your platform and architecture. The runtime is separate from the npm package. From a source checkout, `bun run build:native` prepares it in `.artifacts/v2/runtime`.

```sh
trawl runtime install --from /path/to/runtime
trawl browser install
trawl serve
```

`trawl serve` runs in the foreground. To run in the background, use `trawl server start`, then `trawl server status`, `trawl server logs` or `trawl server stop`. The default local bind address is loopback.

Interactive `serve` and `server logs` output presents severity and component labels in brackets, such as `[info] [api]`. Piped output remains unchanged; use `NO_COLOR=1` to disable colors. `--format json` preserves the machine-readable output.

### Start automatically

`trawl service install` registers an **already installed** runtime for the current user. Install the browser first. On Linux it enables and starts a systemd user service. On macOS it registers and loads a LaunchAgent. On Windows it registers a scheduled task for logon. Use `trawl service uninstall` to remove the registration.

### Automatic setup

Install the CLI globally with `bun add -g @trawltools/cli` or `npm install -g @trawltools/cli` after npm publication. The installed command requires Node.js 22 or later. This step only installs the CLI.

```sh
trawl install
trawl server start
```

`trawl install` selects the runtime for your OS and CPU from the latest stable TRAWL release, verifies the archive, and asks before downloading the recommended browser. For unattended setup, pass `--yes`. Add `--start` to start the local server in the background immediately after setup. Use `trawl serve` for foreground execution or `trawl service install` separately to register autostart.

Stop the local server before running `trawl update` or `trawl uninstall`. Both preserve configuration, browser installations, and user data. Update the CLI separately with your package manager. Automatic runtime downloads require a matching archive on the GitHub release. Until those archives ship, use the manual steps above.

## Local diagnostics

```sh
trawl doctor
trawl doctor --format json --output ./trawl-report.json
trawl bench --runs 20
trawl bench --runs 20 --format json
```

`doctor` reports local configuration validity, browser availability and instance status. Use `--output` to save the JSON report; review it before sharing, since it includes local paths and process information.

`bench` measures sequential requests to the local server's health endpoint, reporting ready responses and minimum, median (p50), p95, maximum and mean latency. It does not fetch external pages or test browser execution. The default is 20 runs (1–100 supported); the server must already be running. It ignores the selected remote server profile.
