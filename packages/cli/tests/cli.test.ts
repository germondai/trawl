import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { runtimePaths, startControl } from "@trawl/runtime"
import { runCli } from "../src/cli"

function capture() {
  let stdout = "",
    stderr = ""
  return {
    io: {
      out: (v: string) => {
        stdout += v
      },
      err: (v: string) => {
        stderr += v
      },
      input: async () => "{}",
    },
    result: () => ({ stdout, stderr }),
  }
}
test("help does not start a server or require a local browser", async () => {
  const c = capture()
  expect(await runCli(["--help"], c.io)).toBe(0)
  expect(c.result().stdout).toContain("Usage: trawl")
  expect(c.result().stdout).toMatch(/[^\n]\n$/)
  expect(c.result().stderr).toBe("")
})
test("server logs preserve raw and JSON output while highlighting the interactive view", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-logs-"))
  const rawLog = "[runtime] Starting\nlevel=info scope=api event=ready\n"
  try {
    await mkdir(join(home, "logs"))
    await writeFile(runtimePaths(home).log, rawLog)
    const raw = capture()
    expect(await runCli(["server", "logs", "--home", home], raw.io)).toBe(0)
    expect(raw.result().stdout).toBe(rawLog)
    const terminal = capture()
    expect(await runCli(["server", "logs", "--home", home], { ...terminal.io, interactive: true })).toBe(0)
    expect(stripVTControlCharacters(terminal.result().stdout)).toBe("[runtime] Starting\n[info] [api] event=ready\n")
    const json = capture()
    expect(await runCli(["server", "logs", "--home", home, "--format", "json"], json.io)).toBe(0)
    expect(JSON.parse(json.result().stdout)).toEqual({ log: rawLog })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
test("server start replaces the transient status with the final ready message", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-start-progress-"))
  const close = await startControl(runtimePaths(home), { baseURL: "http://127.0.0.1:8191", owner: "cli" }, () => {})
  try {
    const terminal = capture()
    expect(
      await runCli(["server", "start", "--home", home], { ...terminal.io, interactive: true, terminalColumns: 100 }),
    ).toBe(0)
    expect(terminal.result().stderr).toBe("\r\x1b[2KStarting TRAWL server…\r\x1b[2K")
    expect(stripVTControlCharacters(terminal.result().stdout)).toBe("TRAWL server is ready at http://127.0.0.1:8191.\n")
  } finally {
    await close()
    await rm(home, { recursive: true, force: true })
  }
})
test.skipIf(process.platform === "win32")(
  "foreground logs keep stdout and stderr distinct in the terminal",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "trawl-cli-serve-logs-"))
    const env = {
      TERM: process.env.TERM,
      NO_COLOR: process.env.NO_COLOR,
      TRAWL_RUNTIME_EXECUTABLE: process.env.TRAWL_RUNTIME_EXECUTABLE,
    }
    const paths = runtimePaths(home)
    const executable = join(paths.runtime, "trawl-server")
    try {
      await mkdir(paths.runtime)
      await writeFile(
        executable,
        "#!/bin/sh\nprintf '%s\\n' 'level=info scope=api event=ready'\nprintf '%s\\n' 'level=warn scope=api event=closing' >&2\n",
        { mode: 0o700 },
      )
      process.env.TERM = "xterm-256color"
      delete process.env.NO_COLOR
      process.env.TRAWL_RUNTIME_EXECUTABLE = executable
      const terminal = capture()
      expect(await runCli(["serve", "--home", home], { ...terminal.io, interactive: true })).toBe(0)
      expect(terminal.result().stdout).toContain("\x1b[36m[info]\x1b[0m")
      expect(terminal.result().stderr).toContain("\x1b[33m[warn]\x1b[0m")
      const json = capture()
      expect(await runCli(["serve", "--home", home, "--format", "json"], json.io)).toBe(0)
      const messages = json
        .result()
        .stdout.trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      expect(messages).toContainEqual({ stream: "stdout", message: "level=info scope=api event=ready" })
      expect(messages).toContainEqual({ stream: "stderr", message: "level=warn scope=api event=closing" })
    } finally {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(home, { recursive: true, force: true })
    }
  },
)
test("bench measures bounded local health requests independently of server selection", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-bench-"))
  let count = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      expect(new URL(request.url).pathname).toBe("/health")
      count++
      return Response.json(
        {
          status: count === 2 ? "starting" : "ok",
          uptime: 1,
          pool: { total: 1, available: 1, busy: 0, stalled: 0, live: 1, restarts: 0, avgRestarts: 0 },
        },
        { status: count === 2 ? 503 : 200 },
      )
    },
  })
  const close = await startControl(runtimePaths(home), { baseURL: server.url.href, owner: "cli" }, () => {})
  try {
    expect(
      await runCli(["server", "add", "production", "--url", "https://example.test", "--home", home], capture().io),
    ).toBe(0)
    expect(await runCli(["server", "use", "production", "--home", home], capture().io)).toBe(0)
    const c = capture()
    expect(await runCli(["bench", "--home", home, "--runs", "3", "--format", "json"], c.io)).toBe(0)
    const result = JSON.parse(c.result().stdout)
    expect(result.runs).toBe(3)
    expect(result.ready).toBe(2)
    expect(result.latencyMs.min).toBeLessThanOrEqual(result.latencyMs.p50)
    expect(result.latencyMs.p50).toBeLessThanOrEqual(result.latencyMs.p95)
    expect(result.latencyMs.p95).toBeLessThanOrEqual(result.latencyMs.max)
    expect(count).toBe(3)
    for (const args of [["--runs", "101"], ["https://example.test"], ["--server", "production"]]) {
      expect(await runCli(["bench", "--home", home, ...args], capture().io)).toBe(2)
    }
    expect(count).toBe(3)
  } finally {
    await close()
    await server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
})
test("validates and saves configuration without exposing secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "trawl-cli-"))
  try {
    const c = capture()
    expect(await runCli(["config", "set", "STT_API_KEY", "test-private-value", "--home", root], c.io)).toBe(0)
    expect(c.result().stdout).not.toContain("test-private-value")
    const bad = capture()
    expect(await runCli(["config", "set", "PORT", "0", "--home", root], bad.io)).toBe(2)
    expect(bad.result().stderr).toContain("A whole number from 1 to 65535.")
    const terminal = capture()
    expect(
      await runCli(["config", "set", "PORT", "99999", "--home", root], { ...terminal.io, interactive: true }),
    ).toBe(2)
    expect(stripVTControlCharacters(terminal.result().stderr)).toContain("Expected: A whole number from 1 to 65535.")
    const json = capture()
    expect(await runCli(["config", "set", "PORT", "99999", "--home", root, "--format", "json"], json.io)).toBe(2)
    expect(JSON.parse(json.result().stderr).error.message).toContain("A whole number from 1 to 65535.")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test("API commands share SDK transport and return structured output", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-api-"))
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      expect(new URL(request.url).pathname).toBe("/scrape")
      const body = await request.json()
      return Response.json({
        url: body.url,
        html: "owned",
        cookies: [],
        statusCode: 200,
        userAgent: "fixture",
        tier: 1,
        timings: [],
        totalMs: 1,
        sessionCached: false,
      })
    },
  })
  try {
    const c = capture()
    expect(
      await runCli(
        ["scrape", "https://target.example", "--server", `http://127.0.0.1:${server.port}`, "--home", home],
        c.io,
      ),
    ).toBe(0)
    expect(JSON.parse(c.result().stdout).html).toBe("owned")
  } finally {
    await server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
})

