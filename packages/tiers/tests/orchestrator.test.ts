import { describe, expect, spyOn, test } from "bun:test"
import { type BrowserHandle, BrowserPool, MemorySessionCache, PoolExhaustedError } from "@trawl/browser"
import type { TierResult } from "@trawl/types"
import { type OrchestratorDeps, ScrapeError, scrape } from "../src/orchestrator"
import { ProxyPool } from "../src/utils/proxyRotator"

const payload = {
  html: "<html><body>Destination</body></html>",
  effectiveUrl: "https://example.test/final",
  body: new Uint8Array([1, 2, 3]),
  responseHeaders: { "set-cookie": "private-cookie=value" },
  contentType: "text/html",
  statusCode: 200,
  internalOnly: "must-not-leak",
}

function dependencies(minTier: TierResult["tier"], attempts: TierResult[]): OrchestratorDeps {
  const handle: BrowserHandle = {
    id: 1,
    lease: 1,
    headful: false,
    context: {},
    browser: {},
    fingerprint: { userAgent: "test-agent", platform: "Linux x86_64", locale: "en-US", timezone: "UTC" },
  }
  return {
    minTier,
    acquireBrowser: async () => handle,
    releaseBrowser: () => {},
    loadSession: async () => ({ cookies: [], userAgent: "cached-agent", savedAt: 1 }),
    saveSession: async () => {},
    invalidateSession: async () => {},
    residentialProxyPool: new ProxyPool(["http://residential.test:8080"]),
    onTierAttempt: (attempt) => attempts.push(attempt),
  }
}

function runners(status: TierResult["status"], reason?: string) {
  const result = { ...payload, status, durationMs: 12, ...(reason === undefined ? {} : { reason }) }
  return {
    tier1: async () => ({ ...result, tier: 1 as const }),
    tier2: async () => ({ ...result, tier: 2 as const }),
    tier3: async () => ({ ...result, tier: 3 as const }),
    tier4: async () => ({ ...result, tier: 4 as const }),
  }
}

test("preserves pool exhaustion at the request deadline", async () => {
  const start = Date.now()
  const clock = spyOn(Date, "now").mockReturnValue(start)
  try {
    await expect(
      scrape(
        { url: "https://example.test/", skipHttp: true, maxTimeout: 80 },
        {
          ...dependencies(3, []),
          acquireBrowser: async () => {
            clock.mockReturnValue(start + 81)
            throw new PoolExhaustedError()
          },
        },
      ),
    ).rejects.toBeInstanceOf(PoolExhaustedError)
  } finally {
    clock.mockRestore()
  }
})

test.each([1, 2, 3, 4] as const)("Tier %i preserves non-HTML text through the public scrape result", async (tier) => {
  const text = "  alpha\r\n\r\n\r\nbeta  \n"
  const result = await scrape({ url: "https://example.test/", maxTier: tier }, dependencies(tier, []), {
    ...runners("success"),
    [`tier${tier}`]: async () => ({
      ...payload,
      tier,
      html: text,
      contentType: "text/plain",
      status: "success",
      durationMs: 1,
    }),
  })
  expect(result.html).toBe(text)
})

test("uses the session saved while requests were waiting for one browser slot", async () => {
  const pool = new BrowserPool({
    poolSize: 1,
    browserFactory: async () => ({
      browser: { isConnected: () => true, close: async () => {} },
      context: { pages: () => [], close: async () => {} },
    }),
  })
  const cache = new MemorySessionCache({ ttlSeconds: 60 })
  const started = Promise.withResolvers<void>()
  const queued = Promise.withResolvers<void>()
  const finishFirst = Promise.withResolvers<void>()
  const paths = ["/first", "/second", "/third", "/fourth"] as const
  let reads = 0
  const resultFor = (url: string) => ({ ...payload, effectiveUrl: url, html: new URL(url).pathname })
  const deps: OrchestratorDeps = {
    acquireBrowser(domain, budget, options) {
      const lease = pool.acquire(domain, budget, options?.signal)
      if (pool.getStats().queueDepth === paths.length - 1) queued.resolve()
      return lease
    },
    releaseBrowser: ({ id, lease }) => pool.release(id, lease),
    loadSession(key) {
      reads++
      return cache.load(key)
    },
    saveSession: (key, data) => cache.save(key, data),
    invalidateSession: (key) => cache.invalidate(key),
  }
  const request = (path: string) =>
    scrape({ url: `https://example.test${path}`, maxTimeout: 2000, maxTier: 3 }, deps, {
      tier1: async () => ({ tier: 1, status: "needs-js", durationMs: 1 }),
      tier2: async (url) => ({ ...resultFor(url), tier: 2, status: "success", durationMs: 1 }),
      tier3: async (url) => {
        if (new URL(url).pathname === paths[0]) {
          started.resolve()
          await finishFirst.promise
        }
        return {
          ...resultFor(url),
          tier: 3,
          status: "success",
          durationMs: 1,
          cookies: [
            {
              name: "view",
              value: "fixture",
              domain: "example.test",
              path: "/",
              expires: -1,
              secure: true,
              httpOnly: false,
            },
          ],
        }
      },
    })
  await pool.init()
  try {
    const first = request(paths[0])
    await started.promise
    const pending = Promise.all([first, ...paths.slice(1).map(request)])
    await queued.promise
    expect(reads).toBe(4)
    expect(cache.size).toBe(0)
    finishFirst.resolve()
    const results = await pending
    expect(results.map(({ tier }) => tier)).toEqual([3, 2, 2, 2])
    expect(results.map(({ html }) => html)).toEqual([...paths])
    expect(results.map(({ sessionCached }) => sessionCached)).toEqual([false, true, true, true])
    expect(reads).toBe(7)
    expect(pool.getStats()).toMatchObject({ available: 1, busy: 0, queueDepth: 0 })
  } finally {
    finishFirst.resolve()
    await pool.shutdown()
    cache.close()
  }
})

