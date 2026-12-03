import { spawn } from "node:child_process"
import { lstat, writeFile } from "node:fs/promises"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"
import {
  exportEnvFile,
  flagEnvironment,
  InvalidSettingValueError,
  parseEnvFile,
  profiles,
  redactEnvironment,
  settingFlags,
  validateEnvironment,
} from "@trawl/config"
import {
  browserStatus,
  control,
  editServerProfiles,
  installBrowser,
  installReleaseRuntime,
  installRuntime,
  publicConfig,
  readConfig,
  readServerProfiles,
  readTextFile,
  resolveManagedEnvironment,
  runtimeExecutable,
  runtimePaths,
  selectServerProfile,
  startManaged,
  stopManaged,
  tailLog,
  uninstallBrowser,
  uninstallRuntime,
  writeConfig,
} from "@trawl/runtime"
import {
  type ExtractRequest,
  type InspectRequest,
  type ReadRequest,
  type ScrapeRequest,
  type ScreenshotRequest,
  Trawl,
  TrawlError,
} from "@trawltools/client"
import { version } from "../package.json"
import { commandHelp, isCommandGroup } from "./help"
import { formatError, formatLogLine, formatNotice, formatResult, terminalProgress } from "./terminal"

export interface CliIO {
  out: (value: string) => void
  err: (value: string) => void
  input: () => Promise<string>
  confirm?: (question: string) => Promise<boolean>
  signal?: AbortSignal
  interactive?: boolean
  terminalColumns?: number
}
function number(value: string | boolean | undefined, name: string) {
  if (value === undefined) return
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 2147483647)
    throw new Error(`${name} must be a positive integer`)
  return parsed
}
async function requestOptions(path: string | boolean | undefined, io: CliIO): Promise<Record<string, unknown>> {
  if (!path) return {}
  if (typeof path !== "string") throw new Error("--options requires a file or -")
  const raw = path === "-" ? await io.input() : await readTextFile(path)
  if (raw.length > 1048576) throw new Error("Request options exceed 1 MiB")
  const value = JSON.parse(raw)
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Request options must be an object")
  return value
}
export async function runCli(args: string[], io: CliIO): Promise<number> {
  let json = false
  const color = Boolean(io.interactive && !process.env.NO_COLOR && process.env.TERM !== "dumb")
  let progress: ReturnType<typeof terminalProgress> | undefined
  try {
    const dynamic = settingFlags()
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        ...dynamic,
        server: { type: "string" },
        url: { type: "string" },
        home: { type: "string" },
        options: { type: "string" },
        output: { type: "string" },
        format: { type: "string" },
        timeout: { type: "string" },
        minutes: { type: "string" },
        runs: { type: "string" },
        from: { type: "string" },
        yes: { type: "boolean" },
        start: { type: "boolean" },
        "include-secrets": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    })
    json = values.format === "json"
    if (values.version) {
      io.out(`${version}\n`)
      return 0
    }
    const [requestedCommand, action, ...rest] = positionals
    if (values.help || !requestedCommand || (!action && isCommandGroup(requestedCommand))) {
      const text = commandHelp(version, requestedCommand, action, color && !json, io.terminalColumns)
      io.out(json ? `${JSON.stringify({ help: text })}\n` : text)
      return 0
    }
    if (values.format && !["json", "html", "text", "markdown"].includes(String(values.format)))
      throw new Error("Unsupported output format")
    const command = requestedCommand === "upgrade" ? "update" : requestedCommand
    if (values.url !== undefined && (command !== "server" || action !== "add"))
      throw new Error("--url is only used by trawl server add")
    if (values.runs !== undefined && command !== "bench") throw new Error("--runs is only used by trawl bench")
    const paths = runtimePaths(values.home as string | undefined)
    const config = await readConfig(paths)
    const flags = flagEnvironment(values)
    const interactive = io.interactive && !values.format && !values.output
    progress = interactive ? terminalProgress(io.err, io.terminalColumns) : undefined
    async function startServer() {
      if (!progress) return startManaged(paths, "cli", flags)
      progress.show("Starting TRAWL server…")
      try {
        return await startManaged(paths, "cli", flags)
      } finally {
        progress.finish(true)
      }
    }
    let result: unknown
    let message: string | undefined
    let messageSuccess = true
    if (command === "install" || command === "update" || command === "uninstall") {
      if (action !== undefined || (values.start && command !== "install")) throw new Error(`Invalid ${command} options`)
      async function confirm(question: string) {
        progress?.finish()
        if (values.yes) return true
        if (!io.confirm) throw new Error("Confirmation requires a terminal or --yes")
        return io.confirm(question)
      }
      const installed = await lstat(paths.runtime).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
        return undefined
      })
      if (command === "uninstall") {
        message = "No local TRAWL runtime is installed."
        messageSuccess = false
        if (!installed) result = { installed: false }
        else if (!(await confirm("Remove the local TRAWL runtime and keep its browser and user data?"))) {
          result = { cancelled: true }
          message = "Runtime removal cancelled."
        } else {
          progress?.show("Removing TRAWL runtime…")
          await uninstallRuntime(paths)
          result = { installed: false }
          message = "TRAWL runtime removed. Browser and user data were kept."
          messageSuccess = true
        }
      } else {
        if (command === "update" && !installed) throw new Error("No local runtime to update. Run trawl install")
        if (command === "update" || !installed) {
          if (await control("status", paths)) throw new Error("Stop the managed server before installing a runtime")
          if (!(await confirm(`Download and ${command} the TRAWL runtime for ${process.platform}/${process.arch}?`))) {
            io.out(interactive ? formatNotice("Runtime installation cancelled.", color, false) : '{"cancelled":true}\n')
            return 0
          }
          await installReleaseRuntime(paths, io.signal, progress?.track("TRAWL runtime"))
        }
        progress?.finish()
        progress?.show("Checking browser installation…")
        let browser = (await browserStatus(paths)).installed
        if (command === "install" && !browser && (await confirm("Download and install the recommended browser?"))) {
          await installBrowser(paths, io.signal, { progress: progress?.track("Camoufox browser") })
          browser = true
        }
        const server = values.start && browser ? await startServer() : undefined
        message = server
          ? `TRAWL server is ready at ${server.baseURL}. Run trawl server stop to stop it.`
          : browser
            ? "TRAWL runtime and browser are ready. Run trawl server start to start the server."
            : "TRAWL runtime is ready. Run trawl browser install to finish setup."
        result = { installed: true, browser, ...(server && { server }) }
      }
    } else if (command === "config") {
      if (action === "show")
        result = {
          ...publicConfig(config),
          effective: redactEnvironment(resolveManagedEnvironment(paths, config.env, process.env, flags).values),
          sources: resolveManagedEnvironment(paths, config.env, process.env, flags).sources,
        }
      else if (action === "set") {
        if (rest.length !== 2) throw new Error("Usage: trawl config set NAME VALUE")
        config.env = {
          ...config.env,
          ...validateEnvironment({ [rest[0]]: rest[1] === "-" ? await io.input() : rest[1] }),
        }
        await writeConfig(config, paths)
        result = publicConfig(config)
      } else if (action === "validate") {
        validateEnvironment(config.env)
        result = { valid: true }
      } else if (action === "import") {
        if (!rest[0]) throw new Error("Missing env file")
        config.env = { ...config.env, ...parseEnvFile(await readTextFile(rest[0])) }
        await writeConfig(config, paths)
        result = publicConfig(config)
      } else if (action === "export") {
        const env = exportEnvFile(config.env, Boolean(values["include-secrets"]))
        if (!json) {
          io.out(env)
          return 0
        }
        result = { env }
      } else if (action === "profile") {
        const name = rest[0]
        if (name !== "balanced" && name !== "economy") throw new Error("Profile must be balanced or economy")
        config.env = {
          ...config.env,
          ...profiles[name],
          ...(name === "balanced"
            ? { BROWSER_COLD_BOOT: "false", BROWSER_IDLE_TIMEOUT_MS: "0", WAF_DETECTION_ENABLED: "true" }
            : {}),
        }
        await writeConfig(config, paths)
        result = publicConfig(config)
      } else throw new Error("Unknown config command")
    } else if (command === "runtime") {
      if (action !== "install" || typeof values.from !== "string")
        throw new Error("Usage: trawl runtime install --from <verified-bundle-directory>")
      await installRuntime(values.from, paths, progress?.track("TRAWL runtime"))
      message = "TRAWL runtime installed. Run trawl install to finish setup."
      result = { installed: true }
    } else if (command === "browser") {
      if (action === "status") result = await browserStatus(paths)
      else if (action === "install") {
        const browser = await installBrowser(paths, io.signal, { progress: progress?.track("Camoufox browser") })
        result = browser
        message = `Camoufox ${browser.version} is ready. Run trawl server start to start the server.`
      } else if (action === "repair")
        result = await installBrowser(paths, io.signal, { force: true, progress: progress?.track("Camoufox browser") })
      else if (action === "uninstall") result = await uninstallBrowser(paths, progress?.track("Camoufox browser"))
      else throw new Error("Unknown browser command")
    } else if (command === "doctor")
      result = {
        platform: process.platform,
        arch: process.arch,
        home: paths.home,
        browser: await browserStatus(paths),
        instance: (await control("status", paths)) ?? { running: false },
        configurationValid: true,
      }
    else if (command === "bench") {
      if (action !== undefined || values.server !== undefined || values.options !== undefined)
        throw new Error("Usage: trawl bench [--runs <n>] (local server health only)")
      if (values.format && values.format !== "json") throw new Error("Benchmark output supports --format json")
      const runs = number(values.runs, "runs") ?? 20
      if (runs > 100) throw new Error("--runs must be between 1 and 100")
      const baseURL = new URL((await control("status", paths))?.baseURL || "http://127.0.0.1:8191")
      if (baseURL.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(baseURL.hostname))
        throw new Error("Benchmark requires a local loopback HTTP server")
      const client = new Trawl({
        baseURL: baseURL.href,
        apiKey: process.env.TRAWL_API_KEY || config.env.METRICS_DASHBOARD_TOKEN || undefined,
        timeoutMs: number(values.timeout, "timeout") ?? 3000,
      })
      const samples: number[] = []
      let ready = 0
      for (let i = 0; i < runs; i++) {
        progress?.show(`Checking local health ${i + 1}/${runs}…`)
        const start = performance.now()
        try {
          if ((await client.health({ signal: io.signal })).status === "ok") ready++
        } catch (error) {
          if (
            !(
              error instanceof TrawlError &&
              error.status === 503 &&
              (error.data as { status?: string } | undefined)?.status === "starting"
            )
          )
            throw error
        }
        samples.push(performance.now() - start)
      }
      samples.sort((a, b) => a - b)
      const rounded = (ms: number) => Math.round(ms * 100) / 100
      const percentile = (p: number) => rounded(samples[Math.ceil(p * runs) - 1])
      result = {
        runs,
        ready,
        latencyMs: {
          min: rounded(samples[0]),
          p50: percentile(0.5),
          p95: percentile(0.95),
          max: percentile(1),
          mean: rounded(samples.reduce((sum, sample) => sum + sample, 0) / runs),
        },
      }
    } else if (command === "server") {
      if (action === "list") {
        if (rest.length) throw new Error("Usage: trawl server list")
        const profiles = await readServerProfiles(paths)
        const state = await control("status", paths)
        result = {
          default: profiles.default,
          servers: [{ name: "local", baseURL: state?.baseURL || "http://localhost:8191" }, ...profiles.servers],
        }
      } else if (action === "add" || action === "remove" || action === "use") {
        if (rest.length !== 1)
          throw new Error(`Usage: trawl server ${action} <name>${action === "add" ? " --url <url>" : ""}`)
        const profile = await editServerProfiles(paths, action, rest[0], values.url)
        if (action === "add") {
          result = { name: profile.name, baseURL: profile.baseURL }
        } else if (action === "use") {
          result = { default: profile.default }
        } else {
          result = { removed: profile.name, default: profile.default }
        }
      } else if (action === "start") {
        const server = await startServer()
        result = server
        message = `TRAWL server is ready at ${server.baseURL}.`
      } else if (action === "stop") result = await stopManaged(paths)
      else if (action === "restart") {
        await stopManaged(paths)
        const server = await startServer()
        result = server
        message = `TRAWL server is ready at ${server.baseURL}.`
      } else if (action === "status") result = (await control("status", paths)) ?? { running: false }
      else if (action === "logs") {
        const log = await tailLog(paths)
        if (!json) {
          io.out(
            interactive
              ? log
                  .split("\n")
                  .map((line) => formatLogLine(line, color))
                  .join("\n")
              : log,
          )
          return 0
        }
        result = { log }
      } else throw new Error("Unknown server command")
    } else if (command === "serve") {
      const executable = await runtimeExecutable(paths)
      const prettyLogs = interactive
      const child = spawn(executable, ["serve", "--watch-parent", "--home", paths.home], {
        stdio: json || prettyLogs ? ["pipe", "pipe", "pipe"] : ["pipe", "inherit", "inherit"],
        env: { ...process.env, ...flags, TRAWL_HOME: paths.home },
      })
      child.stdin?.on("error", () => {})
      const stop = () => child.stdin?.end()
      process.once("SIGINT", stop)
      process.once("SIGTERM", stop)
      try {
        const closed = new Promise<number>((resolve, reject) => {
          child.once("close", (code) => resolve(code ?? 1))
          child.once("error", reject)
        })
        const logs = [child.stdout, child.stderr].map(async (stream, index) => {
          if (!stream) return
          for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
            if (json) io.out(`${JSON.stringify({ stream: index === 0 ? "stdout" : "stderr", message: line })}\n`)
            else (index === 0 ? io.out : io.err)(`${formatLogLine(line, color)}\n`)
          }
        })
        const [code] = await Promise.all([closed, ...logs])
        return code
      } finally {
        process.removeListener("SIGINT", stop)
        process.removeListener("SIGTERM", stop)
      }
    } else if (command === "service") {
      const { manageService } = await import("@trawl/runtime")
      if (action !== "install" && action !== "uninstall")
        throw new Error("Service command must be install or uninstall")
      progress?.show(action === "install" ? "Installing TRAWL login service…" : "Removing TRAWL login service…")
      result = await manageService(action, paths)
      message = action === "install" ? "TRAWL login service installed." : "TRAWL login service removed."
    } else {
      const server = await selectServerProfile(paths, values.server || process.env.TRAWL_SERVER)
      const baseURL = server.local
        ? (await control("status", paths))?.baseURL || "http://localhost:8191"
        : server.baseURL
      const client = new Trawl({
        baseURL,
        apiKey:
          process.env.TRAWL_API_KEY || (server.local ? config.env.METRICS_DASHBOARD_TOKEN : undefined) || undefined,
        timeoutMs: number(values.timeout, "timeout"),
      })
      const options = await requestOptions(values.options, io)
      const request = { signal: io.signal }
      if (command === "info") result = await client.info(request)
      else if (command === "health") result = await client.health(request)
      else if (command === "stats") result = await client.stats(request)
      else if (command === "metrics") result = await client.metrics(number(values.minutes, "minutes") ?? 60, request)
      else if (command === "sessions") {
        const [id, target] = rest
        if (!["list", "create"].includes(action) && !id) throw new Error("Missing session ID")
        if (action === "list") result = await client.sessions.list(request)
        else if (action === "create") result = await client.sessions.create(options, request)
        else if (action === "destroy") {
          await client.sessions.destroy(id, request)
          result = { status: "ok" }
        } else if (action === "cookies") result = await client.sessions.cookies(id, request)
        else if (action === "eval") {
          if (typeof options.expression !== "string")
            throw new Error("Session eval requires expression in --options JSON")
          result = await client.sessions.eval(id, options.expression, {
            ...request,
            ...(options.maxTimeout !== undefined
              ? { maxTimeout: number(String(options.maxTimeout), "maxTimeout") }
              : {}),
          })
        } else if (action === "scrape") {
          if (!target && typeof options.url !== "string") throw new Error("Missing scrape URL")
          result = await client.sessions.scrape(
            id,
            { ...options, url: target ?? options.url } as ScrapeRequest,
            request,
          )
        } else throw new Error("Unknown sessions command")
      } else {
        const url = action || options.url
        if (typeof url !== "string") throw new Error("Missing target URL")
        const input = { ...options, url }
        if (command === "scrape") result = await client.scrape(input as ScrapeRequest, request)
        else if (command === "read")
          result = await client.read(
            {
              ...input,
              ...(values.format === "text" ? { format: "text" } : {}),
            } as ReadRequest,
            request,
          )
        else if (command === "extract") result = await client.extract(input as unknown as ExtractRequest, request)
        else if (command === "screenshot") result = await client.screenshot(input as ScreenshotRequest, request)
        else if (command === "inspect") result = await client.inspect(input as InspectRequest, request)
        else throw new Error("Unknown command; use trawl --help")
      }
    }
    progress?.finish()
    const record = result as Record<string, unknown> | undefined
    const output =
      values.format === "html"
        ? String(record?.html ?? "")
        : values.format === "text" || values.format === "markdown"
          ? String(record?.text ?? "")
          : `${JSON.stringify(result, null, 2)}\n`
    if (values.output) {
      if (typeof values.output !== "string") throw new Error("--output requires a path")
      await writeFile(
        values.output,
        command === "screenshot" && typeof record?.screenshot === "string"
          ? Buffer.from(record.screenshot, "base64")
          : output,
      )
      if (io.interactive && !values.format)
        io.err(formatNotice(`Saved to ${values.output}`, color && Boolean(io.terminalColumns)))
    } else if (interactive)
      io.out(message ? formatNotice(message, color, messageSuccess) : formatResult(command, action, result, color))
    else io.out(output)
    return 0
  } catch (error) {
    progress?.finish()
    const cancelled = io.signal?.aborted
    const details = cancelled
      ? { kind: "cancelled", message: "Command cancelled" }
      : error instanceof TrawlError
        ? { kind: error.kind, status: error.status, message: error.message }
        : {
            kind: "cli",
            message:
              error instanceof InvalidSettingValueError
                ? `${error.message}. Expected: ${error.expected}`
                : error instanceof Error
                  ? error.message
                  : "Command failed",
          }
    const description =
      !cancelled && error instanceof TrawlError
        ? `${error.kind}${error.status ? ` (${error.status})` : ""}: ${details.message}`
        : details.message
    const terminalDescription =
      !cancelled && io.interactive && !json
        ? formatError(
            error instanceof InvalidSettingValueError ? error.message : description,
            color,
            error instanceof InvalidSettingValueError ? error.expected : undefined,
          )
        : description
    io.err(json ? `${JSON.stringify({ error: details })}\n` : `${terminalDescription}\n`)
    if (cancelled) return 130
    return error instanceof TrawlError ? (error.kind === "timeout" ? 4 : error.kind === "aborted" ? 130 : 3) : 2
  }
}