test("session eval preserves the server budget in request JSON", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-api-"))
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      expect(new URL(request.url).pathname).toBe("/sessions/owned/eval")
      expect(await request.json()).toEqual({ expression: "2+2", maxTimeout: 1000 })
      return Response.json({ value: 4 })
    },
  })
  try {
    const captureResult = capture()
    expect(
      await runCli(
        ["sessions", "eval", "owned", "--options", "-", "--server", `http://127.0.0.1:${server.port}`, "--home", home],
        {
          ...captureResult.io,
          input: async () => JSON.stringify({ expression: "2+2", maxTimeout: 1000 }),
        },
      ),
    ).toBe(0)
    expect(captureResult.result().stdout.trim()).toBe("4")
  } finally {
    await server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
})

test("session deletion returns valid JSON", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-api-"))
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      expect(request.method).toBe("DELETE")
      return Response.json({ status: "ok" })
    },
  })
  try {
    const c = capture()
    expect(
      await runCli(
        ["sessions", "destroy", "owned", "--server", `http://127.0.0.1:${server.port}`, "--home", home],
        c.io,
      ),
    ).toBe(0)
    expect(JSON.parse(c.result().stdout)).toEqual({ status: "ok" })
  } finally {
    await server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
})

test("cancelled API commands return the conventional interrupt code", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-cancel-"))
  const c = capture()
  try {
    expect(await runCli(["health", "--home", home], { ...c.io, signal: AbortSignal.abort() })).toBe(130)
    expect(c.result().stderr).toBe("Command cancelled\n")
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("declining automatic setup leaves the runtime untouched", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-install-"))
  const c = capture()
  const questions: string[] = []
  try {
    expect(
      await runCli(["install", "--home", home], {
        ...c.io,
        confirm: async (question) => {
          questions.push(question)
          return false
        },
      }),
    ).toBe(0)
    expect(questions).toHaveLength(1)
    expect(questions[0]).toContain("Download and install the TRAWL runtime")
    expect(JSON.parse(c.result().stdout)).toEqual({ cancelled: true })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("terminal setup prints a readable cancellation and respects explicit JSON", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-terminal-"))
  try {
    const terminal = capture()
    const json = capture()
    const confirm = async () => false
    expect(await runCli(["install", "--home", home], { ...terminal.io, interactive: true, confirm })).toBe(0)
    expect(stripVTControlCharacters(terminal.result().stdout)).toBe("Runtime installation cancelled.\n")
    expect(
      await runCli(["install", "--home", home, "--format", "json"], { ...json.io, interactive: true, confirm }),
    ).toBe(0)
    expect(JSON.parse(json.result().stdout)).toEqual({ cancelled: true })
    expect(json.result().stderr).toBe("")
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("terminal server status is readable and JSON preserves the schema", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-format-"))
  try {
    const terminal = capture()
    const json = capture()
    const invalid = capture()
    expect(await runCli(["server", "status", "--home", home], { ...terminal.io, interactive: true })).toBe(0)
    expect(stripVTControlCharacters(terminal.result().stdout)).toBe("TRAWL server is stopped.\n")
    expect(await runCli(["server", "status", "--home", home, "--format", "json"], json.io)).toBe(0)
    expect(JSON.parse(json.result().stdout)).toEqual({ running: false })
    expect(await runCli(["server", "invalid", "--home", home, "--format", "json"], invalid.io)).toBe(2)
    expect(invalid.result().stdout).toBe("")
    expect(JSON.parse(invalid.result().stderr)).toEqual({
      error: { kind: "cli", message: "Unknown server command" },
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("bare groups show contextual help before reading local configuration", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-help-"))
  try {
    for (const [group, action] of Object.entries({
      server: "restart",
      config: "validate",
      browser: "repair",
      runtime: "install",
      service: "uninstall",
      sessions: "destroy",
    })) {
      const result = capture()
      expect(await runCli([group, "--home", home], result.io)).toBe(0)
      expect(result.result().stdout).toContain(`Usage: trawl ${group}`)
      expect(result.result().stdout).toContain(action)
      expect(result.result().stdout).toContain("Examples\n  $ trawl ")
      expect(result.result().stderr).toBe("")
    }
    const config = capture()
    expect(await runCli(["config", "set", "--help"], config.io)).toBe(0)
    expect(config.result().stdout).toContain("trawl config show")
    expect(config.result().stdout).toContain("default: 8191")
    expect(config.result().stdout).toContain("integer (1–65535)")
    expect(config.result().stdout).toMatch(/[^\n]\n$/)
    const action = capture()
    expect(await runCli(["server", "start", "--help", "--format", "json"], action.io)).toBe(0)
    expect(JSON.parse(action.result().stdout).help).toContain("trawl server start")
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("TRAWL_SERVER selects the API and --server overrides it", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-cli-server-"))
  const previous = process.env.TRAWL_SERVER
  const makeServer = (version: string) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ msg: "TRAWL is ready!", version, uptime: 1 }),
    })
  const first = makeServer("2.0.0")
  const second = makeServer("2.1.0")
  try {
    process.env.TRAWL_SERVER = first.url.href
    const fallback = capture()
    expect(await runCli(["info", "--home", home, "--format", "json"], fallback.io)).toBe(0)
    expect(JSON.parse(fallback.result().stdout).version).toBe("2.0.0")

    const override = capture()
    expect(await runCli(["info", "--home", home, "--server", second.url.href, "--format", "json"], override.io)).toBe(0)
    expect(JSON.parse(override.result().stdout).version).toBe("2.1.0")
  } finally {
    if (previous === undefined) delete process.env.TRAWL_SERVER
    else process.env.TRAWL_SERVER = previous
    await first.stop(true)
    await second.stop(true)
    await rm(home, { recursive: true, force: true })
  }
})

test("named servers persist per home and select the API without forwarding the local token", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-profiles-"))
  const otherHome = await mkdtemp(join(tmpdir(), "trawl-profiles-other-"))
  const previousServer = process.env.TRAWL_SERVER
  const previousKey = process.env.TRAWL_API_KEY
  const token = "fixture-local-token-000000000000000000000"
  const makeServer = (version: string, authorization: string | null) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        expect(request.headers.get("authorization")).toBe(authorization)
        return Response.json({ msg: "TRAWL is ready!", version, uptime: 1 })
      },
    })
  const local = makeServer("2.0.0", `Bearer ${token}`)
  const production = makeServer("2.1.0", null)
  const staging = makeServer("2.2.0", null)
  let close: (() => Promise<void>) | undefined
  const execute = async (args: string[], root = home) => {
    const captured = capture()
    const code = await runCli([...args, "--home", root, "--format", "json"], captured.io)
    expect(captured.result().stderr).toBe("")
    expect(code).toBe(0)
    return JSON.parse(captured.result().stdout)
  }
  try {
    delete process.env.TRAWL_SERVER
    delete process.env.TRAWL_API_KEY
    close = await startControl(runtimePaths(home), { baseURL: local.url.href, owner: "cli" }, () => {})
    await execute(["config", "set", "METRICS_DASHBOARD_TOKEN", token])

    expect(await execute(["server", "list"])).toEqual({
      default: "local",
      servers: [{ name: "local", baseURL: local.url.href }],
    })
    await Promise.all([
      execute(["server", "add", "Production", "--url", production.url.href]),
      execute(["server", "add", "staging", "--url", staging.url.href]),
    ])
    expect(await execute(["server", "use", "production"])).toEqual({ default: "production" })
    const list = await execute(["server", "list"])
    expect(list.default).toBe("production")
    expect(list.servers).toHaveLength(3)
    expect(list.servers).toContainEqual({ name: "production", baseURL: production.url.origin })
    expect(list.servers).toContainEqual({ name: "staging", baseURL: staging.url.origin })
    expect((await execute(["server", "list"], otherHome)).default).toBe("local")

    expect((await execute(["info"])).version).toBe("2.1.0")
    process.env.TRAWL_SERVER = "staging"
    expect((await execute(["info"])).version).toBe("2.2.0")
    expect((await execute(["info", "--server", "Production"])).version).toBe("2.1.0")
    expect((await execute(["info", "--server", production.url.href])).version).toBe("2.1.0")
    expect((await execute(["info", "--server", "localhost"])).version).toBe("2.0.0")
    expect((await execute(["server", "status"])).baseURL).toBe(local.url.href)
    delete process.env.TRAWL_SERVER

    const terminal = capture()
    expect(await runCli(["server", "list", "--home", home], { ...terminal.io, interactive: true })).toBe(0)
    expect(stripVTControlCharacters(terminal.result().stdout)).toContain("Servers (default: production)")
    expect(stripVTControlCharacters(terminal.result().stdout)).toContain("* production")
    expect(await execute(["server", "remove", "production"])).toEqual({ removed: "production", default: "local" })
    expect((await execute(["info"])).version).toBe("2.0.0")
    expect(await execute(["server", "use", "localhost"])).toEqual({ default: "local" })
  } finally {
    if (previousServer === undefined) delete process.env.TRAWL_SERVER
    else process.env.TRAWL_SERVER = previousServer
    if (previousKey === undefined) delete process.env.TRAWL_API_KEY
    else process.env.TRAWL_API_KEY = previousKey
    await close?.()
    await Promise.all([local.stop(true), production.stop(true), staging.stop(true)])
    await rm(home, { recursive: true, force: true })
    await rm(otherHome, { recursive: true, force: true })
  }
})

test("invalid server profile changes leave the saved selection intact", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-profile-invalid-"))
  const execute = async (...args: string[]) => {
    const captured = capture()
    const code = await runCli([...args, "--home", home, "--format", "json"], captured.io)
    return { code, ...captured.result() }
  }
  try {
    expect((await execute("server", "add", "production", "--url", "https://example.test/api")).code).toBe(0)
    expect((await execute("server", "use", "production")).code).toBe(0)
    for (const args of [
      ["server", "add", "local", "--url", "https://example.test"],
      ["server", "add", "localhost", "--url", "https://example.test"],
      ["server", "add", "Production", "--url", "https://example.test"],
      ["server", "add", "invalid name", "--url", "https://example.test"],
      ["server", "add", "invalid", "--url", "file:///tmp/file"],
      ["server", "add", "invalid", "--url", "https://fixture:private@example.test"],
      ["server", "add", "invalid", "--url", "https://example.test?query=1"],
      ["server", "add", "invalid"],
      ["server", "remove", "local"],
      ["server", "remove", "missing"],
      ["server", "use", "missing"],
      ["info", "--server", "missing"],
    ]) {
      const result = await execute(...args)
      expect(result.code).toBe(2)
      expect(JSON.parse(result.stderr).error.kind).toBe("cli")
      expect(result.stderr).not.toContain("private@example.test")
    }
    const list = await execute("server", "list")
    expect(JSON.parse(list.stdout)).toEqual({
      default: "production",
      servers: [
        { name: "local", baseURL: "http://localhost:8191" },
        { name: "production", baseURL: "https://example.test/api" },
      ],
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
