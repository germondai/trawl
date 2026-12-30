import { describe, expect, test } from "bun:test"
import type { BrowserHandle } from "@trawl/browser"
import type { SessionData } from "@trawl/types"
import { runTier2 } from "../src/tiers/2"
import { runTier3 } from "../src/tiers/3"
import { runTier4 } from "../src/tiers/4"
import type { CaptureOptions } from "../src/utils/capture"
import { ANUBIS_CHALLENGE } from "./fixtures/anubis"

function handleWithNavigationError(message: string): BrowserHandle {
  const page = {
    route: async () => {},
    on: () => {},
    mainFrame: () => ({}),
    goto: async () => {
      throw new Error(message)
    },
  }
  const context = {
    addInitScript: async () => {},
    newPage: async () => page,
    cookies: async () => [],
    close: async () => {},
  }
  return {
    id: 1,
    lease: 1,
    headful: false,
    context: context as BrowserHandle["context"],
    browser: { newContext: async () => context } as BrowserHandle["browser"],
    fingerprint: { userAgent: "test", platform: "Linux x86_64", locale: "en-US", timezone: "UTC" },
  }
}

function handleWithBrowserErrorPage(): BrowserHandle {
  const context = {
    addInitScript: async () => {},
    cookies: async () => [],
    close: async () => {},
    newPage: async () => page,
  }
  const page = {
    route: async () => {},
    on: () => {},
    mainFrame: () => page,
    goto: async () => undefined,
    content: async () =>
      '<html><head><title data-l10n-id="neterror-page-title">Problem loading page</title></head><body>proxy failed</body></html>',
    title: async () => "Problem loading page",
    url: () => "about:neterror?e=proxyConnectFailure",
    frames: () => [],
    waitForLoadState: async () => {},
    context: () => context,
  }
  return {
    id: 1,
    lease: 1,
    headful: false,
    context: context as BrowserHandle["context"],
    browser: { newContext: async () => context } as BrowserHandle["browser"],
    fingerprint: { userAgent: "test", platform: "Linux x86_64", locale: "en-US", timezone: "UTC" },
  }
}

const CERT_ERROR_PAGE = "about:certerror?e=nssBadCert&u=https%3A//target.example/"
const CERT_ERROR_HTML =
  '<html><head><title data-l10n-id="certerror-page-title">Warning: Potential Security Risk Ahead</title></head><body>certificate</body></html>'
const PROXY_REFUSAL_HTML = `<html><head><title>407 Proxy Authentication Required</title></head><body>${"Access denied. ".repeat(20)}</body></html>`

const TARGET_HTML = `<html><head><title>Target</title></head><body>${"The target's own page. ".repeat(20)}</body></html>`

