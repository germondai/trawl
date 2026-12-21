import type { BrowserHandle } from "@trawl/browser"
import { closeTemporaryContext, FINGERPRINT, newFreshContext } from "@trawl/browser"
import type { Cookie } from "@trawl/types"
import { capturePageFavicons } from "../favicons"
import { solveAnubis } from "../solvers/anubis"
import { solvePageCaptchas } from "../solvers"
import { hasBaxiaNcWidget, solveBaxiaNc } from "../solvers/baxiaNc"
import { waitForBaxiaNavigation } from "../utils/baxiaWait"
import { reportBlocked } from "../utils/blockedEvidence"
import {
  captureBrowserDocument,
  captureHistorySnapshot,
  observeBrowserPage,
  waitForBrowserLoad,
} from "../utils/browserCapture"
import { persistentBrowserWall } from "../utils/browserWall"
import { widgetOutcomes } from "../utils/captchaOutcomes"
import { attachPageCapture, type CaptureOptions } from "../utils/capture"
import { routeChallengeWait } from "../utils/challengeRouter"
import { normalizeInputCookies, snapshotChallengeCookies, toCookies } from "../utils/cookies"
import { DeadlineError, RequestBudget, sleep } from "../utils/deadline"
import {
  type ChallengeType,
  hasAnubisChallenge,
  isBrowserErrorPage,
  isCloudflarePage,
  terminalResponseFailure,
} from "../utils/detect"
import { type MainDocumentResponseTracking, trackMainDocumentResponses } from "../utils/mainResponse"
import { followMetaRefresh } from "../utils/metaRefresh"
import { isHardNetworkFailure } from "../utils/network"
import { installOutboundPolicy, type OutboundUrlValidator } from "../utils/outboundPolicy"
import { installPostReplayRoute } from "../utils/postReplay"
import {
  isProxyTransportFailure,
  normalizeProxyError,
  proxyAuthenticationFailure,
  proxyResponseFailure,
} from "../utils/proxyFailure"
import {
  browserDocumentHtml,
  type CapturedResponse,
  captureResponse,
  isCharsetLessUtf8HtmlFragment,
  isHtmlContentType,
  isNonHtmlTextContentType,
} from "../utils/response"
import type { RouteLike } from "../utils/sanitize"
import { routeContinueOverrides } from "../utils/sanitize"
import { restoreSessionStorage } from "../utils/sessionStorage"
import type { BrowserTierResult } from "./browserResult"

// A persistent wall does not establish an IP cause or prove that clearance was issued.
const PERSISTENT_CHALLENGE_REASONS: Partial<Record<ChallengeType, string>> = {
  imperva: "challenge-persisted (Imperva access wall remained; different egress may help)",
  akamai: "challenge-persisted (Akamai access wall remained; different egress may help)",
  "ddos-guard": "challenge-persisted (DDoS-Guard access wall remained; different egress may help)",
  "aws-waf": "challenge-persisted (AWS WAF access wall remained; different egress may help)",
  datadome:
    "datadome-persistent (DataDome access wall remained; check BROWSER_HEADFUL_POOL_SIZE; different egress may help)",
}

const DEFAULT_PERSISTENT_CHALLENGE_REASON =
  "challenge-persisted (Cloudflare access wall remained; different egress may help)"

const PAGE_SETTLE_MS = 600

