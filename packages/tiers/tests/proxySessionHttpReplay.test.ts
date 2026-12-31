import { describe, expect, test } from "bun:test"
import type { BrowserHandle } from "@trawl/browser"
import type { Cookie, SessionData } from "@trawl/types"
import { type OrchestratorDeps, scrape } from "../src/orchestrator"
import { ProxyPool, proxyIdentity } from "../src/utils/proxyRotator"

const wall = "<html><title>Just a moment...</title><script>window._cf_chl_opt={}</script></html>"

function clearance(domain = "127.0.0.1", extra: Partial<Cookie> = {}): Cookie {
  return {
    name: "cf_clearance",
    value: "verified",
    domain,
    path: "/",
    expires: Date.now() / 1000 + 3600,
    secure: domain !== "127.0.0.1",
    httpOnly: true,
    ...extra,
  }
}

function genericCookie(domain = "fixture.example"): Cookie {
  return {
    name: "session",
    value: "verified",
    domain,
    path: "/",
    expires: Date.now() / 1000 + 3600,
    secure: true,
    httpOnly: true,
  }
}

function fixtureHandle(): BrowserHandle {
  return {
    id: 1,
    lease: 1,
    headful: false,
    fingerprint: { userAgent: "fixture-agent", platform: "Linux x86_64", locale: "en-US", timezone: "UTC" },
  } as BrowserHandle
}

function unusedDeps(overrides: Partial<OrchestratorDeps> = {}): OrchestratorDeps {
  return {
    acquireBrowser: async () => {
      throw new Error("browser should not be acquired")
    },
    releaseBrowser: () => {},
    loadSession: async () => undefined,
    saveSession: async () => {},
    invalidateSession: async () => {},
    ...overrides,
  }
}

function startProxy() {
  const requests: { url: string; method: string; cookie: string | null }[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({ url: request.url, method: request.method, cookie: request.headers.get("cookie") })
      const headers = new Headers(request.headers)
      headers.delete("host")
      headers.set("x-via-proxy", "yes")
      const init: RequestInit = { method: request.method, headers, redirect: "manual" }
      if (request.method !== "GET" && request.method !== "HEAD") init.body = await request.arrayBuffer()
      const response = await fetch(request.url, init)
      return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers })
    },
  })
  return { server, url: `http://127.0.0.1:${server.port}`, requests }
}

function proxiedOrigin() {
  let directRequests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.headers.get("x-via-proxy") !== "yes") {
        directRequests++
        return new Response(wall, { status: 403, headers: { "content-type": "text/html" } })
      }
      const cookie = request.headers.get("cookie")
      if (!cookie?.includes("cf_clearance=verified")) {
        return new Response(wall, { status: 403, headers: { "content-type": "text/html" } })
      }
      return new Response("<html><body>proxied replay ok</body></html>", {
        headers: { "content-type": "text/html" },
      })
    },
  })
  return { server, origin: `http://127.0.0.1:${server.port}`, direct: () => directRequests }
}

