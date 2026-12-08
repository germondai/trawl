import { settings } from "@trawl/config"

type Row = readonly [syntax: string, description: string]
type Topic = { description: string; example: string; rows: readonly Row[] }

const topics = {
  server: {
    example: "trawl server start",
    description: "Manage saved server addresses and the local TRAWL process.",
    rows: [
      ["list", "List saved servers and the default selection."],
      ["add <name> --url <url>", "Save a named server address."],
      ["use <name>", "Select the default server for API commands."],
      ["remove <name>", "Remove a saved server address."],
      ["start [--port <port>]", "Start the server and wait until it is ready."],
      ["stop", "Stop the local server."],
      ["restart", "Stop and start the server again."],
      ["status", "Show the local process and readiness."],
      ["logs", "Show recent local server logs."],
    ],
  },
  config: {
    example: "trawl config set PORT 8195",
    description: "View and change settings for the selected local profile.",
    rows: [
      ["show", "Show saved settings and their effective values."],
      ["set <name> <value>", "Save one setting. Use - to read a value from stdin."],
      ["validate", "Validate the saved configuration."],
      ["import <file>", "Import settings from an environment file."],
      ["export", "Print settings in environment-file format."],
      ["profile <balanced|economy>", "Apply a resource profile."],
    ],
  },
  browser: {
    example: "trawl browser status",
    description: "Manage Camoufox for the local server.",
    rows: [
      ["status", "Show installed and available browser builds."],
      ["install", "Install the recommended browser."],
      ["repair", "Prepare a fresh copy of the browser."],
      ["uninstall", "Remove the managed browser."],
    ],
  },
  runtime: {
    example: "trawl runtime install --from ./runtime",
    description: "Manage the local engine bundle.",
    rows: [["install --from <directory>", "Verify and install a trusted local runtime bundle."]],
  },
  service: {
    example: "trawl service install",
    description: "Manage whether TRAWL starts when you log in.",
    rows: [
      ["install", "Register TRAWL as a per-user login service."],
      ["uninstall", "Remove the per-user login service."],
    ],
  },
  sessions: {
    example: "trawl sessions list",
    description: "Manage browser sessions on the selected TRAWL instance.",
    rows: [
      ["list", "List active sessions."],
      ["create", "Create a browser session. Use --options for settings."],
      ["scrape <id> <url>", "Send a request in the session."],
      ["eval <id> --options <file>", "Evaluate an expression provided in JSON."],
      ["cookies <id>", "Show the session’s cookies."],
      ["destroy <id>", "Close the session."],
    ],
  },
} satisfies Record<string, Topic>

const local: Row[] = [
  ["install [--start] [--yes]", "Set up the local runtime and browser."],
  ["update [--yes]", "Update the runtime. Alias: upgrade."],
  ["uninstall [--yes]", "Remove the runtime and keep user data."],
  ["serve", "Run the local server in the foreground."],
  ["doctor", "Check the local runtime, browser and configuration."],
  ["bench [--runs <n>]", "Measure local health API latency (default: 20, maximum: 100)."],
  ...Object.entries(topics)
    .filter(([name]) => name !== "sessions")
    .map(([name, topic]) => [name, topic.description] as const),
]

const api: Row[] = [
  ["info", "Show server version and uptime."],
  ["health", "Check server readiness."],
  ["stats", "Show browser pool statistics."],
  ["metrics [--minutes <n>]", "Show recent request metrics."],
  ["scrape <url>", "Fetch a URL and inspect the response."],
  ["read <url>", "Read the main content as Markdown or text."],
  ["extract <url>", "Extract fields specified with --options."],
  ["screenshot <url>", "Capture a screenshot. Use --output to save it."],
  ["inspect <url>", "Inspect a request and its diagnostics."],
  ["sessions", topics.sessions.description],
]

const options: Row[] = [
  ["--home <directory>", "Use a different local profile."],
  ["--server <name|url>", "Select a server by name or URL (overrides TRAWL_SERVER)."],
  ["--options <file|->", "Read request JSON from a file or stdin."],
  ["--format <format>", "Choose json, html, markdown or text."],
  ["--output <path>", "Save results to a file."],
  ["--timeout <ms>", "Set the client deadline."],
  ["--help, -h", "Show help for a command or group."],
  ["--version, -v", "Show the CLI version."],
]

