import type { Page, Response } from "patchright"
import { captureLimit } from "./captureConfig"
import { isBrowserErrorPage } from "./detect"
import type { MinimalResponse } from "./response"

type NavigationResponse = MinimalResponse & Pick<Response, "request">
type SettledPage = Pick<Page, "url" | "content">

// A redirect loop is capped by the browser long before this, but the chain is caller-
// visible data so it gets a bound of its own.
const MAX_REDIRECT_ENTRIES = captureLimit(process.env.REDIRECT_MAX_ENTRIES, 50)
const MAX_REDIRECT_URL_CHARS = captureLimit(process.env.REDIRECT_MAX_URL_CHARS, 2_000)
const MAX_REDIRECT_TOTAL_CHARS = captureLimit(process.env.REDIRECT_MAX_TOTAL_CHARS, 1_000_000)
const FIREFOX_ERROR_PAGE = /^about:(?:neterror|certerror)/i

/**
 * Tracks the latest top-level document response across redirects.
 *
 * Through a proxy, a 407 is never the document. Firefox sends no Proxy-Authorization
 * until a proxy challenges it, and Playwright reports that challenge as a main-frame
 * response before the authenticated retry. One 407 therefore starts the first navigation
 * of every fresh context through an authenticating proxy (Firefox then caches the
 * credentials for the context); a second one in a row, with no document after it, means
 * the proxy refused the credentials it was then given. A scheme that legitimately
 * challenges twice (Digest `stale=true`, NTLM) still ends in a document, which clears it.
 * Without a proxy a 407 can only be the origin's own answer, so it is kept as the document.
 */
export class MainDocumentResponseTracker {
  private latest?: NavigationResponse
  // Challenges seen so far, and how many of them came before the latest document. Only
  // ever counted up, so a check can count from a mark without erasing anything.
  private proxyChallenges = 0
  private proxyChallengesBeforeDocument = 0
  private readonly chain: string[] = []
  private chainChars = 0

  constructor(
    private readonly page: Pick<Page, "mainFrame">,
    private readonly recordChain = false,
    private readonly proxied = false,
  ) {}

  observe(response: NavigationResponse): void {
    try {
      const request = response.request()
      if (!request.isNavigationRequest() || request.frame() !== this.page.mainFrame()) return
      if (this.proxied && response.status() === 407) {
        this.proxyChallenges++
        return
      }
      this.proxyChallengesBeforeDocument = this.proxyChallenges
      this.latest = response
      if (this.recordChain) this.record(response.url())
    } catch {
      // A response can disappear while Firefox is replacing a challenge document.
    }
  }

  private record(url: string): void {
    if (
      this.chain.length >= MAX_REDIRECT_ENTRIES ||
      url.length > MAX_REDIRECT_URL_CHARS ||
      this.chainChars + url.length > MAX_REDIRECT_TOTAL_CHARS ||
      this.chain.includes(url)
    )
      return
    this.chain.push(url)
    this.chainChars += url.length
  }

  get response(): MinimalResponse | undefined {
    return this.latest
  }

  get status(): number {
    return this.latest?.status() ?? 200
  }

  get headers(): Record<string, string> {
    return this.latest?.headers() ?? {}
  }

  /** Challenges since the latest document, counting only those after `since` (a mark). */
  private unansweredChallenges(since = 0): number {
    return this.proxyChallenges - Math.max(this.proxyChallengesBeforeDocument, since)
  }

  /** The proxy challenged the authenticated retry too, so it refused the credentials. */
  get proxyAuthRejected(): boolean {
    return this.unansweredChallenges() >= 2
  }

  /**
   * The last main-frame response was a proxy challenge, with no document after it. With
   * a navigation that went on to fail this is only the normal first challenge; with one
   * that settled, the page on screen is the proxy's own refusal.
   */
  get proxyChallengeUnanswered(): boolean {
    return this.unansweredChallenges() >= 1
  }

  /**
   * A mark for `proxyRefused`'s `since`, taken as soon as a navigation settles, so the
   * checks after a further navigation (a meta-refresh hop) do not count a challenge from
   * one that already failed for its own reason. Take it synchronously, with no `await`
   * since the navigation settled, or a challenge from the hop can land before it.
   */
  proxyChallengeMark(): number {
    return this.proxyChallenges
  }

  /**
   * Whether the proxy refused the navigation: it challenged again after the credentials
   * were sent, or a lone challenge is what the navigation settled on. `settled` is the page
   * once the navigation settled, or undefined when it failed or timed out: a lone challenge
   * before a failure is the normal first one, and a navigation that ends on Firefox's own
   * error page (told by its URL or its markup) failed for the reason that page gives. Only
   * challenges after `since` (from `proxyChallengeMark`) count.
   */
  async proxyRefused(settled: SettledPage | undefined, since = 0): Promise<boolean> {
    if (this.unansweredChallenges(since) >= 2) return true
    if (this.unansweredChallenges(since) < 1 || !settled) return false
    if (FIREFOX_ERROR_PAGE.test(settled.url())) return false
    const markup = await settled.content().catch(() => "")
    // A document that arrived during the read answered the challenge.
    if (this.unansweredChallenges(since) < 1) return false
    // The authenticated retry can be refused during that same read.
    if (this.unansweredChallenges(since) >= 2) return true
    return !isBrowserErrorPage(markup)
  }

  /** URLs the main document walked, in order. Empty unless chain recording was asked for. */
  get redirectChain(): string[] {
    return [...this.chain]
  }
}

export type MainDocumentResponseTracking = MainDocumentResponseTracker & { dispose(): void }

export function trackMainDocumentResponses(
  page: Page,
  options: { redirectChain?: boolean; proxied?: boolean } = {},
): MainDocumentResponseTracking {
  const tracker = new MainDocumentResponseTracker(page, options.redirectChain, options.proxied)
  const observe = (response: NavigationResponse) => tracker.observe(response)
  page.on("response", observe)
  // Pages retained by a session outlive one request, so the listener must be
  // removable; disposal on a closing page is a harmless no-op.
  return Object.assign(tracker, {
    dispose: () => {
      page.off("response", observe)
    },
  })
}

export const redirectSettings = Object.freeze({
  REDIRECT_MAX_ENTRIES: MAX_REDIRECT_ENTRIES,
  REDIRECT_MAX_URL_CHARS: MAX_REDIRECT_URL_CHARS,
  REDIRECT_MAX_TOTAL_CHARS: MAX_REDIRECT_TOTAL_CHARS,
})