describe("proxy-bound HTTP session replay", () => {
  test("replays a cached proxy clearance over Tier 1 through the same HTTP proxy", async () => {
    const target = proxiedOrigin()
    const proxy = startProxy()
    const url = `${target.origin}/`
    const cache = new Map<string, SessionData>()
    let checkouts = 0
    const deps = unusedDeps({
      acquireBrowser: async () => {
        checkouts++
        return fixtureHandle()
      },
      loadSession: async (key) => cache.get(key),
      saveSession: async (key, data) => {
        cache.set(key, structuredClone(data))
      },
      invalidateSession: async (key) => {
        cache.delete(key)
      },
    })
    try {
      const first = await scrape({ url, skipHttp: true, maxTier: 3, proxy: proxy.url }, deps, {
        tier3: async (_url, _handle, _timeout, route) => {
          expect(route).toBe(proxy.url)
          return {
            tier: 3,
            status: "success",
            durationMs: 1,
            html: "<html><body>proxied replay ok</body></html>",
            effectiveUrl: url,
            contentType: "text/html",
            userAgent: "proxied-agent",
            statusCode: 200,
            cookies: [clearance()],
          }
        },
      })
      expect(first).toMatchObject({ tier: 3, proxyUsed: true })
      expect(checkouts).toBe(1)
      const key = `proxy:${proxyIdentity(proxy.url)}:127.0.0.1`
      expect(cache.get(key)).toMatchObject({
        proxyId: proxyIdentity(proxy.url),
        httpOrigin: target.origin,
      })
      const second = await scrape({ url, maxTier: 1, proxy: proxy.url }, deps)
      expect(second).toMatchObject({
        tier: 1,
        sessionCached: true,
        proxyUsed: true,
        userAgent: "proxied-agent",
        statusCode: 200,
      })
      expect(second.html).toContain("proxied replay ok")
      expect(checkouts).toBe(1)
      expect(target.direct()).toBe(0)
      expect(proxy.requests).toEqual([expect.objectContaining({ method: "GET", cookie: "cf_clearance=verified" })])
    } finally {
      proxy.server.stop(true)
      target.server.stop(true)
    }
  })

  test("replays a pool-bound session over Tier 1 through its resolved proxy", async () => {
    const target = proxiedOrigin()
    const proxy = startProxy()
    const origin = `${target.origin}/`
    const cache = new Map<string, SessionData>()
    cache.set("127.0.0.1", {
      cookies: [clearance()],
      userAgent: "pooled-agent",
      savedAt: Date.now(),
      proxyId: proxyIdentity(proxy.url),
      httpOrigin: target.origin,
    })
    const deps = unusedDeps({
      proxyPool: new ProxyPool([proxy.url]),
      loadSession: async (key) => cache.get(key),
      saveSession: async (key, data) => {
        cache.set(key, data)
      },
      invalidateSession: async (key) => {
        cache.delete(key)
      },
    })
    try {
      const result = await scrape({ url: origin, maxTier: 1 }, deps)
      expect(result).toMatchObject({
        tier: 1,
        sessionCached: true,
        proxyUsed: true,
        userAgent: "pooled-agent",
        statusCode: 200,
      })
      expect(target.direct()).toBe(0)
      expect(proxy.requests).toEqual([expect.objectContaining({ method: "GET", cookie: "cf_clearance=verified" })])
    } finally {
      proxy.server.stop(true)
      target.server.stop(true)
    }
  })

  test("replays an opted-in POST through the same HTTP proxy without a browser", async () => {
    let seenBody = ""
    let directRequests = 0
    const target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.headers.get("x-via-proxy") !== "yes") {
          directRequests++
          return new Response(wall, { status: 403, headers: { "content-type": "text/html" } })
        }
        if (!request.headers.get("cookie")?.includes("cf_clearance=verified")) {
          return new Response(wall, { status: 403, headers: { "content-type": "text/html" } })
        }
        seenBody = await request.text()
        return new Response('{"result":"ok"}', {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      },
    })
    const proxy = startProxy()
    const origin = `http://127.0.0.1:${target.port}`
    const cache = new Map<string, SessionData>()
    cache.set(`proxy:${proxyIdentity(proxy.url)}:127.0.0.1`, {
      cookies: [clearance()],
      userAgent: "proxied-agent",
      savedAt: Date.now(),
      proxyId: proxyIdentity(proxy.url),
      httpOrigin: origin,
    })
    const deps = unusedDeps({
      loadSession: async (key) => cache.get(key),
      saveSession: async (key, data) => {
        cache.set(key, data)
      },
    })
    try {
      const result = await scrape(
        {
          url: `${origin}/submit`,
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "field=value",
          httpReplay: true,
          maxTier: 1,
          proxy: proxy.url,
        },
        deps,
      )
      expect(result).toMatchObject({ tier: 1, sessionCached: true, proxyUsed: true, statusCode: 200 })
      expect(JSON.parse(result.html)).toEqual({ result: "ok" })
      expect(seenBody).toBe("field=value")
      expect(directRequests).toBe(0)
      expect(proxy.requests).toEqual([expect.objectContaining({ method: "POST", cookie: "cf_clearance=verified" })])
    } finally {
      proxy.server.stop(true)
      target.stop(true)
    }
  })
})