async function runBrowserTierTask<T extends 3 | 4>(
  tier: T,
  url: string,
  handle: BrowserHandle,
  _maxTimeout: number,
  proxyUrl?: string,
  extraHeaders?: Record<string, string>,
  method?: string,
  body?: string | Buffer<ArrayBuffer>,
  validateOutboundUrl?: OutboundUrlValidator,
  screenshot?: boolean,
  capture: CaptureOptions = {},
  ignoreCertificateErrors?: boolean,
): Promise<BrowserTierResult<T>> {
  const start = Date.now()

  // Fresh contexts isolate ordinary solves; named sessions retain their login state.
  let context: Awaited<ReturnType<typeof newFreshContext>> | undefined
  let openingContext: ReturnType<typeof newFreshContext> | undefined
  let refusalTracker: MainDocumentResponseTracking | undefined

  const budget = capture.budget
  if (!budget) throw new Error("Browser task requires an operation budget")
  let cleanup: Promise<void> | undefined
  const close = () =>
    (cleanup ??= closeTemporaryContext(
      capture.sessionContext ? undefined : (openingContext ?? context),
      handle.requestBrowserReplacement,
      `tier${tier} context cleanup timed out`,
    ))
  let disown = () => {}
  let stopObserving: (() => void) | undefined
  // Request captures and overrides must not outlive their operation on a kept page.
  const pageTeardowns: Array<() => unknown> = []
  try {
    openingContext = capture.sessionContext
      ? Promise.resolve(capture.sessionContext)
      : newFreshContext(handle.browser, {
          proxy: capture.networkProxy ? await budget.run(async () => capture.networkProxy?.(proxyUrl)) : proxyUrl,
          onCreated: handle.noteTemporaryContext,
          requestReplacement: handle.requestBrowserReplacement,
          ignoreHttpsErrors: ignoreCertificateErrors,
        })
    disown = budget.own(close)
    context = await openingContext
    budget.check()
    if (capture.cookies?.length) {
      await context.clearCookies()
      await context.addCookies(normalizeInputCookies(capture.cookies, url))
    }
    const page = capture.sessionPage ?? (await context.newPage())
    if (capture.observePage) stopObserving = observeBrowserPage(page, tier, handle, capture, budget)
    const storageRestore =
      !capture.sessionPage && capture.sessionStorage?.size
        ? await restoreSessionStorage(page, capture.sessionStorage)
        : undefined
    budget.check()
    page.setDefaultTimeout?.(Math.max(1, budget.remaining()))
    await capture.externalCaptcha?.preparePage(page)
    await installOutboundPolicy(page, validateOutboundUrl)
    const initialCookies = snapshotChallengeCookies(await context.cookies())
    if (capture.postReplay) {
      pageTeardowns.push(await installPostReplayRoute(page, url, extraHeaders, body, capture.postReplay))
    } else if ((extraHeaders && Object.keys(extraHeaders).length > 0) || method === "POST") {
      const override = (route: RouteLike) => {
        route.continue(routeContinueOverrides(route, extraHeaders, method, body))
      }
      await page.route(url, override)
      pageTeardowns.push(() => page.unroute(url, override))
    }

    const pageCapture = attachPageCapture(page, capture)
    pageTeardowns.push(() => pageCapture.drain(0))
    const mainResponse = trackMainDocumentResponses(page, {
      redirectChain: capture.redirectChain,
      proxied: Boolean(proxyUrl),
    })
    refusalTracker = mainResponse
    pageTeardowns.push(() => mainResponse.dispose())

    // CF challenges can trigger sub-navigations that throw "navigation interrupted" -
    // we catch those so we can continue. Hard failures (DNS, connection refused) are
    // rethrown so they surface as proper errors.
    const gotoErr = await page
      .goto(url, {
        waitUntil: "domcontentloaded",
        timeout: Math.max(1, Math.min(budget.remaining(), 30_000)),
      })
      .catch((e: Error) => e)
    // Before any other await: a refresh hop's challenges must land after this mark.
    const afterGoto = mainResponse.proxyChallengeMark()

    // Before the network-failure check: Firefox reports a refused retry as
    // NS_ERROR_PROXY_CONNECTION_REFUSED, which would read as an unreachable proxy.
    if (proxyUrl && (await mainResponse.proxyRefused(gotoErr instanceof Error ? undefined : page))) {
      return proxyAuthenticationFailure(tier, start)
    }
    await storageRestore?.dispose()

    // Abort early on hard network failures - no point running challenge wait
    if (isHardNetworkFailure(gotoErr)) {
      return {
        tier,
        status: "error",
        durationMs: Date.now() - start,
        reason:
          tier === 4 || (proxyUrl && isProxyTransportFailure(gotoErr))
            ? normalizeProxyError(gotoErr)
            : gotoErr.message.split("\n")[0],
      }
    }
    const earlyProxyFailure = proxyUrl ? proxyResponseFailure(mainResponse.status, mainResponse.headers) : undefined
    if (earlyProxyFailure) {
      return { tier, status: "error", durationMs: Date.now() - start, reason: earlyProxyFailure }
    }
    if (page.isClosed?.()) {
      return {
        tier,
        status: "error",
        durationMs: Date.now() - start,
        reason: gotoErr instanceof Error ? gotoErr.message.split("\n")[0] : "browser-page-closed",
      }
    }
    // Otherwise (navigation interrupted by CF redirect) - fall through and keep going

    const anubisRefresh = capture.followMetaRefresh && hasAnubisChallenge(await page.content().catch(() => ""))
    const followRefresh = capture.followMetaRefresh && !anubisRefresh
    // A refresh hop is a navigation of its own, and the proxy can refuse it too. Only
    // challenges after `goto` count, since it may have failed after its first one. Only a
    // refresh that completed settled anywhere; a failed hop can leave the target shown.
    const refresh = followRefresh ? await followMetaRefresh(page, budget.remaining(), validateOutboundUrl) : undefined
    if (
      refresh &&
      proxyUrl &&
      (await mainResponse.proxyRefused(refresh.status === "ok" ? page : undefined, afterGoto))
    ) {
      return proxyAuthenticationFailure(tier, start)
    }
    if (refresh && refresh.status !== "ok") {
      return { tier, status: refresh.status, durationMs: Date.now() - start, reason: refresh.reason }
    }

    const remaining = budget.remaining()
    let peekHtml = await page.content().catch(() => "")
    // The browser tier reaches anubis pages too; solve the PoW here so the router below never
    // sees a challenge it does not know.
    console.log(`[anubis] hook flag=${capture.anubisDetected} challenge=${hasAnubisChallenge(peekHtml)}`)
    if (capture.anubisDetected && hasAnubisChallenge(peekHtml) && (await solveAnubis(page, remaining, budget.signal))) {
      if (await page.reload().then(() => true).catch(() => false)) peekHtml = await page.content().catch(() => "")
    }
    const terminal = terminalResponseFailure(peekHtml, mainResponse.headers)
    if (terminal) {
      if (terminal.status === "blocked")
        await reportBlocked(
          page,
          capture.blockedEvidence,
          { tier, ...terminal, statusCode: mainResponse.status, html: peekHtml },
          budget.remaining(),
        )
      return { tier, ...terminal, durationMs: Date.now() - start }
    }
    const cloudflareWall = isCloudflarePage(peekHtml, mainResponse.headers)
    const challengeTimeout =
      cloudflareWall && capture.cloudflareDeadline !== undefined
        ? Math.max(0, Math.min(remaining, capture.cloudflareDeadline - Date.now()))
        : remaining
    const {
      challengeType,
      resolution,
      captchasSolved: wallCaptchas,
    } = await routeChallengeWait(
      page,
      peekHtml,
      mainResponse.headers,
      challengeTimeout,
      refresh?.url ?? url,
      undefined,
      mainResponse.status,
      initialCookies,
      () => mainResponse.headers,
      capture.externalCaptcha,
      proxyUrl,
      budget.signal,
      capture.captchaOutcomes,
      () => mainResponse.status,
    )

    if (resolution === "browser-closed") {
      return { tier, status: "error", reason: "anubis-browser-closed", durationMs: Date.now() - start }
    }

    if (resolution !== "ok") {
      const status =
        resolution === "blocked" || resolution === "ip-blocked" || resolution === "captcha-required"
          ? "blocked"
          : "timeout"
      const reason =
        resolution === "blocked"
          ? "anubis-blocked"
          : resolution === "captcha-required"
            ? `${challengeType}-captcha-required`
            : resolution === "ip-blocked"
              ? (PERSISTENT_CHALLENGE_REASONS[challengeType] ?? DEFAULT_PERSISTENT_CHALLENGE_REASON)
              : `${challengeType === "none" ? "cloudflare" : challengeType}-challenge-timeout`
      await reportBlocked(
        page,
        capture.blockedEvidence,
        { tier, status, reason, statusCode: mainResponse.status, html: peekHtml },
        budget.remaining(),
      )
      return { tier, status, durationMs: Date.now() - start, reason }
    }

    if (anubisRefresh) {
      const destination = await followMetaRefresh(page, budget.remaining(), validateOutboundUrl)
      if (proxyUrl && (await mainResponse.proxyRefused(destination.status === "ok" ? page : undefined, afterGoto))) {
        return proxyAuthenticationFailure(tier, start)
      }
      if (destination.status !== "ok") {
        return { tier, status: destination.status, durationMs: Date.now() - start, reason: destination.reason }
      }
    }

    // Overlap widget verification with the existing JS settling window.
    const overlapWidgetSettling =
      tier === 3 &&
      !cloudflareWall &&
      !capture.contentWaitForSelector &&
      (challengeType === "cloudflare-turnstile" || challengeType === "friendly-captcha")
    const settleUntil = Date.now() + PAGE_SETTLE_MS
    // Keep default settling for JS content and lingering Cloudflare frames.
    if (
      cloudflareWall ||
      (tier === 3 && challengeType !== "anubis" && !overlapWidgetSettling && !capture.contentWaitForSelector)
    )
      await sleep(PAGE_SETTLE_MS, budget.signal)
    if (tier === 4 || challengeType === "none") await waitForBrowserLoad(page, capture, budget, 10_000)

    // Embedded widgets are best effort; leave time to return the loaded document.
    const solveRemaining = Math.max(0, budget.remaining() - 2000)
    let captchasSolved: string[] = wallCaptchas ?? []
    if (capture.solveEmbeddedCaptchas !== false && budget.remaining() > 5000) {
      const solveResult = await solvePageCaptchas(
        page,
        solveRemaining,
        budget.signal,
        capture.externalCaptcha,
        proxyUrl,
        overlapWidgetSettling ? PAGE_SETTLE_MS : 0,
      ).catch(() => ({
        attempted: [],
        solved: [],
      }))
      captchasSolved = [...new Set([...captchasSolved, ...solveResult.solved])]
      capture.captchaOutcomes?.(widgetOutcomes(solveResult.attempted, solveResult.solved))
    } else if (
      capture.solveEmbeddedCaptchas === false &&
      budget.remaining() > 5000 &&
      (challengeType === "baxia" || /\/_____tmd_____\/punish/.test(page.url())) &&
      (await hasBaxiaNcWidget(page, Math.min(5000, solveRemaining), budget.signal)) &&
      persistentBrowserWall(
        await page.content().catch(() => ""),
        page.url(),
        mainResponse.headers,
        mainResponse.status,
        challengeType,
      )?.reason === "baxia-persistent"
    ) {
      // Access walls must clear even when application CAPTCHA solving is disabled.
      budget.check()
      const solved = await solveBaxiaNc(page, Math.max(0, budget.remaining() - 2000), budget.signal).catch(() => false)
      if (solved) captchasSolved.push("baxia-nc")
      capture.captchaOutcomes?.([{ kind: "baxia-nc", outcome: solved ? "solved" : "failed" }])
    }

    if (captchasSolved.includes("baxia-nc"))
      await waitForBaxiaNavigation(page, Math.min(2000, budget.remaining()), budget.signal, () => mainResponse.headers)
    if (overlapWidgetSettling) await sleep(Math.max(0, settleUntil - Date.now()), budget.signal)

    const { html, shot, evidence } = await captureBrowserDocument(page, capture, pageCapture, budget, screenshot)
    if (proxyUrl && mainResponse.proxyAuthRejected) return proxyAuthenticationFailure(tier, start)
    let captured: CapturedResponse | undefined

    const finalTerminal = terminalResponseFailure(html, mainResponse.headers)
    if (finalTerminal?.status === "error") return { tier, ...finalTerminal, durationMs: Date.now() - start }

    const wall = persistentBrowserWall(
      html,
      page.url(),
      mainResponse.headers,
      mainResponse.status,
      challengeType,
      captchasSolved,
    )
    // Anubis verification URLs and Google's sorry URL identify a wall even when
    // the document is empty. Other providers follow the network-error checks.
    if (wall?.reason !== "anubis-persistent" && wall?.reason !== "google-sorry-persistent") {
      // Empty shell means the browser got nothing - treat as a load failure
      if (
        !capture.allowShortContent &&
        html.length < 100 &&
        challengeType !== "anubis" &&
        !isNonHtmlTextContentType(mainResponse.headers["content-type"])
      ) {
        captured = await captureResponse(mainResponse.response)
        if (!isCharsetLessUtf8HtmlFragment(captured.contentType, captured.body, html)) {
          const errMsg =
            tier === 3 && gotoErr instanceof Error ? gotoErr.message.split("\n")[0] : "page returned empty content"
          return { tier, status: "error", durationMs: Date.now() - start, reason: errMsg }
        }
      }

      // Browser never reached a real server (DNS/connection/TLS failure) - the "navigation
      // interrupted" tolerance above lets Firefox-specific network errors fall through
      // instead of hitting the isHardFail regex (which only matches Chromium ERR_* strings),
      // so we still need to catch the resulting about:neterror page here.
      if (isBrowserErrorPage(html)) {
        const errMsg =
          tier === 4 || proxyUrl
            ? "proxy-connection-failed"
            : gotoErr instanceof Error
              ? gotoErr.message.split("\n")[0]
              : "browser network error (about:neterror)"
        return { tier, status: "error", durationMs: Date.now() - start, reason: errMsg }
      }
    }

    if (wall) {
      await reportBlocked(
        page,
        capture.blockedEvidence,
        { tier, status: "blocked", reason: wall.reason, statusCode: mainResponse.status, html, screenshot: shot },
        budget.remaining(),
      )
      return { tier, status: "blocked", durationMs: Date.now() - start, ...wall }
    }

    // After the capture is drained, so these fetches never land in the captured
    // responses, the network log or the MHTML archive.
    const icons = capture.favicons ? await capturePageFavicons(page, budget.remaining()) : undefined

    const cookies: Cookie[] = toCookies(await context.cookies())

    captured ??= await captureResponse(mainResponse.response)

    if (capture.historySnapshot) await captureHistorySnapshot(page, tier, capture, budget, shot)
    const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => FINGERPRINT.userAgent)
    if (proxyUrl && mainResponse.proxyAuthRejected) return proxyAuthenticationFailure(tier, start)

    return {
      tier,
      status: "success",
      durationMs: Date.now() - start,
      effectiveUrl: page.url(),
      html: browserDocumentHtml(captured.contentType, html, captured.body),
      ...captured,
      cookies,
      userAgent,
      statusCode: mainResponse.status,
      captchasSolved: captchasSolved.length > 0 ? captchasSolved : undefined,
      screenshot: shot,
      favicons: icons,
      ...evidence,
      redirectChain: capture.redirectChain ? mainResponse.redirectChain : undefined,
      mhtml: isHtmlContentType(captured.contentType) ? pageCapture.archive(page.url(), html) : undefined,
    }
  } catch (err) {
    if (proxyUrl && refusalTracker?.proxyAuthRejected) return proxyAuthenticationFailure(tier, start)
    return {
      tier,
      status: "error",
      durationMs: Date.now() - start,
      reason:
        tier === 4 || (proxyUrl && isProxyTransportFailure(err))
          ? normalizeProxyError(err)
          : err instanceof Error
            ? err.message
            : String(err),
    }
  } finally {
    stopObserving?.()
    if (capture.sessionPage) {
      for (const teardown of pageTeardowns) await Promise.resolve(teardown()).catch(() => {})
    }
    // Closing the context closes all of its pages. If Firefox wedges during cleanup,
    // ask the pool to replace this browser as soon as the lease is released.
    await close()
    disown()
  }
}

export async function runBrowserTier<T extends 3 | 4>(
  tier: T,
  ...args: Parameters<typeof runBrowserTierTask<T>> extends [T, ...infer A] ? A : never
): Promise<BrowserTierResult<T>> {
  const started = Date.now()
  const capture = args[9] ?? {}
  const budget = capture.budget ?? new RequestBudget(args[2])
  args[9] = { ...capture, budget }
  try {
    return await budget.run(() => runBrowserTierTask(tier, ...args))
  } catch (error) {
    if (error instanceof DeadlineError)
      return { tier, status: "timeout", reason: error.message, durationMs: Date.now() - started }
    throw error
  } finally {
    if (!capture.budget) budget.dispose()
  }
}