test("releases a queued browser when a cache refresh is interrupted", async () => {
  const controller = new AbortController()
  const cacheRefresh = Promise.withResolvers<undefined>()
  const refreshStarted = Promise.withResolvers<void>()
  const base = dependencies(2, [])
  const handle = { ...(await base.acquireBrowser("example.test")), waitedForSlot: true }
  let loads = 0
  let releases = 0
  let browserAttempts = 0
  const request = scrape(
    { url: "https://example.test/", maxTier: 3, maxTimeout: 2000 },
    {
      ...base,
      signal: controller.signal,
      acquireBrowser: async () => handle,
      releaseBrowser: () => {
        releases++
      },
      loadSession: async () => {
        if (++loads === 1) return
        refreshStarted.resolve()
        return cacheRefresh.promise
      },
    },
    {
      tier3: async () => {
        browserAttempts++
        return { ...payload, tier: 3, status: "success", durationMs: 1 }
      },
    },
  )
  try {
    // A baseline that skips the refresh takes the tier path instead of stalling this test.
    expect(await Promise.race([refreshStarted.promise.then(() => "refresh"), request.then(() => "tier")])).toBe(
      "refresh",
    )
    controller.abort(new Error("client disconnected during cache refresh"))
    await expect(request).rejects.toThrow("client disconnected during cache refresh")
  } finally {
    cacheRefresh.resolve(undefined)
  }
  expect(releases).toBe(1)
  expect(browserAttempts).toBe(0)
})

test("trusted proxy cookies use a private browser context without shared cache state", async () => {
  let reads = 0
  let writes = 0
  let browserHeaders: unknown
  let imported: unknown
  const base = dependencies(1, [])
  const handle = { ...(await base.acquireBrowser("example.test")), waitedForSlot: true }
  const result = await scrape(
    {
      url: "https://example.test/",
      headers: { Cookie: "session=hello%20world; token=a=b", "User-Agent": "caller" },
      skipHttp: true,
    },
    {
      ...base,
      acquireBrowser: async () => handle,
      trustedProxyHeaders: true,
      loadSession: async () => {
        reads++
        return undefined
      },
      saveSession: async () => {
        writes++
      },
    },
    {
      tier3: async (_url, _handle, _timeout, _proxy, headers, _method, _body, _validate, _screenshot, capture) => {
        browserHeaders = headers
        imported = capture?.cookies
        return {
          ...payload,
          tier: 3,
          status: "success",
          durationMs: 1,
          cookies: [
            {
              name: "session",
              value: "private",
              domain: "example.test",
              path: "/",
              expires: -1,
              httpOnly: true,
              secure: true,
            },
          ],
        }
      },
    },
  )
  expect(result.statusCode).toBe(200)
  expect(browserHeaders).toBeUndefined()
  expect(imported).toEqual([
    { name: "session", value: "hello%20world", secure: true },
    { name: "token", value: "a=b", secure: true },
  ])
  expect(reads).toBe(0)
  expect(writes).toBe(0)
})

test.each([
  { method: "GET" as const, maxTier: 3 as const, limited: true },
  { method: "HEAD" as const, maxTier: 3 as const, limited: true },
  { method: "POST" as const, maxTier: 3 as const, limited: false },
  { method: "GET" as const, maxTier: 1 as const, limited: false },
])("response-header budget respects $method and maxTier $maxTier", async ({ method, maxTier, limited }) => {
  let headersTimeout: number | undefined
  await scrape(
    { url: "https://example.test/", method, maxTier, maxTimeout: 60_000 },
    { ...dependencies(1, []), loadSession: async () => undefined },
    {
      tier1: async (...args) => {
        headersTimeout = args[11]
        return { ...payload, tier: 1, status: "success", durationMs: 1 }
      },
    },
  )
  expect(headersTimeout).toBe(limited ? 10_000 : undefined)
})