describe("proxy session isolation", () => {
  test("direct requests never load or replay a proxy-bound session", async () => {
    const proxy = "http://proxy.example:8080"
    const keys: string[] = []
    const calls: { jar: unknown; proxy: unknown; networkProxy: unknown }[] = []
    const deps = unusedDeps({
      loadSession: async (key) => {
        keys.push(key)
        return {
          cookies: [clearance("target.example")],
          userAgent: "proxied-agent",
          savedAt: 1,
          proxyId: proxyIdentity(proxy),
          httpOrigin: "https://target.example",
        }
      },
      invalidateSession: async (key) => {
        keys.push(`invalidate:${key}`)
      },
    })
    const result = await scrape({ url: "https://target.example/", maxTier: 1 }, deps, {
      tier1: async (...args) => {
        calls.push({ jar: args[9], proxy: args[4], networkProxy: args[13] })
        return { tier: 1, status: "success", durationMs: 1, html: "<html>direct</html>", statusCode: 200 }
      },
    })
    expect(result).toMatchObject({ tier: 1, sessionCached: false, proxyUsed: false })
    expect(keys).toEqual(["target.example", "invalidate:target.example"])
    expect(calls).toEqual([{ jar: undefined, proxy: undefined, networkProxy: undefined }])
  })

  test("changed proxy credentials cannot reuse another proxy's cached session in Tier 1", async () => {
    const original = "http://user:secret@proxy.example:8080"
    const changed = "http://user:other@proxy.example:8080"
    const calls: { jar: unknown; proxy: unknown }[] = []
    const deps = unusedDeps({
      loadSession: async () => ({
        cookies: [clearance("target.example")],
        userAgent: "old-agent",
        savedAt: 1,
        proxyId: proxyIdentity(original),
        httpOrigin: "https://target.example",
      }),
    })
    const result = await scrape({ url: "https://target.example/", maxTier: 1, proxy: changed }, deps, {
      tier1: async (...args) => {
        calls.push({ jar: args[9], proxy: args[4] })
        return { tier: 1, status: "success", durationMs: 1, html: "<html>fresh</html>", statusCode: 200 }
      },
    })
    expect(result).toMatchObject({ tier: 1, sessionCached: false, proxyUsed: true })
    expect(calls).toEqual([{ jar: undefined, proxy: changed }])
  })

  test("explicit proxies do not reuse unproxied cached sessions", async () => {
    const proxy = "http://proxy.example:8080"
    const calls: { jar: unknown; proxy: unknown }[] = []
    const deps = unusedDeps({
      loadSession: async () => ({
        cookies: [clearance("target.example")],
        userAgent: "direct-agent",
        savedAt: 1,
        httpOrigin: "https://target.example",
      }),
    })
    const result = await scrape({ url: "https://target.example/", maxTier: 1, proxy }, deps, {
      tier1: async (...args) => {
        calls.push({ jar: args[9], proxy: args[4] })
        return { tier: 1, status: "success", durationMs: 1, html: "<html>fresh</html>", statusCode: 200 }
      },
    })
    expect(result).toMatchObject({ tier: 1, sessionCached: false, proxyUsed: true })
    expect(calls).toEqual([{ jar: undefined, proxy }])
  })
})

describe("SOCKS5 Tier 1 routing", () => {
  test("routes explicit SOCKS5 through networkProxy in Tier 1 when available", async () => {
    const upstreams: (string | undefined)[] = []
    const calls: { proxy: string | undefined; networkProxy: string | undefined; jar: unknown }[] = []
    const deps = unusedDeps({
      networkProxy: async (upstream) => {
        upstreams.push(upstream)
        return "http://127.0.0.1:4567"
      },
    })
    const result = await scrape(
      { url: "https://target.example/", maxTier: 1, proxy: "socks5://proxy.example:1080" },
      deps,
      {
        tier1: async (...args) => {
          calls.push({ proxy: args[4], networkProxy: args[13], jar: args[9] })
          return { tier: 1, status: "success", durationMs: 1, html: "<html>socks</html>", statusCode: 200 }
        },
      },
    )
    expect(result).toMatchObject({ tier: 1, proxyUsed: true })
    expect(upstreams).toEqual(["socks5://proxy.example:1080"])
    expect(calls).toEqual([
      { proxy: "socks5://proxy.example:1080", networkProxy: "http://127.0.0.1:4567", jar: undefined },
    ])
  })

  test("replays a cached SOCKS5 proxy session through networkProxy in Tier 1", async () => {
    const proxy = "socks5://proxy.example:1080"
    const upstreams: (string | undefined)[] = []
    const calls: { proxy?: string; networkProxy?: string; jar?: unknown }[] = []
    const cache = new Map<string, SessionData>()
    cache.set(`proxy:${proxyIdentity(proxy)}:target.example`, {
      cookies: [clearance("target.example")],
      userAgent: "socks-agent",
      savedAt: Date.now(),
      proxyId: proxyIdentity(proxy),
      httpOrigin: "https://target.example",
    })
    const deps = unusedDeps({
      loadSession: async (key) => cache.get(key),
      networkProxy: async (upstream) => {
        upstreams.push(upstream)
        return "http://127.0.0.1:4567"
      },
    })
    const result = await scrape({ url: "https://target.example/", maxTier: 1, proxy }, deps, {
      tier1: async (...args) => {
        calls.push({ proxy: args[4], networkProxy: args[13], jar: args[9] })
        return { tier: 1, status: "success", durationMs: 1, html: "<html>socks replay</html>", statusCode: 200 }
      },
    })
    expect(result).toMatchObject({ tier: 1, sessionCached: true, proxyUsed: true, userAgent: "socks-agent" })
    expect(upstreams).toEqual([proxy])
    expect(calls[0]?.proxy).toBe(proxy)
    expect(calls[0]?.networkProxy).toBe("http://127.0.0.1:4567")
    expect(calls[0]?.jar).toBeDefined()
  })

  test("routes explicit SOCKS5 Tier 1 when TIER1_TRANSPORT is wreq", () => {
    const script = `
      const { scrape } = await import("./src/orchestrator.ts")
      const calls = []
      const result = await scrape(
        { url: "https://target.example/", maxTier: 1, proxy: "socks5://proxy.example:1080" },
        {
          acquireBrowser: async () => { throw new Error("no browser") },
          releaseBrowser() {},
          loadSession: async () => undefined,
          saveSession: async () => {},
          invalidateSession: async () => {},
        },
        {
          tier1: async (...args) => {
            calls.push({ proxy: args[4], networkProxy: args[13] })
            return { tier: 1, status: "success", durationMs: 1, html: "<html>wreq</html>", statusCode: 200 }
          },
        },
      )
      console.log(JSON.stringify({ proxyUsed: result.proxyUsed, calls }))
    `
    const child = Bun.spawnSync({
      cmd: [process.execPath, "-e", script],
      cwd: `${import.meta.dir}/..`,
      env: { ...process.env, TIER1_TRANSPORT: "wreq" },
    })
    expect(child.exitCode).toBe(0)
    expect(JSON.parse(child.stdout.toString())).toEqual({
      proxyUsed: true,
      calls: [{ proxy: "socks5://proxy.example:1080", networkProxy: undefined }],
    })
  })
})

