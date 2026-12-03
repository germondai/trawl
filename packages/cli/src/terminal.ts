import { stripVTControlCharacters } from "node:util"
import type { InstallationStep } from "@trawl/runtime"

const phases: Record<InstallationStep["phase"], string> = {
  checking: "Checking",
  copy: "Copying",
  download: "Downloading",
  extract: "Extracting",
  patch: "Preparing",
  geoip: "Preparing GeoIP data for",
  addons: "Preparing add-ons for",
  activate: "Activating",
  remove: "Removing",
  done: "Ready",
}

function clean(text: string) {
  return text.replace(/[\p{Cc}\u2028\u2029]/gu, (character) => {
    if (character === "\n" || character === "\t") return character
    return ""
  })
}

function paint(color: boolean, code: string, text: string) {
  return color ? `\x1b[${code}m${text}\x1b[0m` : text
}

function label(key: string) {
  return key === "baseURL"
    ? "Address"
    : key
        .replace(/([a-z\d])([A-Z])/g, "$1 $2")
        .replaceAll("_", " ")
        .replace(/^./, (letter) => letter.toUpperCase())
}

function formatLines(value: unknown, indent = "", color = false): string[] {
  if (Array.isArray(value)) {
    return value.length
      ? value.flatMap((item) => {
          const lines = formatLines(item, `${indent}  `, color)
          return [`${indent}${paint(color, "2", "•")} ${lines[0]?.trimStart()}`, ...lines.slice(1)]
        })
      : [`${indent}${paint(color, "2", "(none)")}`]
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
    if (!entries.length) return [`${indent}${paint(color, "2", "(none)")}`]
    return entries.flatMap(([key, item]) => {
      const lines = formatLines(item, `${indent}  `, color)
      const title = clean(label(key))
      return lines.length === 1
        ? [`${indent}${paint(color, "2", `${title}:`)} ${lines[0].trimStart()}`]
        : [`${indent}${paint(color, "1", title)}`, ...lines]
    })
  }
  const text = typeof value === "boolean" ? (value ? "Yes" : "No") : clean(String(value ?? "—"))
  const tone =
    typeof value === "boolean"
      ? value
        ? "32"
        : "2"
      : value === null || value === undefined
        ? "2"
        : /^https?:\/\/\S+$/i.test(text)
          ? "34"
          : undefined
  return text.split("\n").map((line) => indent + (tone ? paint(color, tone, line) : line))
}

export function formatError(message: string, color: boolean, expected?: string) {
  const style = (code: string, text: string) => paint(color, code, text)
  const heading = `${style("1;31", "Error:")} ${clean(message)}`
  if (!expected) return heading
  return [
    heading,
    "",
    `  ${style("1", "Expected:")} ${clean(expected)}`,
    `  ${style("2", "Run")} ${style("36", "trawl config set --help")} ${style("2", "for supported settings.")}`,
  ].join("\n")
}

export function formatNotice(message: string, color: boolean, success = true) {
  return `${paint(color, success ? "32" : "2", clean(message))}\n`
}

/** Present existing log labels uniformly in an interactive terminal. */
export function formatLogLine(line: string, color: boolean) {
  const text = clean(stripVTControlCharacters(line))
  const level = /^level=(error|warn|info|debug|trace)(?:\s+scope=([\w.-]+))?(?=\s|$)/.exec(text)
  if (level) {
    const tone = level[1] === "error" ? "31" : level[1] === "warn" ? "33" : level[1] === "info" ? "36" : "2"
    return (
      paint(color, tone, `[${level[1]}]`) +
      (level[2] ? ` ${paint(color, "2", `[${level[2]}]`)}` : "") +
      text.slice(level[0].length)
    )
  }
  const component = /^(\[[\w.-]+\])(?=\s|$)/.exec(text)
  return component ? paint(color, "2", component[1]) + text.slice(component[1].length) : text
}

