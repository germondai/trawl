import { expect, test } from "bun:test"
import { stripVTControlCharacters } from "node:util"
import { formatError, formatLogLine, formatNotice, formatResult, terminalProgress } from "../src/terminal"

test("counts show a percentage bar and unknown totals do not invent a percentage", () => {
  let output = ""
  const display = terminalProgress((text) => {
    output += text
  }, 80)
  const report = display.track("TRAWL runtime")
  report({ phase: "checking" })
  report({ phase: "download", completed: 32, total: 64, unit: "bytes" })
  report({ phase: "download", completed: 64, total: 64, unit: "bytes" })
  display.finish()
  expect(output).toContain("Checking TRAWL runtime…")
  expect(output).toContain("[██████████░░░░░░░░░░] 50%")
  expect(output).toContain("[████████████████████] 100%")
  expect(output.endsWith("\n")).toBeTrue()
})

test("a transient progress line is erased rather than kept on completion", () => {
  let output = ""
  const display = terminalProgress((text) => {
    output += text
  }, 80)
  display.show("Starting TRAWL server…")
  display.finish(true)
  expect(output).toBe("\r\x1b[2KStarting TRAWL server…\r\x1b[2K")
  const completed = output
  display.finish(true)
  expect(output).toBe(completed)
})

test("terminal logs use bracket labels and preserve their messages", () => {
  const lines = [
    ["level=info scope=api event=server.start", "36", "[info]", "[info] [api] event=server.start"],
    ["level=warn scope=api event=config.changed", "33", "[warn]", "[warn] [api] event=config.changed"],
    ["level=error scope=api event=server.stop", "31", "[error]", "[error] [api] event=server.stop"],
    ["[runtime] Local server ready", "2", "[runtime]", "[runtime] Local server ready"],
  ] as const
  for (const [line, tone, prefix, expected] of lines) {
    expect(formatLogLine(line, false)).toBe(expected)
    const formatted = formatLogLine(line, true)
    expect(formatted).toStartWith(`\x1b[${tone}m${prefix}\x1b[0m`)
    expect(stripVTControlCharacters(formatted)).toBe(expected)
  }
  expect(formatLogLine("ordinary log message", true)).toBe("ordinary log message")
  expect(formatLogLine("hello\x1b[2Jworld", true)).toBe("helloworld")
})

test("human responses remove terminal controls and describe empty fields", () => {
  const text = formatResult("info", undefined, {
    version: "2.0.0",
    label: "\x1b]8;;https://example.test\x07",
    cache: {},
  })
  expect(text).toContain("Version: 2.0.0")
  expect(text).toContain("Cache: (none)")
  expect(text).not.toContain("\x1b")
  expect(text).not.toContain("\x07")
})

test("the local benchmark displays readiness and latency units", () => {
  const output = stripVTControlCharacters(
    formatResult(
      "bench",
      undefined,
      {
        runs: 20,
        ready: 20,
        latencyMs: { min: 0.12, p50: 0.2, p95: 0.5, max: 1.5, mean: 0.32 },
      },
      true,
    ),
  )
  expect(output).toContain("Local health benchmark")
  expect(output).toContain("20/20")
  expect(output).toContain("0.20 ms")
  expect(output).toContain("0.50 ms")
})

test("interactive errors emphasize the heading, expected value and help command", () => {
  const plain = formatError("Invalid port", false, "A whole number from 1 to 65535.")
  expect(plain).toBe(
    "Error: Invalid port\n\n  Expected: A whole number from 1 to 65535.\n  Run trawl config set --help for supported settings.",
  )
  const colored = formatError("Invalid port", true, "A whole number from 1 to 65535.")
  expect(colored).toContain("\x1b[1;31mError:\x1b[0m")
  expect(colored).toContain("\x1b[36mtrawl config set --help\x1b[0m")
  expect(formatError("Invalid \x1bvalue", false)).toBe("Error: Invalid value")
})

test("server responses highlight the active profile and successful changes", () => {
  const profiles = {
    default: "production",
    servers: [
      { name: "local", baseURL: "http://localhost:8191" },
      { name: "production", baseURL: "https://trawl.example.test" },
    ],
  }
  const plain = formatResult("server", "list", profiles)
  const colored = formatResult("server", "list", profiles, true)
  expect(stripVTControlCharacters(colored)).toBe(plain)
  expect(colored).toContain("\x1b[1;32m*\x1b[0m")
  expect(colored).toContain("\x1b[34mhttps://trawl.example.test\x1b[0m")
  const added = formatResult("server", "add", profiles.servers[1], true)
  expect(added).toContain("\x1b[1;32mServer added\x1b[0m")
  expect(stripVTControlCharacters(added)).toBe(formatResult("server", "add", profiles.servers[1]))
  expect(stripVTControlCharacters(added)).toContain("Name: production")
  expect(stripVTControlCharacters(added)).toContain("Address: https://trawl.example.test")
  expect(formatNotice("Installation complete.", true)).toBe("\x1b[32mInstallation complete.\x1b[0m\n")
  expect(formatNotice("Cancelled.", true, false)).toBe("\x1b[2mCancelled.\x1b[0m\n")
  expect(formatNotice("Installation complete.", false)).toBe("Installation complete.\n")
})

test("summary styling preserves the contents and does not inject remote terminal controls", () => {
  const value = { version: "2.0.0", uptime: 42, injected: "\x1b[31mvalue" }
  const plain = formatResult("doctor", undefined, value)
  const colored = formatResult("doctor", undefined, value, true)
  expect(stripVTControlCharacters(colored)).toBe(plain)
  expect(colored).toContain("\x1b[1mDoctor\x1b[0m")
  expect(colored).toContain("\x1b[2mVersion:\x1b[0m 2.0.0")
  expect(colored).not.toContain("\x1b[31mvalue")
})
