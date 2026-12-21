import { describe, expect, test } from "bun:test"
import type { BlockedEvidence, HealthResponse, PoolStats, ScrapeResponse, StatsResponse } from "../../types/src/api"
import { Trawl, TrawlError } from "../src/index"
import { isCookie, isSession } from "../src/responses"

const page: ScrapeResponse = {
  url: "https://target.example/article",
  html: "<article>Owned content</article>",
  statusCode: 200,
  cookies: [],
  userAgent: "owned-agent",
  tier: 3,
  sessionCached: false,
  timings: [{ tier: 3, status: "success", durationMs: 1 }],
  totalMs: 1,
}

const detailed: ScrapeResponse = {
  ...page,
  requestId: "owned-request",
  waf: { engine: "wafmeow", version: "3.1.0", state: "complete", products: [] },
  cookies: [
    { name: "owned", value: "value", domain: "target.example", path: "/", expires: -1, httpOnly: true, secure: true },
  ],
  timings: [{ tier: 3, status: "success", durationMs: 1, captchas: [{ kind: "altcha", outcome: "solved" }] }],
  captchasSolved: ["altcha"],
  captchaDiagnostics: [{ kind: "altcha", status: "solved" }],
  proxyUsed: false,
  body: { "0": 72, "1": 105 },
  responseHeaders: { "content-type": "text/html" },
  contentType: "text/html",
  screenshot: "aGVsbG8=",
  consoleLogs: [{ level: "INFO", message: "Owned", timestamp: 1, source: "log" }],
  networkLogs: [
    {
      name: page.url,
      entryType: "navigation",
      startTime: 0,
      duration: 1,
      initiatorType: "document",
      transferSize: null,
      encodedBodySize: 0,
      decodedBodySize: null,
    },
  ],
  redirectChain: [page.url],
  capturedResponses: [
    { url: page.url, status: 200, headers: {}, body: null, base64Encoded: false, truncated: false, error: "Unread" },
  ],
  mhtml: "MIME-Version: 1.0",
  certificateError: "self-signed certificate",
  favicons: [{ url: "https://target.example/favicon.ico", error: "Unavailable" }],
}

const clientFor = (data: unknown, status = 200) => new Trawl({ fetch: async () => Response.json(data, { status }) })

const pool: PoolStats = { total: 1, available: 1, busy: 0, stalled: 0, live: 1, restarts: 0, avgRestarts: 0 }
const health: HealthResponse = { status: "ok", uptime: 1, pool }
const stats: StatsResponse = { browsers: 1, available: 1, busy: 0, stalled: 0, live: 1, restarts: 0, headful: null }