export function formatResult(command: string, action: string | undefined, value: unknown, color = false) {
  const style = (code: string, text: string) => paint(color, code, text)
  const title = clean(label([command, action].filter(Boolean).join(" ")))
  const summary = (heading: string, details: unknown, note?: string, headingStyle = "1") =>
    `${[style(headingStyle, heading), "", ...formatLines(details, "  ", color), ...(note ? ["", style("2", note)] : [])].join("\n")}\n`
  if (!value || typeof value !== "object" || Array.isArray(value)) return summary(title, value)
  const detail = value as Record<string, unknown>

  if (command === "bench" && detail.latencyMs && typeof detail.latencyMs === "object") {
    const latency = detail.latencyMs as Record<string, number>
    return summary("Local health benchmark", {
      "Ready responses": `${detail.ready}/${detail.runs}`,
      Latency: Object.fromEntries(Object.entries(latency).map(([key, ms]) => [key, `${ms.toFixed(2)} ms`])),
    })
  }

  if (command === "server" && action === "list" && Array.isArray(detail.servers)) {
    const servers = detail.servers as { name: string; baseURL: string }[]
    const width = Math.max(4, ...servers.map(({ name }) => name.length))
    return [
      `${style("1", "Servers")} ${style("2", "(default:")} ${style("32", clean(String(detail.default)))}${style("2", ")")}`,
      "",
      `    ${style("2", "Name".padEnd(width))}   ${style("2", "Address")}`,
      ...servers.map(({ name, baseURL }) => {
        const selected = name === detail.default
        return `  ${selected ? style("1;32", "*") : " "} ${style(selected ? "1;32" : "1", clean(name).padEnd(width))}   ${style("34", clean(baseURL))}`
      }),
      "",
    ].join("\n")
  }

  if (command === "server" && action === "add")
    return summary("Server added", { name: detail.name, address: detail.baseURL }, undefined, "1;32")
  if (command === "server" && action === "use")
    return summary("Default server selected", { server: detail.default }, undefined, "1;32")
  if (command === "server" && action === "remove")
    return summary("Server removed", { name: detail.removed, "Default server": detail.default }, undefined, "1;32")

  if (command === "server" && (action === "status" || action === "stop")) {
    if (detail.running === false) return `${style("2", "TRAWL server is stopped.")}\n`
    if (detail.running === true)
      return summary(
        detail.ready === false ? "TRAWL server is starting" : "TRAWL server is running",
        { address: detail.baseURL, owner: detail.owner, pid: detail.pid },
        undefined,
        detail.ready === false ? "1;33" : "1;32",
      )
  }

  if (command === "info" && typeof detail.version === "string" && typeof detail.uptime === "number") {
    return summary("TRAWL server", { version: detail.version, uptime: `${detail.uptime.toLocaleString("en-US")} s` })
  }

  if (command === "health" && detail.pool && typeof detail.pool === "object") {
    const pool = detail.pool as Record<string, unknown>
    const cache = detail.cache as { driver?: string; state?: string } | undefined
    return summary(
      detail.status === "ok" ? "Server is ready" : "Server is starting",
      {
        "Live browsers": pool.live,
        "Available browsers": pool.available,
        "Busy browsers": pool.busy,
        ...(cache?.driver && cache.state ? { "Session cache": `${cache.driver} · ${cache.state}` } : {}),
      },
      undefined,
      detail.status === "ok" ? "1;32" : "1;33",
    )
  }

  if (command === "scrape" && typeof detail.html === "string") {
    return summary(
      "Response received",
      {
        url: detail.url,
        status: detail.statusCode,
        tier: detail.tier,
        time: `${detail.totalMs} ms`,
        "Body size": `${Buffer.byteLength(detail.html).toLocaleString("en-US")} bytes`,
      },
      "Use --format html for the response body or --format json for full details.",
    )
  }

  if (command === "read" && typeof detail.text === "string") return `${clean(detail.text).trimEnd()}\n`

  if (command === "screenshot" && typeof detail.screenshot === "string") {
    return summary(
      "Screenshot captured",
      {
        url: detail.url,
        size: `${Buffer.byteLength(detail.screenshot, "base64").toLocaleString("en-US")} bytes`,
      },
      "Use --output <file> to save the image or --format json for base64 data.",
    )
  }

  if (command === "browser" && action === "status" && Array.isArray(detail.choices)) {
    return summary("Camoufox", {
      "Active build": detail.version ?? "Not installed",
      location: detail.path,
      "Available builds": detail.choices
        .filter((choice) => choice.supported)
        .map(
          (choice) =>
            `${choice.version}${choice.recommended ? " · recommended" : ""}${choice.active ? " · active" : choice.installed ? " · installed" : ""}`,
        ),
    })
  }

  return summary(title, detail)
}

export function terminalProgress(write: (text: string) => void, columns?: number) {
  let previous = ""
  let lastUpdate = 0
  let lastPhase: InstallationStep["phase"] | undefined
  function finish(clear = false) {
    if (columns && previous) write(clear ? "\r\x1b[2K" : "\n")
    previous = ""
    lastPhase = undefined
  }
  function show(text: string) {
    const line = columns ? text.slice(0, Math.max(1, columns - 1)) : text
    if (line === previous) return
    previous = line
    write(columns ? `\r\x1b[2K${line}` : `${line}\n`)
  }
  return {
    finish,
    show,
    track(label: string) {
      return ({ phase, completed, total }: InstallationStep) => {
        if (phase === "done") {
          finish()
          return
        }
        const percent =
          completed !== undefined && total
            ? Math.min(100, Math.max(0, Math.floor((completed / total) * 100)))
            : undefined
        const now = Date.now()
        if (phase === lastPhase && percent !== 100 && now - lastUpdate < 150) return
        lastPhase = phase
        lastUpdate = now
        const name = `${phases[phase]} ${label}`
        if (percent === undefined) {
          show(`${name}…`)
          return
        }
        const filled = Math.floor(percent / 5)
        show(`[${"█".repeat(filled)}${"░".repeat(20 - filled)}] ${percent}%  ${name}`)
      }
    },
  }
}