export function commandHelp(version: string, command?: string, action?: string, color = false, columns = 80) {
  const style = (code: number, value: string) => (color ? `\x1b[${code}m${value}\x1b[0m` : value)
  const renderSyntax = (syntax: string, accent: number) => {
    const separator = syntax.includes(", ") ? -1 : syntax.indexOf(" ")
    if (separator === -1) return style(accent, syntax)
    return `${style(accent, syntax.slice(0, separator))}${style(2, syntax.slice(separator))}`
  }
  const section = (heading: string, rows: readonly Row[], accent: number) => {
    const pad = Math.max(...rows.map(([syntax]) => syntax.length))
    return [
      style(1, heading),
      ...rows.map(([syntax, description]) =>
        columns < 72
          ? `  ${renderSyntax(syntax, accent)}\n    ${description}`
          : `  ${renderSyntax(syntax, accent)}${" ".repeat(pad - syntax.length)}   ${description}`,
      ),
    ].join("\n")
  }
  const renderExample = (example: string) => {
    const [program, ...args] = example.split(" ")
    return `  ${style(2, "$")} ${style(32, program)} ${args
      .map((arg) => style(arg.startsWith("--") ? 36 : 34, arg))
      .join(" ")}`
  }
  const examples = (...commands: string[]) => [style(1, "Examples"), ...commands.map(renderExample)].join("\n")
  const helpHint = (prefix: string) =>
    `Run ${style(36, prefix)} ${style(2, "<command>")} ${style(36, "--help")} for command usage.`
  if (command === "bench")
    return `${[
      `${style(1, "trawl bench")}  Measure local health API latency and readiness.`,
      `Usage: trawl bench ${style(2, "[options]")}`,
      section(
        "Options",
        [
          ["--runs <n>", "Number of sequential checks (1–100, default: 20)."],
          ["--home <directory>", "Use a different local profile."],
          ["--timeout <ms>", "Deadline for each check (default: 3000)."],
          ["--format json", "Return structured results."],
          ["--output <path>", "Save results to a JSON file."],
          ["--help, -h", "Show this help."],
        ],
        36,
      ),
      examples("trawl bench --runs 20", "trawl bench --format json --output bench.json"),
      "The local server must already be running. No external pages are requested.",
    ].join("\n\n")}\n`
  const topic = Object.entries(topics).find(([name]) => name === command)?.[1]
  if (topic) {
    const row = topic.rows.find(([syntax]) => syntax.split(" ")[0] === action)
    if (row && command === "config" && action === "set") {
      const settingsRows: Row[] = settings.map((setting) => {
        const value =
          setting.choices?.join(" | ") ??
          (setting.kind === "boolean"
            ? "true | false"
            : setting.kind === "integer"
              ? `integer (${setting.min ?? 0}–${setting.max ?? 2147483647})`
              : setting.kind)
        const defaultValue = setting.secret ? "hidden" : setting.default || "(empty)"
        return [setting.name, `${value}; default: ${defaultValue}`]
      })
      return `${[
        `${style(1, "trawl config")} ${renderSyntax(row[0], 36)}\n\n  ${row[1]}`,
        "Run trawl config show to view the effective configuration.",
        examples("trawl config show", topic.example, "trawl config validate"),
        section("Settings", settingsRows, 34),
        section("Options", options, 36),
      ].join("\n\n")}\n`
    }
    if (row)
      return `${style(1, `trawl ${command}`)} ${renderSyntax(row[0], 36)}\n\n  ${row[1]}\n\n${section("Options", options, 36)}\n`
    const topicExamples =
      command === "server"
        ? examples(
            topic.example,
            "trawl server add production --url https://trawl.example.com",
            "trawl server use production",
          )
        : examples(topic.example)
    return `${style(1, `trawl ${command}`)}  ${topic.description}\n\nUsage: trawl ${command} ${style(2, "<command> [options]")}\n\n${section("Commands", topic.rows, 36)}\n\n${topicExamples}\n\n${helpHint(`trawl ${command}`)}\n`
  }
  const row = [...local, ...api].find(
    ([syntax]) => syntax.split(" ")[0] === (command === "upgrade" ? "update" : command),
  )
  if (row)
    return `${style(1, "trawl")} ${renderSyntax(row[0], 36)}\n\n  ${row[1]}\n\n${section("Options", options, 36)}\n`
  return `${[
    `${style(36, "TRAWL")}  Inspect HTTP responses and manage your local engine. ${style(2, `v${version}`)}`,
    `Usage: trawl ${style(2, "<command> [arguments] [options]")}`,
    section("Local engine", local, 36),
    section("Requests and API", api, 34),
    section("Options", options, 33),
    `${helpHint("trawl")}\nDocumentation: ${style(34, "https://docs.trawltools.com/getting-started/cli")}`,
  ].join("\n\n")}\n`
}

export function isCommandGroup(command: string | undefined) {
  return command !== undefined && Object.hasOwn(topics, command)
}