describe("SDK response boundary", () => {
  test("accepts legacy responses, nullable capture fields and unknown future fields", async () => {
    expect(await clientFor(page).scrape({ url: page.url })).toEqual(page)
    const bodies: NonNullable<ScrapeResponse["body"]>[] = [
      { "0": 72, "1": 105 },
      { type: "Buffer", data: [72, 105] },
    ]
    for (const body of bodies) {
      expect((await clientFor({ ...page, body }).scrape({ url: page.url })).body).toEqual(body)
    }
    const encoded = { ...page, body: "SGk=", bodyEncoding: "base64" as const }
    expect(await clientFor(encoded).scrape({ url: page.url, responseBody: "base64" })).toEqual(encoded)
    const data = { ...detailed, futureMetadata: { enabled: true } }
    expect(await clientFor(data).inspect({ url: page.url })).toMatchObject(data)
    expect(await clientFor(page).inspect({ url: page.url })).toEqual({
      ...page,
      consoleLogs: [],
      networkLogs: [],
      redirectChain: [],
    })
  })

  test.each([
    { name: "missing timing fields", patch: { timings: [{}] } },
    { name: "unknown timing tier", patch: { timings: [{ tier: 5, status: "success", durationMs: 1 }] } },
    { name: "unknown timing status", patch: { timings: [{ tier: 3, status: "unknown", durationMs: 1 }] } },
    { name: "invalid timing duration", patch: { timings: [{ tier: 3, status: "success", durationMs: "1" }] } },
    { name: "invalid timing reason", patch: { timings: [{ ...page.timings[0], reason: false }] } },
    { name: "malformed WAF metadata", patch: { waf: {} } },
    { name: "malformed solved CAPTCHAs", patch: { captchasSolved: [3] } },
    { name: "malformed CAPTCHA diagnostics", patch: { captchaDiagnostics: [{ kind: "altcha", status: 1 }] } },
    { name: "invalid proxy flag", patch: { proxyUsed: "false" } },
    { name: "invalid navigation bytes", patch: { body: { "0": "72" } } },
    { name: "out-of-range Buffer bytes", patch: { body: { type: "Buffer", data: [256] } } },
    { name: "base64 body without its encoding", patch: { body: "SGk=" } },
    { name: "byte-array body marked base64", patch: { body: { "0": 72 }, bodyEncoding: "base64" } },
    { name: "unknown body encoding", patch: { body: "SGk=", bodyEncoding: "hex" } },
    { name: "invalid response headers", patch: { responseHeaders: { "content-type": ["text/html"] } } },
    { name: "invalid content type", patch: { contentType: null } },
    { name: "invalid screenshot", patch: { screenshot: 1 } },
    { name: "invalid archive", patch: { mhtml: {} } },
    { name: "invalid certificate error", patch: { certificateError: true } },
    { name: "malformed console entry", patch: { consoleLogs: [{ ...detailed.consoleLogs?.[0], level: "trace" }] } },
    { name: "malformed network entry", patch: { networkLogs: [{ ...detailed.networkLogs?.[0], duration: "1" }] } },
    { name: "invalid redirect URL", patch: { redirectChain: [null] } },
    {
      name: "malformed captured response",
      patch: { capturedResponses: [{ ...detailed.capturedResponses?.[0], body: {} }] },
    },
    { name: "malformed favicon", patch: { favicons: [{ url: page.url, data: 1 }] } },
  ])("rejects $name before exposing typed scrape data", async ({ patch }) => {
    await expect(clientFor({ ...page, ...patch }).scrape({ url: page.url })).rejects.toMatchObject({
      kind: "protocol",
      status: 200,
    })
  })

  test("inspection rejects malformed array elements", async () => {
    await expect(clientFor({ ...page, consoleLogs: [null] }).inspect({ url: page.url })).rejects.toMatchObject({
      kind: "protocol",
    })
  })

  test("content responses validate optional metadata and preserve null extraction values", async () => {
    const metadata = { url: page.url, statusCode: 200, tier: 1 as const, contentType: "text/html", totalMs: 1 }
    const read = {
      ...metadata,
      text: "Owned",
      title: "Title",
      format: "text" as const,
      characters: 5,
      truncated: false,
    }
    const extract = { ...metadata, items: [{ title: null }], matched: 1, truncated: false }
    expect(await clientFor(read).read({ url: page.url })).toEqual(read)
    expect(await clientFor(extract).extract({ url: page.url, fields: { title: { selector: "h1" } } })).toEqual(extract)
    await expect(clientFor({ ...read, byline: 1 }).read({ url: page.url })).rejects.toMatchObject({ kind: "protocol" })
    await expect(clientFor({ ...read, format: ["text"] }).read({ url: page.url })).rejects.toMatchObject({
      kind: "protocol",
    })
    await expect(
      clientFor({ ...extract, waf: {} }).extract({ url: page.url, fields: { title: { selector: "h1" } } }),
    ).rejects.toMatchObject({ kind: "protocol" })
  })

  test("error metadata uses the same guards and keeps the original untyped envelope", async () => {
    const blockedEvidence: BlockedEvidence = {
      tier: 3,
      status: "blocked",
      url: page.url,
      html: "Owned challenge",
      reason: "persistent",
      statusCode: 403,
      htmlTruncated: false,
      screenshot: "aGVsbG8=",
    }
    const data = { error: "Blocked", timings: detailed.timings, blockedEvidence, waf: detailed.waf }
    const error = await clientFor(data, 500)
      .scrape({ url: page.url })
      .catch((error: unknown) => error)
    expect(error).toBeInstanceOf(TrawlError)
    expect(error).toMatchObject({ kind: "api", data, timings: data.timings, blockedEvidence, waf: data.waf })
    for (const patch of [
      { timings: [{}] },
      { timings: [{ ...page.timings[0], captchas: [{ kind: "altcha", outcome: "unknown" }] }] },
      { blockedEvidence: {} },
      { blockedEvidence: { ...blockedEvidence, tier: 1 } },
      { blockedEvidence: { ...blockedEvidence, screenshot: true } },
      { waf: {} },
    ]) {
      const envelope = { error: "Blocked", ...patch }
      const malformed = new TrawlError("Blocked", { kind: "api", data: envelope })
      expect(malformed.data).toBe(envelope)
      expect(malformed.timings).toBeUndefined()
      expect(malformed.blockedEvidence).toBeUndefined()
      expect(malformed.waf).toBeUndefined()
    }
  })

  test("session and cookie guards accept session expiry but reject malformed optional fields", () => {
    expect(isCookie(detailed.cookies[0])).toBe(true)
    expect(isCookie({ ...detailed.cookies[0], sameSite: false })).toBe(false)
    const session = { id: "owned", createdAt: 1, expiresAt: 2, busy: false, keepPage: false }
    expect(isSession(session)).toBe(true)
    expect(isSession({ ...session, publicOnly: "false" })).toBe(false)
  })

  test("accepts legacy optional health/stats fields and nullable memory readings", async () => {
    expect(await clientFor(health).health()).toEqual(health)
    expect(await clientFor(stats).stats()).toEqual(stats)
    const current: HealthResponse = {
      ...health,
      pool: { ...pool, sleeping: 0, queueDepth: 0, longestBusyMs: 0, draining: false },
      memory: {
        currentBytes: null,
        limitBytes: null,
        recommendedLimitBytes: 1024,
        underProvisioned: false,
        oomEvents: 0,
        oomKills: 0,
      },
    }
    expect(await clientFor(current).health()).toEqual(current)
    const headful = { ...stats, headful: { ...stats, queueDepth: 0, longestBusyMs: 0, draining: false } }
    expect(await clientFor(headful).stats()).toEqual(headful)
  })

  test.each([
    { name: "missing health pool counters", endpoint: "health", data: { ...health, pool: {} } },
    { name: "invalid health pool counter", endpoint: "health", data: { ...health, pool: { ...pool, total: "1" } } },
    {
      name: "invalid optional health pool field",
      endpoint: "health",
      data: { ...health, pool: { ...pool, acquired: "1" } },
    },
    { name: "incomplete memory readings", endpoint: "health", data: { ...health, memory: {} } },
    {
      name: "invalid optional memory field",
      endpoint: "health",
      data: {
        ...health,
        memory: {
          currentBytes: null,
          limitBytes: null,
          recommendedLimitBytes: 1024,
          underProvisioned: false,
          oomEvents: 0,
          oomKills: 0,
          workingSetBytes: "0",
        },
      },
    },
    { name: "missing summary counters", endpoint: "stats", data: { browsers: 1, headful: null } },
    { name: "incomplete headful summary", endpoint: "stats", data: { ...stats, headful: {} } },
    { name: "invalid optional summary flag", endpoint: "stats", data: { ...stats, draining: "false" } },
  ])("rejects $name", async ({ endpoint, data }) => {
    const client = clientFor(data)
    await expect(endpoint === "health" ? client.health() : client.stats()).rejects.toMatchObject({ kind: "protocol" })
  })
})