test("keeps the HTTP budget when TLS policy prevents the only cached browser fallback", async () => {
  let headersTimeout: number | undefined
  await scrape(
    { url: "https://example.test/", maxTier: 2, maxTimeout: 60_000, ignoreCertificateErrors: true },
    dependencies(1, []),
    {
      tier1: async (...args) => {
        headersTimeout = args[11]
        return { ...payload, tier: 1, status: "success", durationMs: 1 }
      },
    },
  )
  expect(headersTimeout).toBeUndefined()
})

test("a response-header timeout keeps browser fallback on the explicit proxy", async () => {
  const proxy = "http://proxy.test:8080"
  let browserProxy: string | undefined
  const result = await scrape(
    { url: "https://example.test/", proxy, maxTier: 3 },
    { ...dependencies(1, []), loadSession: async () => undefined },
    {
      tier1: async () => ({ tier: 1, status: "error", reason: "tier1-response-timeout", durationMs: 10_000 }),
      tier3: async (_url, _handle, _timeout, selectedProxy) => {
        browserProxy = selectedProxy
        return { ...payload, tier: 3, status: "success", durationMs: 1 }
      },
    },
  )
  expect(result.tier).toBe(3)
  expect(browserProxy).toBe(proxy)
})

describe("public tier attempt metadata", () => {
  for (const tier of [1, 2, 3, 4] as const) {
    for (const reason of [undefined, "completed"]) {
      test(`Tier ${tier} strips internal fields ${reason === undefined ? "without" : "with"} a reason`, async () => {
        const attempts: TierResult[] = []
        const result = await scrape(
          { url: "https://example.test", maxTier: tier },
          dependencies(tier, attempts),
          runners("success", reason),
        )
        const expected: TierResult[] = [
          { tier, status: "success", durationMs: 12, ...(reason === undefined ? {} : { reason }) },
        ]
        expect(result.timings).toStrictEqual(expected)
        expect(attempts).toStrictEqual(expected)
        expect(result.html).toBe(payload.html)
        expect(result.body).toEqual(payload.body)
        expect(result.responseHeaders).toEqual(payload.responseHeaders)
      })
    }
  }

  test("filters every attempt during escalation", async () => {
    const attempts: TierResult[] = []
    const failed = runners("blocked", "challenge")
    const result = await scrape({ url: "https://example.test" }, dependencies(1, attempts), {
      ...failed,
      tier4: runners("success").tier4,
    })
    const expected: TierResult[] = [
      { tier: 1, status: "blocked", durationMs: 12, reason: "challenge" },
      { tier: 2, status: "blocked", durationMs: 12, reason: "challenge" },
      { tier: 3, status: "blocked", durationMs: 12, reason: "challenge" },
      { tier: 4, status: "success", durationMs: 12 },
    ]
    expect(result.timings).toStrictEqual(expected)
    expect(attempts).toStrictEqual(expected)
  })

  test("filters failed attempts carried by ScrapeError", async () => {
    const attempts: TierResult[] = []
    let failure: unknown
    try {
      await scrape({ url: "https://example.test", maxTier: 1 }, dependencies(1, attempts), runners("error", "failed"))
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(ScrapeError)
    if (!(failure instanceof ScrapeError)) throw new Error("Expected scrape to fail")
    const expected: TierResult[] = [{ tier: 1, status: "error", durationMs: 12, reason: "failed" }]
    expect(failure.timings).toStrictEqual(expected)
    expect(attempts).toStrictEqual(expected)
  })
})

describe("Anubis browser crash recovery", () => {
  for (const tier of [3, 4] as const) {
    test(`Tier ${tier} retries one closed page with the same routing and remaining budget`, async () => {
      const attempts: TierResult[] = []
      const calls: unknown[][] = []
      const crashRunner = async (...args: unknown[]) => {
        calls.push(args)
        if (calls.length === 1) {
          await Bun.sleep(5)
          return { tier, status: "error" as const, reason: "anubis-browser-closed", durationMs: 5 }
        }
        return { ...payload, tier, status: "success" as const, durationMs: 1 }
      }
      const proxy = "http://proxy.test:8080"
      const result = await scrape(
        {
          url: "https://example.test",
          proxy,
          maxTier: tier,
          maxTimeout: 1000,
          headers: { "X-Fixture": "yes" },
          ignoreCertificateErrors: true,
        },
        dependencies(tier, attempts),
        {
          ...runners("success"),
          ...(tier === 3
            ? { tier3: async (...args: unknown[]) => ({ ...(await crashRunner(...args)), tier: 3 as const }) }
            : { tier4: async (...args: unknown[]) => ({ ...(await crashRunner(...args)), tier: 4 as const }) }),
        },
      )
      expect(result.tier).toBe(tier)
      expect(calls).toHaveLength(2)
      expect(calls[1]?.[3]).toBe(proxy)
      expect(calls[1]?.[4]).toEqual(calls[0]?.[4])
      expect(calls[1]?.[10]).toBe(true)
      expect(calls[1]?.[2] as number).toBeLessThan(calls[0]?.[2] as number)
      expect(attempts.map((attempt) => attempt.status)).toEqual(["error", "success"])
    })
  }

  test.each([
    { method: "POST" as const, reason: "anubis-browser-closed", expectedCalls: 1 },
    { method: "GET" as const, reason: "unrelated-browser-error", expectedCalls: 1 },
    { method: "GET" as const, reason: "anubis-browser-closed", expectedCalls: 2 },
  ])("bounds retries for $method and $reason", async ({ method, reason, expectedCalls }) => {
    let calls = 0
    await expect(
      scrape({ url: "https://example.test", method, maxTier: 3, maxTimeout: 1000 }, dependencies(3, []), {
        tier3: async () => {
          calls++
          return { tier: 3, status: "error", reason, durationMs: 1 }
        },
      }),
    ).rejects.toBeInstanceOf(ScrapeError)
    expect(calls).toBe(expectedCalls)
  })

  test("does not retry after the request deadline", async () => {
    let calls = 0
    await expect(
      scrape({ url: "https://example.test", maxTier: 3, maxTimeout: 10 }, dependencies(3, []), {
        tier3: async () => {
          calls++
          await Bun.sleep(20)
          return { tier: 3, status: "error", reason: "anubis-browser-closed", durationMs: 20 }
        },
      }),
    ).rejects.toBeInstanceOf(ScrapeError)
    expect(calls).toBe(1)
  })

  test("does not retry a disconnected browser", async () => {
    let calls = 0
    const deps = dependencies(3, [])
    const acquire = deps.acquireBrowser
    deps.acquireBrowser = async (...args) => {
      const handle = await acquire(...args)
      handle.browser = { isConnected: () => false }
      return handle
    }
    await expect(
      scrape({ url: "https://example.test", maxTier: 3 }, deps, {
        tier3: async () => {
          calls++
          return { tier: 3, status: "error", reason: "anubis-browser-closed", durationMs: 1 }
        },
      }),
    ).rejects.toBeInstanceOf(ScrapeError)
    expect(calls).toBe(1)
  })

  test("shares the single retry between browser tiers", async () => {
    const calls = { tier3: 0, tier4: 0 }
    await expect(
      scrape({ url: "https://example.test", maxTier: 4 }, dependencies(3, []), {
        tier3: async () => {
          calls.tier3++
          return { tier: 3, status: "error", reason: "anubis-browser-closed", durationMs: 1 }
        },
        tier4: async () => {
          calls.tier4++
          return { tier: 4, status: "error", reason: "anubis-browser-closed", durationMs: 1 }
        },
      }),
    ).rejects.toBeInstanceOf(ScrapeError)
    expect(calls).toEqual({ tier3: 2, tier4: 1 })
  })
})

describe("Anubis recovery under memory pressure", () => {
  test("does not repeat a solve after a cgroup OOM kill", async () => {
    let calls = 0
    await expect(
      scrape({ url: "https://example.test", maxTier: 3, maxTimeout: 1000 }, dependencies(3, []), {
        oomKillCount: () => (calls === 0 ? 0 : 1),
        tier3: async () => {
          calls++
          return { tier: 3, status: "error", reason: "anubis-browser-closed", durationMs: 1 }
        },
      }),
    ).rejects.toBeInstanceOf(ScrapeError)
    expect(calls).toBe(1)
  })
})

for (const reason of ["anubis-challenge", "cloudflare-challenge"]) {
  test(`cached browser receives the correct Anubis readiness hint for ${reason}`, async () => {
    const attempts: TierResult[] = []
    const result = await scrape({ url: "https://example.test", maxTier: 2 }, dependencies(1, attempts), {
      tier1: async () => ({ tier: 1, status: "needs-js", durationMs: 1, reason }),
      tier2: async (...args: unknown[]) => {
        expect((args[9] as { anubisDetected?: boolean }).anubisDetected).toBe(reason === "anubis-challenge")
        return { ...payload, tier: 2, status: "success", durationMs: 1 }
      },
    })
    expect(result.tier).toBe(2)
  })
}