// Firefox navigates through an authenticating proxy by being challenged first, and
// Playwright reports each challenge as a main-frame response. `challenges` 407s are
// emitted before the navigation settles: by throwing `navigationError` (after which the
// page shows Firefox's certificate error page, as it does for a bad certificate), or by
// settling on `pageUrl` with `html`, answered by a 200 document when `answered` is set.
// `hop` stands for a meta-refresh hop: its challenges are emitted when the refresh reads
// the page, which by then shows `hop.pageUrl`. With `duringRead` they are emitted on the
// tier's first read of the page HTML instead, as when an automatic refresh fires early.
function handleWithProxyChallenges(
  challenges: number,
  outcome:
    | { navigationError: string; pageUrl?: string; html?: string }
    | { pageUrl: string; html: string; answered?: boolean },
  hop?: { challenges: number; pageUrl: string; duringRead?: boolean },
) {
  const listeners: Array<(response: unknown) => void> = []
  const emit = (count: number, status: number) => {
    const response = {
      url: () => "https://target.example/",
      status: () => status,
      headers: () => (status === 407 ? { "proxy-authenticate": 'Basic realm="proxy"' } : {}),
      request: () => ({ isNavigationRequest: () => true, frame: () => page }),
    }
    for (let i = 0; i < count; i++) for (const listener of listeners) listener(response)
  }
  const context = {
    addInitScript: async () => {},
    addCookies: async () => {},
    cookies: async () => [],
    close: async () => {},
    newPage: async () => page,
  }
  const settled = {
    pageUrl: outcome.pageUrl ?? CERT_ERROR_PAGE,
    html: outcome.html ?? CERT_ERROR_HTML,
  }
  let current = settled.pageUrl
  let hopped = false
  const takeHop = () => {
    if (!hop || hopped) return
    hopped = true
    emit(hop.challenges, 407)
    current = hop.pageUrl
  }
  const page = {
    route: async () => {},
    addInitScript: async () => ({ dispose: async () => {} }),
    on: (event: string, listener: (response: unknown) => void) => {
      if (event === "response") listeners.push(listener)
    },
    off: () => {},
    mainFrame: () => page,
    isClosed: () => false,
    setExtraHTTPHeaders: async () => {},
    goto: async () => {
      emit(challenges, 407)
      if ("navigationError" in outcome) throw new Error(outcome.navigationError)
      if (outcome.answered) emit(1, 200)
      return undefined
    },
    evaluate: async () => {
      if (!hop?.duringRead) takeHop()
      return { url: current, baseUrl: current, documentUrl: current, contents: [] }
    },
    content: async () => {
      if (hop?.duringRead) takeHop()
      return settled.html
    },
    title: async () => "",
    url: () => current,
    frames: () => [],
    waitForLoadState: async () => {},
    close: async () => {},
    context: () => context,
  }
  return {
    id: 1,
    lease: 1,
    headful: false,
    context: context as BrowserHandle["context"],
    browser: { newContext: async () => context } as BrowserHandle["browser"],
    fingerprint: { userAgent: "test", platform: "Linux x86_64", locale: "en-US", timezone: "UTC" },
    page,
    emit,
  } satisfies BrowserHandle & { page: typeof page; emit: typeof emit }
}