describe("proxy session provenance", () => {
  const proxy = "http://user:pass@proxy.example:8080"
  const proxyId = proxyIdentity(proxy)
  const url = "https://fixture.example/"
  const html = "<html><body><main>Verified application content</main></body></html>"

  test("records HTTP replay provenance for a proxied Tier 2 session", async () => {
    let saved: SessionData | undefined
    const deps = unusedDeps({
      acquireBrowser: async () => fixtureHandle(),
      proxyPool: new ProxyPool([proxy]),
      loadSession: async () => ({
        cookies: [genericCookie()],
        userAgent: "fixture-agent",
        savedAt: 1,
        proxyId,
      }),
      saveSession: async (_key, data) => {
        saved = data
      },
    })
    const output = await scrape({ url, skipHttp: true, maxTier: 2 }, deps, {
      tier2: async () => ({
        tier: 2,
        status: "success",
        durationMs: 1,
        html,
        effectiveUrl: url,
        contentType: "text/html",
        cookies: [genericCookie()],
        statusCode: 200,
      }),
    })
    expect(output).toMatchObject({ tier: 2, proxyUsed: true })
    expect(saved).toMatchObject({ proxyId, httpOrigin: "https://fixture.example" })
    expect(saved?.httpReplay).toEqual({ url, contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) })
  })

  test("records HTTP replay provenance for a proxied Tier 3 session", async () => {
    let saved: SessionData | undefined
    const deps = unusedDeps({
      acquireBrowser: async () => fixtureHandle(),
      saveSession: async (_key, data) => {
        saved = data
      },
    })
    const output = await scrape({ url, skipHttp: true, maxTier: 3, proxy }, deps, {
      tier3: async () => ({
        tier: 3,
        status: "success",
        durationMs: 1,
        html,
        effectiveUrl: url,
        contentType: "text/html",
        userAgent: "fixture-agent",
        cookies: [genericCookie()],
        statusCode: 200,
      }),
    })
    expect(output).toMatchObject({ tier: 3, proxyUsed: true })
    expect(saved).toMatchObject({ proxyId, httpOrigin: "https://fixture.example" })
    expect(saved?.httpReplay).toEqual({ url, contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) })
  })

  test("records HTTP replay provenance for a proxied Tier 4 session", async () => {
    let saved: SessionData | undefined
    const deps = unusedDeps({
      acquireBrowser: async () => fixtureHandle(),
      residentialProxyPool: new ProxyPool([proxy]),
      minTier: 4,
      saveSession: async (_key, data) => {
        saved = data
      },
    })
    const output = await scrape({ url, maxTier: 4 }, deps, {
      tier4: async () => ({
        tier: 4,
        status: "success",
        durationMs: 1,
        html,
        effectiveUrl: url,
        contentType: "text/html",
        userAgent: "fixture-agent",
        cookies: [genericCookie()],
        statusCode: 200,
      }),
    })
    expect(output).toMatchObject({ tier: 4, proxyUsed: true })
    expect(saved).toMatchObject({ proxyId, httpOrigin: "https://fixture.example" })
    expect(saved?.httpReplay).toEqual({ url, contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) })
  })
})
