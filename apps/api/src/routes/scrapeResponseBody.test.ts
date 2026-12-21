import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { gzipSync } from "node:zlib"
import { BrowserSessions, type OrchestratorDeps } from "@trawl/tiers"
import { MetricsStore } from "../metrics"
import { serializeResponseBody } from "../responseBody"
import { scrapeRoute } from "./scrape"

const html = `<html><head><title>Listing</title></head><body>${"<p>ad row</p>".repeat(2_000)}</body></html>`
// Starts with the PDF magic and carries bytes that are not valid UTF-8.
const pdf = Uint8Array.from([...Buffer.from("%PDF-1.7\n"), 0x00, 0xff, 0xfe, 0x80, ...Array(4_000).fill(0x9c)])

const origin = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/doc.pdf") return new Response(pdf, { headers: { "content-type": "application/pdf" } })
    if (path === "/gzip")
      return new Response(gzipSync(html), {
        headers: { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip" },
      })
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
  },
})
const store = new MetricsStore()
const deps: OrchestratorDeps = {
  acquireBrowser: async () => {
    throw new Error("HTTP fixtures must not acquire a browser")
  },
  releaseBrowser: () => {},
  loadSession: async () => undefined,
  saveSession: async () => {},
  invalidateSession: async () => {},
}
const app = scrapeRoute(
  () => deps,
  () => true,
  store,
)
const scrape = async (path: string, extra: Record<string, unknown> = {}) => {
  const response = await app.handle(
    new Request("http://localhost/scrape", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: new URL(path, origin.url).href, maxTier: 1, ...extra }),
    }),
  )
  const text = await response.text()
  return { status: response.status, size: text.length, json: JSON.parse(text) }
}
// Legacy byte-array shapes: Bun Uint8Array JSON (numeric keys) or Buffer JSON (type/data).
const bytesOf = (body: unknown): Uint8Array => {
  const buffer = body as { type?: string; data?: number[] }
  if (buffer.type === "Buffer" && buffer.data) return Uint8Array.from(buffer.data)
  const record = body as Record<string, number>
  return Uint8Array.from(Object.keys(record).map((_, i) => record[String(i)] as number))
}

afterAll(() => {
  origin.stop(true)
  store.close()
})

describe("POST /scrape response body", () => {
  test("omits body for text pages so the page is not sent twice", async () => {
    const { status, size, json } = await scrape("/page")
    expect(status).toBe(200)
    expect(json.html).toContain("ad row")
    expect(json.body).toBeUndefined()
    expect(json.bodyEncoding).toBeUndefined()
    // The response is the HTML plus metadata, not the HTML plus a byte map of it.
    expect(size).toBeLessThan(html.length * 1.5)
  })

  test("omits the still-encoded bytes of a gzip page", async () => {
    const { json } = await scrape("/gzip")
    expect(json.html).toContain("ad row")
    expect(json.responseHeaders["content-encoding"]).toBe("gzip")
    expect(json.body).toBeUndefined()
  })

  test("keeps the legacy byte array for binary content by default", async () => {
    const { status, json } = await scrape("/doc.pdf")
    expect(status).toBe(200)
    expect(json.html).toBe("")
    expect(json.contentType).toBe("application/pdf")
    expect(bytesOf(json.body)).toEqual(pdf)
  })

  test("responseBody raw restores the byte array for text pages", async () => {
    const { json } = await scrape("/page", { responseBody: "raw" })
    expect(new TextDecoder().decode(bytesOf(json.body))).toBe(html)
  })

  test("responseBody base64 returns compact, exact bytes", async () => {
    const { size, json } = await scrape("/doc.pdf", { responseBody: "base64" })
    expect(json.bodyEncoding).toBe("base64")
    expect(typeof json.body).toBe("string")
    expect(new Uint8Array(Buffer.from(json.body, "base64"))).toEqual(pdf)
    expect(size).toBeLessThan(pdf.length * 1.5)
  })

  test("rejects an unknown responseBody mode before scraping", async () => {
    const { status, json } = await scrape("/page", { responseBody: "hex" })
    expect(status).toBe(400)
    expect(json.error).toContain("responseBody must be one of")
  })
})

test("POST /sessions/:id/scrape applies the body modes to a session result", async () => {
  const sessions = new BrowserSessions(deps)
  const options = spyOn(sessions, "options").mockReturnValue({})
  const proxy = spyOn(sessions, "publicNetworkProxy").mockReturnValue(undefined)
  // The session result is controlled here; browser execution is covered by the session suite.
  const use = spyOn(sessions, "use").mockResolvedValue({
    url: "https://example.test/",
    html,
    body: Buffer.from(html),
    cookies: [],
    userAgent: "fixture-agent",
    statusCode: 200,
    tier: 3,
    sessionCached: false,
    timings: [],
    totalMs: 1,
    proxyUsed: false,
  })
  const sessionApp = scrapeRoute(
    () => ({ ...deps, sessions }),
    () => true,
    store,
  )
  try {
    for (const responseBody of [undefined, "raw", "base64"]) {
      const response = await sessionApp.handle(
        new Request("http://localhost/sessions/account/scrape", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: "https://example.test/", responseBody, detectWaf: false }),
        }),
      )
      expect(response.status).toBe(200)
      const json = await response.json()
      expect(json.html).toBe(html)
      if (responseBody === "base64") {
        expect(json.bodyEncoding).toBe("base64")
        expect(Buffer.from(json.body, "base64").toString()).toBe(html)
      } else {
        expect(json.bodyEncoding).toBeUndefined()
        if (responseBody === "raw") expect(bytesOf(json.body)).toEqual(Buffer.from(html))
        else expect(json.body).toBeUndefined()
      }
    }
    expect(use.mock.calls.map(([id]) => id)).toEqual(["account", "account", "account"])
  } finally {
    use.mockRestore()
    proxy.mockRestore()
    options.mockRestore()
    await sessions.shutdown()
  }
})

describe("serializeResponseBody", () => {
  const result = { html: "", body: Buffer.from([1, 2, 3]) }

  test("leaves results without a body alone", () => {
    expect(serializeResponseBody({ html: "<p>x</p>" })).toEqual({ html: "<p>x</p>" })
  })

  test("base64-encodes only the viewed bytes of a subarray", () => {
    const backing = Uint8Array.from([9, 9, 1, 2, 3, 9])
    expect(serializeResponseBody({ html: "", body: backing.subarray(2, 5) }, "base64").body).toBe("AQID")
  })

  test("keeps Buffer bodies in their legacy JSON shape", () => {
    expect(JSON.parse(JSON.stringify(serializeResponseBody(result)))).toEqual({
      html: "",
      body: { type: "Buffer", data: [1, 2, 3] },
    })
  })
})
