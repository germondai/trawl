import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import type { BrowserHandle } from "@trawl/browser"
import { type OrchestratorDeps, scrape } from "@trawl/tiers"
import type { Cookie, SessionData } from "@trawl/types"
import { MetricsStore } from "../metrics"
import { v1Route } from "./v1"

const wall = "<html><title>Just a moment...</title><script>window._cf_chl_opt={}</script></html>"

function clearance(): Cookie {
  return {
    name: "cf_clearance",
    value: "verified",
    domain: "127.0.0.1",
    path: "/",
    expires: Date.now() / 1000 + 3600,
    httpOnly: true,
    secure: false,
  }
}

function fixtureHandle(): BrowserHandle {
  return {
    id: 1,
    lease: 1,
    headful: false,
    fingerprint: { userAgent: "browser-agent", platform: "Linux x86_64", locale: "en-US", timezone: "UTC" },
  } as BrowserHandle
}

function startProxy() {
  const requests: { method: string; cookie: string | null }[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({ method: request.method, cookie: request.headers.get("cookie") })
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

function startOrigin() {
  let direct = 0
  const requests: { method: string; cookie: string | null; proxied: boolean; body: string }[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const proxied = request.headers.get("x-via-proxy") === "yes"
      if (!proxied) direct++
      const cookie = request.headers.get("cookie")
      const body = request.method === "POST" ? await request.text() : ""
      requests.push({ method: request.method, cookie, proxied, body })
      if (!proxied || !cookie?.includes("cf_clearance=verified")) {
        return new Response(wall, { status: 403, headers: { "content-type": "text/html" } })
      }
      return new Response('{"result":"ok"}', { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  return { server, origin: `http://127.0.0.1:${server.port}`, requests, direct: () => direct }
}

interface BrowserTierCalls {
  tier2: (string | undefined)[]
  tier3: number
}

async function sendV1(
  proxyUrl: string | undefined,
  origin: string,
  deps: OrchestratorDeps,
  fields: Record<string, unknown>,
  calls: BrowserTierCalls,
) {
  const metrics = new MetricsStore()
  const app = v1Route({
    poolReady: () => true,
    cookieFallback: false,
    metricsStore: metrics,
    orchestratorDeps: () => deps,
    runScrape: (req, actualDeps) =>
      scrape(req, actualDeps, {
        tier2: async (...args) => {
          calls.tier2.push(args[10])
          return { tier: 2, status: "success", durationMs: 1, html: "<html>browser tier</html>", statusCode: 200 }
        },
        tier3: async () => {
          calls.tier3++
          return { tier: 3, status: "success", durationMs: 1, html: "<html>browser tier</html>", statusCode: 200 }
        },
      }),
  })
  try {
    const response = await app.handle(
      new Request("http://localhost/v1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cmd: "request.post",
          url: `${origin}/search`,
          postData: "q=test",
          proxy: proxyUrl,
          maxTimeout: 5000,
          ...fields,
        }),
      }),
    )
    return { status: response.status, body: await response.json() }
  } finally {
    metrics.close()
  }
}

function cachedProxySession(cache: Map<string, SessionData>, proxyUrl: string, origin: string) {
  const proxyId = createHash("sha256").update(proxyUrl).digest("hex")
  cache.set(`proxy:${proxyId}:127.0.0.1`, {
    cookies: [clearance()],
    userAgent: "browser-agent",
    savedAt: Date.now(),
    proxyId,
    httpOrigin: origin,
  })
  return proxyId
}

test("/v1 request.post with httpReplay reuses cached clearance over Tier 1 through the same proxy", async () => {
  const target = startOrigin()
  const proxy = startProxy()
  const cache = new Map<string, SessionData>()
  const proxyId = cachedProxySession(cache, proxy.url, target.origin)
  let browserAcquires = 0
  const attempts: string[] = []
  const calls: BrowserTierCalls = { tier2: [], tier3: 0 }
  const deps: OrchestratorDeps = {
    acquireBrowser: async () => {
      browserAcquires++
      return fixtureHandle()
    },
    releaseBrowser: () => {},
    loadSession: async (key) => cache.get(key),
    saveSession: async (key, data) => {
      cache.set(key, data)
    },
    invalidateSession: async (key) => {
      cache.delete(key)
    },
    onTierAttempt: (attempt) => attempts.push(`${attempt.tier}:${attempt.status}`),
  }
  try {
    const result = await sendV1(proxy.url, target.origin, deps, { httpReplay: true }, calls)
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    expect(result.body.status).toBe("ok")
    expect(JSON.parse(result.body.solution.response)).toEqual({ result: "ok" })
    expect(browserAcquires).toBe(0)
    expect(calls.tier2).toEqual([])
    expect(calls.tier3).toBe(0)
    expect(attempts).toEqual(["1:success"])
    expect(target.direct()).toBe(0)
    expect(target.requests).toEqual([
      { method: "POST", cookie: "cf_clearance=verified", proxied: true, body: "q=test" },
    ])
    expect(proxy.requests).toEqual([expect.objectContaining({ method: "POST", cookie: "cf_clearance=verified" })])
    expect(cache.get(`proxy:${proxyId}:127.0.0.1`)?.proxyId).toBe(proxyId)
  } finally {
    proxy.server.stop(true)
    target.server.stop(true)
  }
})

test("/v1 request.post with httpReplay reuses cached direct clearance over Tier 1", async () => {
  let directRequests = 0
  const seen: { method: string; cookie: string | null; body: string }[] = []
  const target = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      directRequests++
      const cookie = request.headers.get("cookie")
      const body = await request.text()
      seen.push({ method: request.method, cookie, body })
      if (!cookie?.includes("cf_clearance=verified")) {
        return new Response(wall, { status: 403, headers: { "content-type": "text/html" } })
      }
      return new Response('{"result":"ok"}', { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  const origin = `http://127.0.0.1:${target.port}`
  const cache = new Map<string, SessionData>()
  cache.set("127.0.0.1", {
    cookies: [clearance()],
    userAgent: "browser-agent",
    savedAt: Date.now(),
    httpOrigin: origin,
  })
  let browserAcquires = 0
  const attempts: string[] = []
  const calls: BrowserTierCalls = { tier2: [], tier3: 0 }
  const deps: OrchestratorDeps = {
    acquireBrowser: async () => {
      browserAcquires++
      return fixtureHandle()
    },
    releaseBrowser: () => {},
    loadSession: async (key) => cache.get(key),
    saveSession: async (key, data) => {
      cache.set(key, data)
    },
    invalidateSession: async (key) => {
      cache.delete(key)
    },
    onTierAttempt: (attempt) => attempts.push(`${attempt.tier}:${attempt.status}`),
  }
  try {
    const result = await sendV1(undefined, origin, deps, { httpReplay: true }, calls)
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    expect(result.body.status).toBe("ok")
    expect(JSON.parse(result.body.solution.response)).toEqual({ result: "ok" })
    expect(browserAcquires).toBe(0)
    expect(calls.tier2).toEqual([])
    expect(calls.tier3).toBe(0)
    expect(attempts).toEqual(["1:success"])
    expect(directRequests).toBe(1)
    expect(seen).toEqual([{ method: "POST", cookie: "cf_clearance=verified", body: "q=test" }])
  } finally {
    target.stop(true)
  }
})

test("/v1 request.post without httpReplay attempts plain HTTP before browser fallback", async () => {
  const target = startOrigin()
  const proxy = startProxy()
  const cache = new Map<string, SessionData>()
  cachedProxySession(cache, proxy.url, target.origin)
  let browserAcquires = 0
  const calls: BrowserTierCalls = { tier2: [], tier3: 0 }
  const deps: OrchestratorDeps = {
    acquireBrowser: async () => {
      browserAcquires++
      return fixtureHandle()
    },
    releaseBrowser: () => {},
    loadSession: async (key) => cache.get(key),
    saveSession: async (key, data) => {
      cache.set(key, data)
    },
    invalidateSession: async (key) => {
      cache.delete(key)
    },
  }
  try {
    const result = await sendV1(proxy.url, target.origin, deps, {}, calls)
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    expect(result.body.status).toBe("ok")
    expect(result.body.solution.response).toContain("browser tier")
    expect(browserAcquires).toBe(1)
    expect(calls.tier2).toEqual([proxy.url])
    expect(calls.tier3).toBe(0)
    expect(target.direct()).toBe(0)
    expect(target.requests).toEqual([{ method: "POST", cookie: null, proxied: true, body: "q=test" }])
    expect(proxy.requests).toEqual([expect.objectContaining({ method: "POST", cookie: null })])
  } finally {
    proxy.server.stop(true)
    target.server.stop(true)
  }
})
