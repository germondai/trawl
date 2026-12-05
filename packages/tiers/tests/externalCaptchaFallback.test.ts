import { expect, test } from "bun:test"
import type { Page } from "patchright"
import { solvePageCaptchas } from "../src/solvers"
import { ExternalCaptchaSession } from "../src/solvers/externalCaptcha"
import { solveTurnstile } from "../src/solvers/turnstile"

function widget(autoPass: boolean, eligible = true) {
  const page = {
    url: () => "https://example.com/owned-fixture",
    content: async () => '<div class="cf-turnstile" data-sitekey="owned-key"></div>',
    frames: () => [],
    evaluateHandle: async () => ({
      evaluate: async (read: any) => read({ verified: () => autoPass, disconnect() {} }),
      dispose: async () => {},
    }),
    evaluate: async (fn: unknown, arg: unknown) => {
      if (typeof arg === "string") return eligible ? { sitekey: "owned-key", callback: null, invisible: false } : null
      if (typeof arg === "object" && arg !== null) return true
      const code = String(fn)
      if (code.includes('return "iframe"')) return "iframe"
      return undefined
    },
  } as unknown as Page
  return page
}

function session() {
  const calls: string[] = []
  const fetcher = (async (url: unknown) => {
    calls.push(String(url))
    return Response.json(
      String(url).endsWith("createTask")
        ? { errorId: 0, taskId: 42 }
        : { errorId: 0, status: "ready", solution: { token: "owned-response" } },
    )
  }) as unknown as typeof fetch
  return {
    calls,
    external: new ExternalCaptchaSession(
      { apiKey: "owned-key", maxTasks: 1, localTimeoutMs: 10, timeoutMs: 10000 },
      fetcher,
      async () => {},
    ),
  }
}

test("a successful built-in solver never submits an external task", async () => {
  const { external, calls } = session()
  expect(await solvePageCaptchas(widget(true), 10000, undefined, external)).toEqual({
    attempted: ["turnstile"],
    solved: ["turnstile"],
  })
  expect(calls).toHaveLength(0)
})

test("external fallback runs only after local solving fails", async () => {
  const { external, calls } = session()
  expect(await solvePageCaptchas(widget(false), 10000, undefined, external)).toEqual({
    attempted: ["turnstile", "turnstile:2captcha"],
    solved: ["turnstile:2captcha"],
  })
  expect(calls).toHaveLength(2)
})

test("unsupported widget markup preserves local-only behavior without spending", async () => {
  const { external, calls } = session()
  expect(await solvePageCaptchas(widget(true, false), 10000, undefined, external)).toEqual({
    attempted: ["turnstile"],
    solved: ["turnstile"],
  })
  expect(calls).toHaveLength(0)
})

test("without an external session, failed local solving makes no provider request", async () => {
  expect(await solvePageCaptchas(widget(false), 30)).toEqual({ attempted: ["turnstile"], solved: [] })
})

test("a Turnstile mount the site never renders into is abandoned long before the deadline", async () => {
  const page = {
    frames: () => [],
    evaluateHandle: async () => ({
      evaluate: async (read: any) => read({ verified: () => false, rendered: () => false, disconnect() {} }),
      dispose: async () => {},
    }),
  } as unknown as Page
  const started = Date.now()
  expect(await solveTurnstile(page, 120_000)).toBe(false)
  expect(Date.now() - started).toBeLessThan(15_000)
}, 20_000)

test("a rendered Turnstile widget keeps its full solving window", async () => {
  let polls = 0
  const page = {
    frames: () => [{ url: () => "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2" }],
    evaluateHandle: async () => ({
      evaluate: async (read: any) => read({ verified: () => ++polls > 50, rendered: () => true, disconnect() {} }),
      dispose: async () => {},
    }),
  } as unknown as Page
  expect(await solveTurnstile(page, 30_000)).toBe(true)
}, 30_000)

test("an empty hidden Turnstile mount respects the detection budget without attempting a solve", async () => {
  const page = {
    url: () => "https://example.com/owned-fixture",
    content: async () =>
      '<div style="display:none"><div id="cf-turnstile"></div></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>',
    frames: () => [],
    evaluate: async (fn: unknown) => (String(fn).includes('"dormant"') ? "dormant" : undefined),
  } as unknown as Page
  const started = Date.now()
  expect(await solvePageCaptchas(page, 600)).toEqual({ attempted: [], solved: [] })
  expect(Date.now() - started).toBeLessThan(1500)
})

test.each([false, true])(
  "a hidden mount can render later in the discovery window, awaited=%s",
  async (awaited) => {
    const started = Date.now()
    const ready = () => Date.now() - started >= 2400
    const page = {
      url: () => "http://owned-fixture.invalid/page",
      mainFrame: () => ({}),
      content: async () => '<div hidden><div id="cf-turnstile"></div></div>',
      frames: () => (ready() ? [{ url: () => "https://challenges.cloudflare.com/owned-fixture" }] : []),
      evaluate: async (fn: unknown) => (String(fn).includes('"dormant"') ? "dormant" : undefined),
      evaluateHandle: async () => ({
        evaluate: async (read: any) => read({ verified: () => true, rendered: () => true, disconnect() {} }),
        dispose: async () => {},
      }),
    } as unknown as Page
    expect(
      await solvePageCaptchas(page, 5000, undefined, undefined, undefined, 0, awaited ? ["turnstile"] : undefined),
    ).toEqual({ attempted: ["turnstile"], solved: ["turnstile"] })
  },
  7000,
)
