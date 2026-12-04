import { describe, expect, test } from "bun:test"
import { MainDocumentResponseTracker } from "../src/utils/mainResponse"
import { captureResponse } from "../src/utils/response"

const mainFrame = {}
const iframe = {}
const page = { mainFrame: () => mainFrame }

function response(
  url: string,
  status: number,
  headers: Record<string, string>,
  body: string,
  options: { navigation?: boolean; frame?: object; allHeaders?: Record<string, string> } = {},
) {
  return {
    url: () => url,
    status: () => status,
    headers: () => headers,
    allHeaders: async () => options.allHeaders ?? headers,
    body: async () => Buffer.from(body),
    request: () => ({
      isNavigationRequest: () => options.navigation ?? true,
      frame: () => options.frame ?? mainFrame,
    }),
  }
}

describe("MainDocumentResponseTracker", () => {
  test("keeps the final response across cross-origin redirects with coherent metadata", async () => {
    const tracker = new MainDocumentResponseTracker(page as never)
    tracker.observe(
      response("https://a.example/start", 302, { location: "https://b.example/final" }, "redirect") as never,
    )
    tracker.observe(
      response("https://b.example/final", 200, { "content-type": "text/html", "x-final": "yes" }, "origin") as never,
    )

    expect(tracker.status).toBe(200)
    expect(tracker.headers["x-final"]).toBe("yes")
    const captured = await captureResponse(tracker.response)
    expect(new TextDecoder().decode(captured.body)).toBe("origin")
    expect(captured.contentType).toBe("text/html")
  })

  test("ignores subresources and iframe navigations", () => {
    const tracker = new MainDocumentResponseTracker(page as never)
    tracker.observe(response("https://example.com/", 200, {}, "main") as never)
    tracker.observe(response("https://example.com/app.js", 404, {}, "script", { navigation: false }) as never)
    tracker.observe(response("https://challenge.example/frame", 403, {}, "frame", { frame: iframe }) as never)

    expect(tracker.status).toBe(200)
    expect(tracker.response?.url()).toBe("https://example.com/")
  })

  test("retains a terminal external-scheme redirect", () => {
    const tracker = new MainDocumentResponseTracker(page as never)
    tracker.observe(response("https://example.com/download", 301, { location: "magnet:?xt=urn:test" }, "") as never)

    expect(tracker.status).toBe(301)
    expect(tracker.headers.location).toBe("magnet:?xt=urn:test")
  })

  describe("proxy authentication challenges", () => {
    // Firefox sends no Proxy-Authorization until challenged, and Playwright reports that
    // challenge as a main-frame response before the authenticated retry.
    const challenge = () => response("https://example.com/", 407, { "proxy-authenticate": 'Basic realm="p"' }, "")
    const proxiedTracker = (recordChain = false) => new MainDocumentResponseTracker(page as never, recordChain, true)

    test("a challenge answered by the document is not the document", () => {
      const tracker = proxiedTracker()
      tracker.observe(challenge() as never)
      tracker.observe(response("https://example.com/", 200, { "content-type": "text/html" }, "ok") as never)

      expect(tracker.status).toBe(200)
      expect(tracker.proxyAuthRejected).toBe(false)
      expect(tracker.proxyChallengeUnanswered).toBe(false)
    })

    test("a challenge with nothing after it leaves no document and is unanswered", () => {
      const tracker = proxiedTracker()
      tracker.observe(challenge() as never)

      expect(tracker.response).toBeUndefined()
      expect(tracker.proxyAuthRejected).toBe(false)
      expect(tracker.proxyChallengeUnanswered).toBe(true)
    })

    test("a challenge repeated after the credentials were sent is a rejection", () => {
      const tracker = proxiedTracker()
      tracker.observe(challenge() as never)
      tracker.observe(challenge() as never)

      expect(tracker.proxyAuthRejected).toBe(true)
      expect(tracker.response).toBeUndefined()
    })

    test("a document after repeated challenges clears the rejection", () => {
      const tracker = proxiedTracker()
      tracker.observe(challenge() as never)
      tracker.observe(challenge() as never)
      tracker.observe(response("https://example.com/", 200, {}, "ok") as never)

      expect(tracker.proxyAuthRejected).toBe(false)
      expect(tracker.status).toBe(200)
    })

    test("a challenge is not a hop in the redirect chain", () => {
      const tracker = proxiedTracker(true)
      tracker.observe(challenge() as never)
      tracker.observe(response("https://example.com/", 302, { location: "https://example.com/next" }, "") as never)
      tracker.observe(response("https://example.com/next", 200, {}, "ok") as never)

      expect(tracker.redirectChain).toEqual(["https://example.com/", "https://example.com/next"])
    })

    test("a navigation the proxy refused is one it challenged again, or settled on a lone challenge", async () => {
      const settledOn = (url: string, html = "<html><body>Proxy Authentication Required</body></html>") => ({
        url: () => url,
        content: async () => html,
      })
      const target = settledOn("https://example.com/")
      const certError = settledOn("about:certerror?e=nssBadCert&u=https%3A//example.com/")
      // Firefox can keep the failed URL while showing its error page; the markup still tells.
      const errorMarkup = settledOn(
        "https://example.com/",
        '<html><head><title data-l10n-id="neterror-page-title">Problem loading page</title></head></html>',
      )

      const untouched = proxiedTracker()
      expect(await untouched.proxyRefused(target)).toBe(false)

      const lone = proxiedTracker()
      lone.observe(challenge() as never)
      expect(await lone.proxyRefused(target)).toBe(true)
      expect(await lone.proxyRefused(undefined)).toBe(false)
      expect(await lone.proxyRefused(certError)).toBe(false)
      expect(await lone.proxyRefused(settledOn("about:neterror?e=dnsNotFound"))).toBe(false)
      expect(await lone.proxyRefused(errorMarkup)).toBe(false)

      const repeated = proxiedTracker()
      repeated.observe(challenge() as never)
      repeated.observe(challenge() as never)
      expect(await repeated.proxyRefused(undefined)).toBe(true)
      expect(await repeated.proxyRefused(certError)).toBe(true)
    })

    test("from a mark only the challenges after it count", async () => {
      const target = { url: () => "https://example.com/", content: async () => "" }
      const tracker = proxiedTracker()
      tracker.observe(challenge() as never)
      const mark = tracker.proxyChallengeMark()
      expect(await tracker.proxyRefused(target, mark)).toBe(false)
      // Nothing is erased: counted from the start, the earlier challenge is still there.
      expect(await tracker.proxyRefused(target)).toBe(true)

      tracker.observe(challenge() as never)
      expect(await tracker.proxyRefused(target, mark)).toBe(true)
      expect(await tracker.proxyRefused(undefined, mark)).toBe(false)
      tracker.observe(challenge() as never)
      expect(await tracker.proxyRefused(undefined, mark)).toBe(true)
    })

    test("a challenge after the latest document counts even from an earlier mark", async () => {
      const tracker = proxiedTracker()
      const mark = tracker.proxyChallengeMark()
      tracker.observe(challenge() as never)
      tracker.observe(response("https://example.com/", 200, {}, "ok") as never)
      tracker.observe(challenge() as never)
      expect(await tracker.proxyRefused({ url: () => "https://example.com/next", content: async () => "" }, mark)).toBe(
        true,
      )
    })

    test("a document that arrives while the page is read answers the challenge", async () => {
      const tracker = proxiedTracker()
      tracker.observe(challenge() as never)
      const settled = {
        url: () => "https://example.com/",
        content: async () => {
          tracker.observe(response("https://example.com/", 200, {}, "ok") as never)
          return "<html><body>the real page</body></html>"
        },
      }
      expect(await tracker.proxyRefused(settled)).toBe(false)
    })

    test("a second challenge during the page read takes precedence over stale error markup", async () => {
      const tracker = proxiedTracker()
      tracker.observe(challenge() as never)
      const settled = {
        url: () => "https://example.com/",
        content: async () => {
          tracker.observe(challenge() as never)
          return '<html><head><title data-l10n-id="certerror-page-title">Certificate error</title></head></html>'
        },
      }
      expect(await tracker.proxyRefused(settled)).toBe(true)
    })

    test("without a proxy a 407 is the origin's own answer and stays the document", async () => {
      const tracker = new MainDocumentResponseTracker(page as never, true)
      tracker.observe(response("https://example.com/", 407, { "x-origin": "yes" }, "origin 407") as never)
      tracker.observe(response("https://example.com/", 407, { "x-origin": "yes" }, "origin 407") as never)

      expect(tracker.status).toBe(407)
      expect(tracker.headers["x-origin"]).toBe("yes")
      expect(tracker.proxyAuthRejected).toBe(false)
      expect(await tracker.proxyRefused({ url: () => "https://example.com/", content: async () => "" })).toBe(false)
      expect(tracker.redirectChain).toEqual(["https://example.com/"])
    })
  })

  test("captures cookie headers from allHeaders even when headers omits them", async () => {
    const tracker = new MainDocumentResponseTracker(page as never)
    tracker.observe(
      response("https://example.com/", 200, { "content-type": "text/html" }, "ok", {
        allHeaders: {
          "content-type": "text/html",
          "set-cookie": "session=one; Path=/; HttpOnly\nclearance=two; Path=/; Secure",
        },
      }) as never,
    )

    expect(tracker.headers["set-cookie"]).toBeUndefined()
    const captured = await captureResponse(tracker.response)
    expect(captured.responseHeaders?.["set-cookie"]).toBe(
      "session=one; Path=/; HttpOnly\nclearance=two; Path=/; Secure",
    )
  })
})
