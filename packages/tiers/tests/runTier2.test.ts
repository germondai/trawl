import { describe, expect, test } from "bun:test"
import type { BrowserHandle } from "@trawl/browser"
import type { SessionData } from "@trawl/types"
import { runTier2 } from "../src/tiers/2"

const session: SessionData = {
  cookies: [
    {
      name: "session_id",
      value: "cached-session",
      domain: ".example.com",
      path: "/",
      expires: 2_000_000_000,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ],
  userAgent: "cached-user-agent",
  savedAt: 1,
}

const handleWithContext = (context: BrowserHandle["context"]): BrowserHandle => ({
  id: 3,
  lease: 7,
  headful: false,
  context,
  browser: {},
  fingerprint: {
    userAgent: "pool-user-agent",
    platform: "Linux x86_64",
    locale: "en-US",
    timezone: "UTC",
  },
})

describe("runTier2", () => {
  test("returns an error when the acquired pool context is already closed", async () => {
    const playwrightError = "browserContext.newPage: Target page, context or browser has been closed"
    const handle = handleWithContext({
      newPage: () => Promise.reject(new Error(playwrightError)),
    })

    const result = await runTier2("https://example.com", handle, session, 100)

    expect(result.status).toBe("error")
    expect(result.reason).toBe(playwrightError)
  })

  test.each([
    ["same-origin", "https://example.com/final?ok=1"],
    ["cross-origin", "https://other.example/final?ok=1"],
  ])("returns only final-page cookies after %s navigation", async (_kind, finalUrl) => {
    let injectedCookies: unknown
    let userAgent: Record<string, string> | undefined
    let pageClosed = false
    let cookieUrl: string | string[] | undefined
    const otherCookie = { ...session.cookies[0]!, domain: "other.example", value: "other-site-session" }
    const expectedCookies = finalUrl.startsWith("https://example.com/") ? session.cookies : [otherCookie]
    const lifecycle: string[] = []
    const page = {
      url: () => finalUrl,
      setExtraHTTPHeaders: async (headers: Record<string, string>) => {
        userAgent = headers
      },
      on: () => {},
      goto: async () => {},
      waitForLoadState: async () => {},
      content: async () => "<html><body>pool context content</body></html>",
      close: async () => {
        lifecycle.push("closed")
        pageClosed = true
      },
    }
    const context = {
      newPage: async () => page,
      addCookies: async (cookies: unknown) => {
        injectedCookies = cookies
      },
      cookies: async (urls?: string | string[]) => {
        cookieUrl = urls
        return urls === finalUrl ? expectedCookies : [...session.cookies, otherCookie]
      },
    }

    const result = await runTier2(
      "https://example.com",
      handleWithContext(context),
      session,
      100,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        solveEmbeddedCaptchas: false,
        observePage: (observed, tier, browser, remaining) => {
          expect(observed as unknown).toBe(page)
          expect(tier).toBe(2)
          expect(browser).toEqual({ id: 3, headful: false })
          expect(remaining()).toBeGreaterThan(0)
          lifecycle.push("observed")
          return () => {
            lifecycle.push("released")
          }
        },
      },
    )

    expect(result.status).toBe("success")
    expect(result.html).toContain("pool context content")
    expect(result.effectiveUrl).toBe(finalUrl)
    expect(result.cookies).toEqual(expectedCookies)
    expect(cookieUrl).toBe(finalUrl)
    expect(injectedCookies).toEqual(session.cookies)
    expect(userAgent).toEqual({ "User-Agent": session.userAgent })
    expect(pageClosed).toBe(true)
    expect(lifecycle).toEqual(["observed", "released", "closed"])
  })
})