describe("browser proxy authentication", () => {
  test("a proxy rejection keeps its authentication reason when the page also closes", async () => {
    const handle = handleWithProxyChallenges(2, {
      navigationError: "page.goto: Target page, context or browser has been closed",
    })
    handle.page.isClosed = () => true
    const result = await runTier3("https://target.example/", handle, 1000, "http://user:wrong@proxy.example:8080")
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
    expect(result.html).toBeUndefined()
  })

  test("a pending reload's first challenge does not reject the previous settled page", async () => {
    const handle = handleWithProxyChallenges(0, {
      pageUrl: "https://target.example/",
      html: TARGET_HTML,
      answered: true,
    })
    handle.page.addInitScript = async () => ({ dispose: async () => handle.emit(1, 407) })
    handle.page.waitForLoadState = async () => handle.emit(1, 200)
    const result = await runTier3(
      "https://target.example/",
      handle,
      1_500,
      "http://user:secret@proxy.example:8080",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { sessionStorage: new Map([["https://target.example", [["key", "value"]]]]) },
    )
    expect(result.status).toBe("success")
    expect(result.html).toContain("The target's own page.")
  })

  test.each([
    ["Tier 3", runTier3],
    ["Tier 4", runTier4],
  ] as const)("%s rejects authentication refused while the page loads", async (_, runTier) => {
    const handle = handleWithProxyChallenges(0, {
      pageUrl: "https://target.example/",
      html: TARGET_HTML,
      answered: true,
    })
    let refused = false
    handle.page.waitForLoadState = async () => {
      refused = true
      handle.emit(2, 407)
    }
    handle.page.content = async () => (refused ? PROXY_REFUSAL_HTML : TARGET_HTML)
    const result = await runTier("https://target.example/", handle, 1_500, "http://user:wrong@proxy.example:8080")
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
    expect(result.html).toBeUndefined()
  })

  test("a proxy rejection during history capture cannot be returned as success", async () => {
    const handle = handleWithProxyChallenges(0, {
      pageUrl: "https://target.example/",
      html: TARGET_HTML,
      answered: true,
    })
    const result = await runTier4(
      "https://target.example/",
      handle,
      1_500,
      "http://user:wrong@proxy.example:8080",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { historySnapshot: async () => handle.emit(2, 407) },
    )
    expect(result.reason).toBe("proxy-authentication-failed")
    expect(result.html).toBeUndefined()
  })

  test("a page read failure after a late rejection keeps the authentication reason", async () => {
    const handle = handleWithProxyChallenges(0, {
      pageUrl: "https://target.example/",
      html: TARGET_HTML,
      answered: true,
    })
    handle.page.waitForLoadState = async () => {
      handle.emit(2, 407)
      handle.page.content = async () => {
        throw new Error("Execution context was destroyed")
      }
    }
    const result = await runTier4("https://target.example/", handle, 1_500, "http://user:wrong@proxy.example:8080")
    expect(result.reason).toBe("proxy-authentication-failed")
    expect(result.html).toBeUndefined()
  })

  test("a challenge repeated after the credentials were sent is an authentication failure", async () => {
    // Firefox's own error for a refused retry reads like an unreachable proxy.
    const result = await runTier3(
      "https://target.example",
      handleWithProxyChallenges(2, { navigationError: "NS_ERROR_PROXY_CONNECTION_REFUSED" }),
      1_000,
      "http://user:wrong@proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
  })

  test("a navigation that fails after the first challenge fails for its own reason", async () => {
    const result = await runTier4(
      "https://target.example",
      handleWithProxyChallenges(1, { navigationError: "page.goto: SSL_ERROR_BAD_CERT_DOMAIN" }),
      1_500,
      "http://user:secret@proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-connection-failed")
    expect(result.html).toBeUndefined()
  })

  test("a navigation that settles on Firefox's error page after the first challenge is read from that page", async () => {
    const result = await runTier4(
      "https://target.example",
      handleWithProxyChallenges(1, { pageUrl: CERT_ERROR_PAGE, html: CERT_ERROR_HTML }),
      1_500,
      "http://user:secret@proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-connection-failed")
  })

  test("a navigation that times out after the first challenge is not an authentication failure", async () => {
    const result = await runTier3(
      "https://target.example",
      handleWithProxyChallenges(1, { navigationError: "page.goto: Timeout 30000ms exceeded." }),
      1_500,
      "http://user:secret@proxy.example:8080",
    )
    expect(result.reason).not.toBe("proxy-authentication-failed")
  })

  test("a navigation that settles on the proxy's own refusal is an authentication failure", async () => {
    // No credentials in the proxy URL, so Firefox has nothing to answer the challenge with.
    const result = await runTier3(
      "https://target.example",
      handleWithProxyChallenges(1, { pageUrl: "https://target.example/", html: PROXY_REFUSAL_HTML }),
      1_500,
      "http://proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
    expect(result.html).toBeUndefined()
  })

  test.each([
    ["Tier 3", runTier3],
    ["Tier 4", runTier4],
  ] as const)("%s returns the document that answered the first challenge", async (_, runTier) => {
    // The ordinary authenticated navigation: one challenge, then the target's page.
    const result = await runTier(
      "https://target.example",
      handleWithProxyChallenges(1, { pageUrl: "https://target.example/", html: TARGET_HTML, answered: true }),
      1_500,
      "http://user:secret@proxy.example:8080",
    )
    expect(result.status).toBe("success")
    expect(result.statusCode).toBe(200)
    expect(result.html).toContain("The target's own page.")
  })

  test("a meta-refresh hop the proxy challenges again is an authentication failure", async () => {
    const result = await runTier3(
      "https://target.example",
      handleWithProxyChallenges(
        0,
        { pageUrl: "https://target.example/", html: TARGET_HTML },
        { challenges: 2, pageUrl: "about:neterror?e=proxyConnectFailure" },
      ),
      1_500,
      "http://user:wrong@proxy.example:8080",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { followMetaRefresh: true },
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
  })

  test("a meta-refresh hop that settles on the proxy's refusal is an authentication failure", async () => {
    const result = await runTier4(
      "https://target.example",
      handleWithProxyChallenges(
        0,
        { pageUrl: "https://target.example/", html: TARGET_HTML },
        { challenges: 1, pageUrl: "https://target.example/next" },
      ),
      1_500,
      "http://proxy.example:8080",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { followMetaRefresh: true },
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
    expect(result.html).toBeUndefined()
  })

  test("a meta-refresh hop challenged before the refresh is followed still counts", async () => {
    // An automatic refresh can fire while the tier is still reading the first page.
    const result = await runTier3(
      "https://target.example",
      handleWithProxyChallenges(
        0,
        { pageUrl: "https://target.example/", html: TARGET_HTML },
        { challenges: 1, pageUrl: "https://target.example/next", duringRead: true },
      ),
      1_500,
      "http://proxy.example:8080",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { followMetaRefresh: true },
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
  })

  test("a meta-refresh after a navigation that timed out past the first challenge is not an authentication failure", async () => {
    // The first challenge belongs to the navigation that timed out, not to the refresh.
    const result = await runTier3(
      "https://target.example",
      handleWithProxyChallenges(1, {
        navigationError: "page.goto: Timeout 30000ms exceeded.",
        pageUrl: "about:blank",
        html: "<html><head></head><body></body></html>",
      }),
      1_500,
      "http://user:secret@proxy.example:8080",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { followMetaRefresh: true },
    )
    expect(result.reason).not.toBe("proxy-authentication-failed")
  })

  test("Firefox's error page told by its markup is not the proxy's refusal", async () => {
    // Firefox can keep the failed URL while it shows its error page.
    const result = await runTier4(
      "https://target.example",
      handleWithProxyChallenges(1, { pageUrl: "https://target.example/", html: CERT_ERROR_HTML }),
      1_500,
      "http://user:secret@proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).not.toBe("proxy-authentication-failed")
    expect(result.html).toBeUndefined()
  })

  test("a meta-refresh hop that fails after a lone challenge keeps the refresh's reason", async () => {
    const result = await runTier3(
      "https://target.example",
      handleWithProxyChallenges(
        0,
        { pageUrl: "https://target.example/", html: TARGET_HTML },
        { challenges: 1, pageUrl: CERT_ERROR_PAGE },
      ),
      1_500,
      "http://user:secret@proxy.example:8080",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { followMetaRefresh: true },
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("meta-refresh-navigation-failed")
  })

  test("without a proxy, repeated 407s are the origin's and not a proxy rejection", async () => {
    const result = await runTier3(
      "https://target.example",
      handleWithProxyChallenges(2, { navigationError: "NS_ERROR_CONNECTION_REFUSED" }),
      1_000,
    )
    expect(result.reason).not.toBe("proxy-authentication-failed")
  })
})

// A page that opens on an Anubis challenge, which then clears to the target, after which the
// tier follows the destination's refresh. The proxy challenges that refresh `hopChallenges`
// times. Anubis's waiter and the refresh both read the page through `evaluate`, so every
// sample answers both readers: two stable samples clear Anubis, and the next is the refresh.
function handleWithAnubisThenRefresh(hopChallenges: number): BrowserHandle {
  const listeners: Array<(response: unknown) => void> = []
  const challenge = {
    url: () => "https://target.example/",
    status: () => 407,
    headers: () => ({ "proxy-authenticate": 'Basic realm="proxy"' }),
    request: () => ({ isNavigationRequest: () => true, frame: () => page }),
  }
  const context = {
    addInitScript: async () => {},
    cookies: async () => [],
    close: async () => {},
    newPage: async () => page,
  }
  let samples = 0
  const page = {
    route: async () => {},
    on: (event: string, listener: (response: unknown) => void) => {
      if (event === "response") listeners.push(listener)
    },
    off: () => {},
    mainFrame: () => page,
    goto: async () => undefined,
    evaluate: async () => {
      samples++
      if (samples === 3) for (let i = 0; i < hopChallenges; i++) for (const listener of listeners) listener(challenge)
      const url = "https://target.example/"
      return { ready: true, content: true, url, baseUrl: url, documentUrl: url, contents: [] }
    },
    content: async () => (samples < 2 ? ANUBIS_CHALLENGE : TARGET_HTML),
    title: async () => "",
    url: () => "https://target.example/",
    isClosed: () => false,
    frames: () => [],
    waitForLoadState: async () => {},
    context: () => context,
  }
  return {
    id: 1,
    lease: 1,
    headful: false,
    context: context as BrowserHandle["context"],
    browser: { newContext: async () => context } as BrowserHandle["browser"],
    fingerprint: { userAgent: "test", platform: "Linux x86_64", locale: "en-US", timezone: "UTC" },
  }
}

describe("browser proxy authentication after Anubis", () => {
  const afterAnubis = (hopChallenges: number) =>
    runTier3(
      "https://target.example",
      handleWithAnubisThenRefresh(hopChallenges),
      5_000,
      "http://user:wrong@proxy.example:8080",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { followMetaRefresh: true },
    )

  test("a refresh the proxy challenges again after Anubis clears is an authentication failure", async () => {
    const result = await afterAnubis(2)
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
  })

  test("a refresh after Anubis clears that settles on a lone challenge is an authentication failure", async () => {
    const result = await afterAnubis(1)
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
  })

  test("a refresh after Anubis clears with no challenge returns the destination", async () => {
    const result = await afterAnubis(0)
    expect(result.status).toBe("success")
    expect(result.html).toContain("The target's own page.")
  })
})

describe("Tier 2 proxy authentication", () => {
  const session: SessionData = { cookies: [], userAgent: "cached-user-agent", savedAt: 1 }
  const tier2 = (handle: BrowserHandle, proxyUrl: string, capture: CaptureOptions = {}) =>
    runTier2(
      "https://target.example",
      handle,
      session,
      1_500,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      capture,
      proxyUrl,
    )

  test("a rejection while loading Firefox's error page remains an authentication failure", async () => {
    const handle = handleWithProxyChallenges(0, {
      pageUrl: "https://target.example/",
      html: TARGET_HTML,
      answered: true,
    })
    let refused = false
    handle.page.waitForLoadState = async () => {
      refused = true
      handle.emit(2, 407)
    }
    handle.page.content = async () => (refused ? CERT_ERROR_HTML : TARGET_HTML)
    const result = await tier2(handle, "http://user:wrong@proxy.example:8080")
    expect(result.reason).toBe("proxy-authentication-failed")
    expect(result.html).toBeUndefined()
  })

  test("a rejection during history capture cannot be returned as success", async () => {
    const handle = handleWithProxyChallenges(0, {
      pageUrl: "https://target.example/",
      html: TARGET_HTML,
      answered: true,
    })
    const result = await tier2(handle, "http://user:wrong@proxy.example:8080", {
      historySnapshot: async () => handle.emit(2, 407),
    })
    expect(result.reason).toBe("proxy-authentication-failed")
    expect(result.html).toBeUndefined()
  })

  test("a navigation that settles on the proxy's own refusal is an authentication failure, not content", async () => {
    const result = await tier2(
      handleWithProxyChallenges(1, { pageUrl: "https://target.example/", html: PROXY_REFUSAL_HTML }),
      "http://proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
    expect(result.html).toBeUndefined()
  })

  test("a challenge repeated after the credentials were sent is an authentication failure", async () => {
    const result = await tier2(
      handleWithProxyChallenges(2, { navigationError: "NS_ERROR_PROXY_CONNECTION_REFUSED" }),
      "http://user:wrong@proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
  })

  test("a navigation that fails after the first challenge fails for its own reason", async () => {
    const result = await tier2(
      handleWithProxyChallenges(1, { navigationError: "page.goto: SSL_ERROR_BAD_CERT_DOMAIN" }),
      "http://user:secret@proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toContain("SSL_ERROR_BAD_CERT_DOMAIN")
  })

  test("a challenge answered by the document returns the document", async () => {
    const result = await tier2(
      handleWithProxyChallenges(1, { pageUrl: "https://target.example/", html: TARGET_HTML, answered: true }),
      "http://user:secret@proxy.example:8080",
    )
    expect(result.status).toBe("success")
    expect(result.statusCode).toBe(200)
    expect(result.html).toContain("The target's own page.")
  })

  test("Firefox's error page told by its markup is not the proxy's refusal", async () => {
    const result = await tier2(
      handleWithProxyChallenges(1, { pageUrl: "https://target.example/", html: CERT_ERROR_HTML }),
      "http://user:secret@proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).not.toBe("proxy-authentication-failed")
    expect(result.html).toBeUndefined()
  })

  test("a meta-refresh hop that settles on the proxy's refusal is an authentication failure", async () => {
    const result = await tier2(
      handleWithProxyChallenges(
        0,
        { pageUrl: "https://target.example/", html: TARGET_HTML },
        { challenges: 1, pageUrl: "https://target.example/next" },
      ),
      "http://proxy.example:8080",
      { followMetaRefresh: true },
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
  })

  test("a meta-refresh hop challenged before the refresh is followed still counts", async () => {
    const result = await tier2(
      handleWithProxyChallenges(
        0,
        { pageUrl: "https://target.example/", html: TARGET_HTML },
        { challenges: 1, pageUrl: "https://target.example/next", duringRead: true },
      ),
      "http://proxy.example:8080",
      { followMetaRefresh: true },
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
  })

  test("a meta-refresh hop the proxy challenges again is an authentication failure", async () => {
    const result = await tier2(
      handleWithProxyChallenges(
        0,
        { pageUrl: "https://target.example/", html: TARGET_HTML },
        { challenges: 2, pageUrl: "about:neterror?e=proxyConnectFailure" },
      ),
      "http://user:wrong@proxy.example:8080",
      { followMetaRefresh: true },
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-authentication-failed")
  })
})

describe("browser proxy network failures", () => {
  test("normalizes Chromium proxy failures in Tier 3", async () => {
    const result = await runTier3(
      "https://target.example",
      handleWithNavigationError("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED"),
      1_000,
      "http://proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-connection-failed")
  })

  test("normalizes Firefox proxy failures in Tier 3", async () => {
    const result = await runTier3(
      "https://target.example",
      handleWithNavigationError("NS_ERROR_PROXY_CONNECTION_REFUSED"),
      1_000,
      "http://proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-connection-failed")
  })

  test("normalizes Firefox proxy failures in Tier 4", async () => {
    const result = await runTier4(
      "https://target.example",
      handleWithNavigationError("NS_ERROR_PROXY_BAD_GATEWAY"),
      1_000,
      "socks5://proxy.example:1080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-connection-failed")
  })

  test("retains origin network errors when Tier 3 is direct", async () => {
    const result = await runTier3(
      "https://target.example",
      handleWithNavigationError("page.goto: net::ERR_CONNECTION_REFUSED"),
      1_000,
    )
    expect(result.status).toBe("error")
    expect(result.reason).toContain("ERR_CONNECTION_REFUSED")
  })

  test("Tier 3 never returns Firefox's proxy error page as successful content", async () => {
    const result = await runTier3(
      "https://target.example",
      handleWithBrowserErrorPage(),
      1_500,
      "http://proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-connection-failed")
    expect(result.html).toBeUndefined()
  })

  test("Tier 4 never returns Firefox's proxy error page as successful content", async () => {
    const result = await runTier4(
      "https://target.example",
      handleWithBrowserErrorPage(),
      1_500,
      "http://proxy.example:8080",
    )
    expect(result.status).toBe("error")
    expect(result.reason).toBe("proxy-connection-failed")
    expect(result.html).toBeUndefined()
  })
})
