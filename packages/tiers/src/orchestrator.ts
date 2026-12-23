import type { BrowserHandle } from "@trawl/browser"
import { FINGERPRINT, FINGERPRINT_POOL, PoolExhaustedError } from "@trawl/browser"
import type {
  BlockedEvidence,
  CaptchaOutcome,
  Cookie,
  ExecutionStage,
  ScrapeRequest,
  ScrapeResult,
  SessionData,
  TierResult,
  WafDetection,
} from "@trawl/types"
import type { BrowserSessions } from "./browserSessions"
import { type ExternalCaptchaOptions, ExternalCaptchaSession } from "./solvers/externalCaptcha"
import { runTier1, type Tier1Result } from "./tiers/1"
import { runTier2, type Tier2Result } from "./tiers/2"
import { runTier3, type Tier3Result } from "./tiers/3"
// Tier 4 (residential proxy) is dynamically imported only when needed.
import type { runTier4, Tier4Result } from "./tiers/4"
import { anubisOomKills } from "./utils/anubisRetry"
import type { CaptureOptions } from "./utils/capture"
import { normalizeInputCookies } from "./utils/cookies"
import { createCrossedLandingGuard, type LandingProbe } from "./utils/crossedLanding"
import { DeadlineError, RequestBudget } from "./utils/deadline"
import { normalizeHtml } from "./utils/html"
import { HttpSessionCookies, httpReplayProof } from "./utils/httpSessionCookies"
import { metaRefreshTarget } from "./utils/metaRefresh"
import { PostReplay } from "./utils/postReplay"
import { normalizeProxy, type ProxyPool, proxyIdentity } from "./utils/proxyRotator"
import { isHtmlContentType, isNonHtmlTextContentType } from "./utils/response"
import {
  isSafeHttpMethod,
  proxySanitizeHeaders,
  RequestValidationError,
  requireContentTypeForBody,
  sanitizeHeaders,
} from "./utils/sanitize"
import { prepareTargetRequest } from "./utils/targetRequest"
import { TIER1_TRANSPORT, tier1UserAgent } from "./utils/tier1Transport"
import { traceStage } from "./utils/trace"
import { snapshotWafEvidence, type WafEvidence, wafUnavailable } from "./utils/waf"

// Bounds how many distinct proxies a single request will try per tier before giving up -
// keeps a long proxy list from blowing the request's maxTimeout budget.
const MAX_PROXY_ATTEMPTS = 2

type InternalTierResult = Tier1Result | Tier2Result | Tier3Result | Tier4Result

// Carries the per-tier attempt history alongside the failure message, so callers
// (the API layer) can report exactly which tier failed and why instead of just a
// flat string - this data already exists in-memory by the time we throw, it just
// wasn't reaching anyone outside the orchestrator.
export class ScrapeError extends Error {
  timings: TierResult[]
  // The challenge wall the last browser tier stopped at, when the caller asked for it.
  // It rides the error rather than a `blocked` ScrapeResult on purpose: a wall is not a
  // scrape, and callers keyed on the success shape must never be handed one.
  blockedEvidence?: BlockedEvidence
  captchaDiagnostics?: { kind: string; status: string }[]
  waf?: WafDetection
  constructor(
    message: string,
    timings: TierResult[],
    blockedEvidence?: BlockedEvidence,
    captchaDiagnostics?: { kind: string; status: string }[],
  ) {
    super(message)
    this.name = "ScrapeError"
    this.timings = timings
    this.blockedEvidence = blockedEvidence
    this.captchaDiagnostics = captchaDiagnostics
  }
}

// DataDome Device Check may require a browser running behind a real display. Keep that
// opt-in capacity separate so ordinary requests stay on the headless pool.
export interface AcquireOptions {
  signal?: AbortSignal
  headful?: boolean
  browserId?: number
}

export interface OrchestratorDeps {
  observePage?: CaptureOptions["observePage"]
  captureHistory?: CaptureOptions["historySnapshot"]
  signal?: AbortSignal
  sessions?: BrowserSessions
  requestId?: string
  acquireBrowser(domain: string, budgetMs?: number, options?: AcquireOptions): Promise<BrowserHandle>
  releaseBrowser(handle: BrowserHandle): void
  loadSession(domain: string): Promise<SessionData | undefined>
  saveSession(domain: string, data: SessionData): Promise<void>
  invalidateSession(domain: string): Promise<void>
  proxyPool?: ProxyPool
  // The caller pinned req.proxy to a configured pool endpoint for this request.
  proxyFromPool?: boolean
  residentialProxyPool?: ProxyPool
  // Extra GET/HEAD attempts across selected residential pool endpoints for one request.
  residentialProxyReconnects?: number
  // Deployment-wide lower bound for the escalation ladder. API request flags may
  // raise this floor, but never lower it.
  minTier?: TierResult["tier"]
  // Used only when the request omits maxTimeout.
  defaultMaxTimeout?: number
  externalCaptcha?: ExternalCaptchaOptions
  onTierAttempt?: (result: TierResult) => void
  onStage?: (stage: ExecutionStage) => void
  validateOutboundUrl?: (url: string) => Promise<void>
  networkProxy?: (upstream?: string) => Promise<string>
  directNetworkProxy?: (upstream?: string) => Promise<string>
  // Resolves the host a plain HTTP fetch of a URL ends on, for the crossed-landing guard.
  // Only consulted for requests that set `ignoreCertificateErrors`; defaults to a real
  // fetch through the same egress the scrape used.
  landingProbe?: LandingProbe
  // Supplies a private CA only for an explicitly recognized, local proxy listener.
  trustedProxyCa?: (proxyUrl: string) => Promise<string | undefined>
  detectWaf?: (evidence: string, timeoutMs: number, signal: AbortSignal) => Promise<WafDetection>
  wafDetectionEnabled?: boolean
  // Internal proxy handoff; never selected by a public request field.
  trustedProxyHeaders?: boolean
}

interface OrchestratorRunners {
  oomKillCount?: typeof anubisOomKills
  tier1?: typeof runTier1
  tier2?: typeof runTier2
  tier3?: typeof runTier3
  tier4?: typeof runTier4
}

const extractDomain = (url: string): string => {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

const hasUsablePayload = (result: { status: TierResult["status"]; html?: string; body?: Uint8Array }): boolean =>
  result.status === "success" && (result.body !== undefined || Boolean(result.html))

const resultHtml = (result: InternalTierResult): string =>
  isNonHtmlTextContentType(result.contentType) ? (result.html ?? "") : normalizeHtml(result.html ?? "")

// Why a tier that did not return a page failed. A refused crossing takes precedence; a
// "success" status without a usable payload is named as such, so a failure message never
// reads "failed (success)".
const failureReason = (result: TierResult, crossedHost?: string): string => {
  if (crossedHost) return `crossed-landing on ${crossedHost}`
  if (result.reason) return result.reason
  return result.status === "success" ? "success-without-payload" : result.status
}

export async function scrape(
  req: ScrapeRequest,
  deps: OrchestratorDeps,
  runners: OrchestratorRunners = {},
): Promise<ScrapeResult> {
  const started = Date.now()
  if (deps.onStage) {
    const observed =
      <Args extends unknown[], Result>(tier: number, run: (...args: Args) => Promise<Result>) =>
      (...args: Args) =>
        traceStage("tier", () => run(...args), deps.onStage, tier)
    runners = {
      ...runners,
      tier1: observed(1, runners.tier1 ?? runTier1),
      tier2: observed(2, runners.tier2 ?? runTier2),
      tier3: observed(3, runners.tier3 ?? runTier3),
      tier4: observed(
        4,
        runners.tier4 ??
          (async (...args: Parameters<typeof runTier4>) => (await import("./tiers/4")).runTier4(...args)),
      ),
    }
  }
  req = { ...req, detectWaf: deps.wafDetectionEnabled !== false && (req.detectWaf ?? Boolean(deps.detectWaf)) }
  const budget = new RequestBudget(req.maxTimeout ?? deps.defaultMaxTimeout ?? 60_000, deps.signal)
  const attempts: TierResult[] = []
  let ownedHandle: BrowserHandle | undefined
  const releaseOwned = (handle: BrowserHandle) => {
    if (handle !== ownedHandle) return
    ownedHandle = undefined
    deps.releaseBrowser(handle)
  }
  let acquiring = false
  let capacityExpired = false
  let wafResult: Promise<WafDetection> | undefined
  const diagnose = () => wafResult ?? Promise.resolve(wafUnavailable("no-response"))
  const onAbort = () => {
    capacityExpired ||= acquiring
  }
  budget.signal.addEventListener("abort", onAbort, { once: true })
  try {
    const result = await budget.run(() =>
      scrapeWithinBudget(
        req,
        {
          ...deps,
          acquireBrowser: async (...args) => {
            acquiring = true
            try {
              const handle = await deps.acquireBrowser(args[0], args[1], { ...args[2], signal: budget.signal })
              if (budget.signal.aborted) {
                deps.releaseBrowser(handle)
                throw budget.signal.reason
              }
              ownedHandle = handle
              return handle
            } catch (error) {
              if (error instanceof PoolExhaustedError) capacityExpired = true
              throw error
            } finally {
              acquiring = false
            }
          },
          releaseBrowser: releaseOwned,
          onTierAttempt: (attempt) => {
            attempts.push(attempt)
            deps.onTierAttempt?.(attempt)
          },
        },
        runners,
        budget,
        req.detectWaf
          ? (evidence) => {
              if (wafResult || (!evidence.statusCode && evidence.html === undefined && !evidence.responseHeaders))
                return
              // Start alongside escalation so an exhausted solve budget can still report the original wall.
              wafResult = Promise.resolve()
                .then(() => deps.detectWaf?.(snapshotWafEvidence(evidence), budget.remaining(), budget.signal))
                .then((result) => ({ ...(result ?? wafUnavailable("not-installed")), sourceTier: evidence.tier }))
                .catch(() => wafUnavailable("failed"))
            }
          : undefined,
      ),
    )
    if (req.detectWaf) {
      result.waf = await diagnose()
      result.totalMs = Date.now() - started
    }
    return result
  } catch (error) {
    if (error instanceof DeadlineError || budget.signal.aborted) {
      if (ownedHandle) releaseOwned(ownedHandle)
      if (error instanceof DeadlineError && capacityExpired) throw new PoolExhaustedError()
    }
    const failure = error instanceof DeadlineError ? new ScrapeError(error.message, attempts) : error
    if (req.detectWaf && failure instanceof ScrapeError) failure.waf = await diagnose()
    throw failure
  } finally {
    budget.signal.removeEventListener("abort", onAbort)
    budget.dispose()
  }
}

async function scrapeWithinBudget(
  req: ScrapeRequest,
  deps: OrchestratorDeps,
  runners: OrchestratorRunners,
  budget: RequestBudget,
  observeResponse?: (evidence: WafEvidence & { tier: TierResult["tier"] }) => void,
): Promise<ScrapeResult> {
  const totalStart = Date.now()
  const target = prepareTargetRequest(req)
  req = { ...req, url: target.url, proxy: normalizeProxy(req.proxy) ?? req.proxy }
  const namedSession = req.sessionId ? deps.sessions?.options(req.sessionId) : undefined
  if (req.sessionId && !deps.sessions) throw new RequestValidationError("Browser sessions are unavailable", 503)
  if (namedSession) {
    if (deps.networkProxy && !namedSession.publicOnly)
      throw new RequestValidationError("MCP requires a publicOnly session; create one through POST /sessions", 400)
    if (req.proxy !== undefined && req.proxy !== namedSession.proxy)
      throw new RequestValidationError("Session proxy is fixed at creation", 400)
    if (
      req.ignoreCertificateErrors !== undefined &&
      req.ignoreCertificateErrors !== Boolean(namedSession.ignoreCertificateErrors)
    )
      throw new RequestValidationError("Session TLS policy is fixed at creation", 400)
    req = { ...req, proxy: namedSession.proxy, ignoreCertificateErrors: namedSession.ignoreCertificateErrors }
  }
  const networkProxy =
    deps.networkProxy ??
    (req.sessionId ? deps.sessions?.publicNetworkProxy(req.sessionId) : undefined) ??
    deps.directNetworkProxy
  const maxTimeout = req.maxTimeout ?? deps.defaultMaxTimeout ?? 60_000
  // A MITM write gets one HTTP attempt even when the deployment skips Tier 0.
  const proxyHttpOnly = deps.trustedProxyHeaders && !isSafeHttpMethod(req.method ?? "GET")
  const maxTier = proxyHttpOnly ? 1 : (req.maxTier ?? 4)
  if (req.cookies !== undefined) normalizeInputCookies(req.cookies, req.url)
  const importedCookies = Boolean(req.cookies?.length)
  const minTier = Math.max(deps.minTier ?? 1, importedCookies ? 3 : req.skipHttp ? 2 : 1) as TierResult["tier"]
  const timings: TierResult[] = []
  const domain = extractDomain(req.url)
  const explicitProxy = req.proxy
  const callerProxy = deps.proxyFromPool ? undefined : explicitProxy
  // Bun's fetch routes HTTP(S) proxies only; node-wreq and the local HTTP public-egress
  // tunnel also carry SOCKS5 without falling back direct.
  const tier1SupportsSocks = TIER1_TRANSPORT === "wreq" || Boolean(deps.networkProxy)
  const tier1AcceptsProxy = (proxy: string | undefined) =>
    Boolean(proxy && (/^https?:\/\//i.test(proxy) || (/^socks5:\/\//i.test(proxy) && tier1SupportsSocks)))
  const tier1Proxy = explicitProxy && tier1AcceptsProxy(explicitProxy) ? explicitProxy : undefined
  const trustedProxyCa = explicitProxy ? await deps.trustedProxyCa?.(explicitProxy) : undefined
  const skipTier1ForProxy = Boolean(explicitProxy && !tier1Proxy)

  if (minTier > maxTier) {
    throw new ScrapeError(`Minimum tier ${minTier} exceeds max tier ${maxTier}`, timings)
  }
  const forcedTier4Proxy = minTier === 4 ? (callerProxy ?? deps.residentialProxyPool?.next(domain)) : undefined
  if (minTier === 4 && !forcedTier4Proxy) {
    throw new ScrapeError("Tier 4 requires RESIDENTIAL_PROXY_URL or a per-request proxy.", timings)
  }

  // Evidence from the last browser tier that rendered a wall it could not clear. Kept out
  // of `timings` - that stays the thin, machine-readable attempt history - and reached
  // only via the thrown ScrapeError.
  let blockedEvidence: BlockedEvidence | undefined
  // CAPTCHAs the running tier tried. `emit` moves them onto that tier's attempt, and tiers
  // run one at a time, so they always land on the attempt that produced them.
  let pendingCaptchas: CaptchaOutcome[] = []
  const capture: CaptureOptions = {
    historySnapshot: deps.captureHistory,
    observePage: deps.observePage,
    captchaOutcomes: (outcomes) => pendingCaptchas.push(...outcomes),
    networkProxy,
    anubisDetected: false,
    cookies: req.cookies,
    budget,
    externalCaptcha: deps.externalCaptcha ? new ExternalCaptchaSession(deps.externalCaptcha) : undefined,
    solveEmbeddedCaptchas: req.solveEmbeddedCaptchas,
    followMetaRefresh: req.followMetaRefresh,
    allowShortContent: req.allowShortContent,
    screenshotFullPage: req.screenshotFullPage,
    screenshotWaitForSelector: req.screenshotWaitForSelector,
    screenshotSelector: req.screenshotSelector,
    contentWaitForSelector: req.contentWaitForSelector,
    consoleLogs: req.consoleLogs,
    networkLogs: req.networkLogs,
    redirectChain: req.redirectChain,
    captureResponses: req.captureResponses,
    favicons: req.favicons,
    settleTimeout: req.settleTimeout,
    waitForSelector: req.waitForSelector,
    blockedEvidence:
      req.blockedEvidence || req.detectWaf
        ? {
            screenshot: req.blockedEvidence ? req.screenshot : undefined,
            report: (evidence: BlockedEvidence) => {
              if (req.blockedEvidence) blockedEvidence = evidence
              observeResponse?.(evidence)
            },
          }
        : undefined,
    mhtml: req.mhtml,
  }

  const sanitizedHeaders = {
    ...(deps.trustedProxyHeaders ? proxySanitizeHeaders(req.headers) : sanitizeHeaders(req.headers)),
  }
  if (target.credential) {
    for (const name of Object.keys(sanitizedHeaders))
      if (name.toLowerCase() === target.credential.name.toLowerCase()) delete sanitizedHeaders[name]
    sanitizedHeaders[target.credential.name] = target.credential.value
  }
  if (deps.trustedProxyHeaders && sanitizedHeaders) {
    delete sanitizedHeaders.host
    delete sanitizedHeaders["content-length"]
  }
  requireContentTypeForBody(sanitizedHeaders, Boolean(target.body))
  const proxyAuthorization = deps.trustedProxyHeaders ? sanitizedHeaders?.authorization : undefined
  const privateRequest =
    Boolean(req.targetAuth) ||
    importedCookies ||
    Boolean(deps.trustedProxyHeaders && (sanitizedHeaders?.cookie || proxyAuthorization))
  const browserHeaders = deps.trustedProxyHeaders ? sanitizeHeaders(req.headers) : sanitizedHeaders
  if (deps.trustedProxyHeaders && sanitizedHeaders?.cookie) {
    const secure = new URL(req.url).protocol === "https:"
    capture.cookies = sanitizedHeaders.cookie.split(";").flatMap((pair) => {
      const separator = pair.indexOf("=")
      const name = pair.slice(0, separator).trim()
      return separator > 0 && name ? [{ name, value: pair.slice(separator + 1).trim(), secure }] : []
    })
  }

  const emit = (r: InternalTierResult) => {
    observeResponse?.(r)
    const publicResult: TierResult = {
      tier: r.tier,
      status: r.status,
      durationMs: r.durationMs,
      ...(r.reason === undefined ? {} : { reason: r.reason }),
      ...(pendingCaptchas.length === 0 ? {} : { captchas: pendingCaptchas }),
    }
    pendingCaptchas = []
    timings.push(publicResult)
    deps.onTierAttempt?.(publicResult)
  }

  // Opting out of certificate verification also opts in to the crossed-landing guard: an
  // unverified connection no longer proves whose page came back, so a landing the requested
  // URL demonstrably does not lead to is refused instead of returned (see crossedLanding.ts).
  const ignoreCertificateErrors = Boolean(req.ignoreCertificateErrors)
  const crossedGuard = ignoreCertificateErrors ? createCrossedLandingGuard(req.url, deps.landingProbe) : undefined
  // Why certificate verification failed on a Tier 1 hop, when one was observed.
  let certificateError: string | undefined
  // The last landing this request refused, so the terminal error names it.
  let crossedHost: string | undefined

  // A refused landing is not a page: it is reported as a failed attempt for that tier and
  // the ladder moves on to the next rung, which reaches the origin over a different egress.
  const refuseCrossed = async (
    effectiveUrl: string | undefined,
    userAgent: string | undefined,
    proxy: string | undefined,
  ): Promise<string | undefined> => {
    const host =
      (await crossedGuard?.check(effectiveUrl, {
        proxy,
        userAgent,
        ignoreCertificateErrors,
        // The probe shares what is left of the request's budget across all of its hops.
        timeoutMs: maxTimeout - (Date.now() - totalStart),
        validateOutboundUrl: deps.validateOutboundUrl,
        networkProxy,
      })) ?? undefined
    if (host) crossedHost = host
    return host
  }

  const crossedTiming = (result: TierResult, host: string): TierResult => ({
    tier: result.tier,
    status: "error",
    durationMs: result.durationMs,
    reason: `crossed-landing on ${host}`,
  })

  // A refused landing is the security-relevant half of any terminal failure that had one,
  // so it is named alongside whatever the last tier reported.
  const failure = (message: string): ScrapeError =>
    new ScrapeError(
      crossedHost
        ? `${message} - refused crossed landing on ${crossedHost}: ${req.url} does not lead there and its certificate was not verified`
        : message,
      timings,
      blockedEvidence,
      capture.externalCaptcha?.diagnostics(),
    )

  if (req.sessionId) {
    if (proxyAuthorization)
      throw failure("Proxy Authorization is supported by HTTP forwarding only; use cookies for browser requests")
    if (maxTier < 3) throw new RequestValidationError("Browser sessions require maxTier >= 3", 400)
    if (minTier === 4 && !namedSession?.proxy)
      throw new RequestValidationError("Minimum tier 4 requires a proxy set on session creation", 400)
    const sessions = deps.sessions
    if (!sessions) throw new RequestValidationError("Browser sessions are unavailable", 503)
    return sessions.use(
      req.sessionId,
      domain,
      budget,
      async (handle, context, storage, page) => {
        const sessionCapture = {
          ...capture,
          sessionContext: context,
          sessionStorage: storage,
          sessionPage: page,
        }
        const result =
          minTier === 4
            ? await (runners.tier4 ?? (await import("./tiers/4")).runTier4)(
                req.url,
                handle,
                budget.remaining(),
                req.proxy as string,
                browserHeaders,
                req.method,
                target.body,
                deps.validateOutboundUrl,
                req.screenshot,
                sessionCapture,
                ignoreCertificateErrors,
              )
            : await (runners.tier3 ?? runTier3)(
                req.url,
                handle,
                budget.remaining(),
                namedSession?.proxy,
                browserHeaders,
                req.method,
                target.body,
                deps.validateOutboundUrl,
                req.screenshot,
                sessionCapture,
                ignoreCertificateErrors,
              )
        const crossed = hasUsablePayload(result)
          ? await refuseCrossed(result.effectiveUrl, result.userAgent, namedSession?.proxy)
          : undefined
        emit(crossed ? crossedTiming(result, crossed) : result)
        if (!hasUsablePayload(result) || crossed) throw failure(result.reason ?? "Session scrape failed")
        return {
          url: result.effectiveUrl ?? req.url,
          html: resultHtml(result),
          cookies: result.cookies ?? [],
          userAgent: result.userAgent ?? handle.fingerprint.userAgent,
          statusCode: result.statusCode ?? 200,
          tier: result.tier,
          sessionCached: false,
          timings,
          totalMs: Date.now() - totalStart,
          proxyUsed: Boolean(namedSession?.proxy),
          captchasSolved: result.captchasSolved,
          captchaDiagnostics: capture.externalCaptcha?.diagnostics(),
          body: result.body,
          responseHeaders: result.responseHeaders,
          contentType: result.contentType,
          screenshot: result.screenshot,
          consoleLogs: result.consoleLogs,
          networkLogs: result.networkLogs,
          redirectChain: result.redirectChain,
          capturedResponses: result.capturedResponses,
          favicons: result.favicons,
          mhtml: result.mhtml,
        }
      },
      Boolean(deps.networkProxy),
      deps.requestId,
    )
  }

  // Tier 1 is the only look at the wall that happens before a browser is checked out, so
  // it is also the only chance to pick the right kind of browser for the tiers below.
  const cacheAllowed = !privateRequest && !trustedProxyCa && !proxyHttpOnly
  const proxyId = explicitProxy ? proxyIdentity(explicitProxy) : undefined
  const cacheKey = callerProxy ? `proxy:${proxyId}:${domain}` : domain
  const readSessionForRequest = async () => {
    const entry = await deps.loadSession(cacheKey)
    if (!entry) return { missed: true }
    if (explicitProxy && entry.proxyId !== proxyId) return { missed: false }
    const proxy = entry.proxyId
      ? (callerProxy ?? deps.proxyPool?.resolve(entry.proxyId) ?? deps.residentialProxyPool?.resolve(entry.proxyId))
      : undefined
    if (entry.proxyId && !proxy) {
      await deps.invalidateSession(cacheKey)
      return { missed: false }
    }
    return { missed: false, session: entry, proxy }
  }
  const initialCache = minTier <= 2 && cacheAllowed ? await readSessionForRequest() : undefined
  let session = initialCache?.session
  let sessionProxy = initialCache?.proxy
  const safeMethod = !req.method || req.method === "GET" || req.method === "HEAD"
  const httpReplayPost = req.method === "POST" && req.httpReplay === true
  const replayJar = httpReplayPost ? HttpSessionCookies.fromClearance : HttpSessionCookies.from
  // A proxy-bound session replays only over the same resolved route, never direct.
  const replayProxy = session?.proxyId && tier1AcceptsProxy(sessionProxy) ? sessionProxy : undefined
  const tier1RequestProxy = replayProxy ?? tier1Proxy
  const httpSession =
    minTier === 1 &&
    !ignoreCertificateErrors &&
    (session?.proxyId ? replayProxy !== undefined : !explicitProxy && !deps.proxyPool) &&
    (safeMethod || httpReplayPost) &&
    !req.screenshot &&
    !req.consoleLogs &&
    !req.networkLogs &&
    !req.redirectChain &&
    !req.captureResponses?.length &&
    !req.contentWaitForSelector &&
    !req.favicons &&
    !req.mhtml
      ? replayJar(session, req.url)
      : undefined
  const httpOrigin = (effectiveUrl?: string) =>
    !ignoreCertificateErrors && safeMethod && new URL(effectiveUrl ?? req.url).origin === new URL(req.url).origin
      ? new URL(req.url).origin
      : undefined
  let headful = false

  // Tier 1: plain HTTP fetch
  if (minTier <= 1 && !skipTier1ForProxy && maxTier >= 1) {
    // Tier 1 has no browser handle, so select its identity up front and use the
    // same UA for both the outbound request and the public result.
    const tier1Fingerprint = FINGERPRINT_POOL[Math.floor(Math.random() * FINGERPRINT_POOL.length)] ?? FINGERPRINT
    const clientUserAgent =
      (deps.trustedProxyHeaders && sanitizedHeaders?.["user-agent"]) || tier1UserAgent(tier1Fingerprint.userAgent)
    const tier1Runner = runners.tier1 ?? runTier1
    const tier1NetworkProxy = networkProxy ? await budget.run(async () => networkProxy(tier1RequestProxy)) : undefined
    const fetchHttp = (userAgent: string, jar?: HttpSessionCookies) => {
      const boundedReplay = Boolean(jar) && !httpReplayPost
      const httpTimeout = boundedReplay
        ? Math.max(1, Math.min(5000, Math.floor(budget.remaining() / 3)))
        : Math.max(1, budget.remaining())
      return tier1Runner(
        req.url,
        { ...sanitizedHeaders, "User-Agent": userAgent },
        req.method,
        target.body,
        tier1RequestProxy,
        deps.validateOutboundUrl,
        ignoreCertificateErrors,
        trustedProxyCa,
        boundedReplay ? AbortSignal.any([budget.signal, AbortSignal.timeout(httpTimeout)]) : budget.signal,
        jar,
        httpTimeout,
        !jar && safeMethod && (maxTier >= 3 || (maxTier >= 2 && Boolean(session) && !ignoreCertificateErrors))
          ? Math.min(10_000, httpTimeout)
          : undefined,
        observeResponse ? (evidence) => observeResponse({ ...evidence, tier: 1 }) : undefined,
        tier1NetworkProxy,
        deps.trustedProxyHeaders ? (proxyHttpOnly ? "response" : "redirects") : undefined,
        target.credential?.name,
      )
    }
    let jar = httpSession
    let httpUserAgent = jar && session ? session.userAgent : clientUserAgent
    let t1 = await fetchHttp(httpUserAgent, jar)
    if (jar && t1.relayedResponse) {
      // Only the client-facing request can issue cookies back to the proxy client.
      budget.check()
      jar = undefined
      httpUserAgent = clientUserAgent
      t1 = await fetchHttp(httpUserAgent)
    }
    if (
      jar &&
      req.method !== "HEAD" &&
      t1.status === "success" &&
      !jar.matchesDocument(t1.effectiveUrl ?? req.url, t1.html ?? "")
    ) {
      t1.status = "needs-js"
      t1.reason = "session-content-needs-browser"
    }
    if (req.followMetaRefresh && t1.status === "success" && t1.html && isHtmlContentType(t1.contentType)) {
      const refresh = await metaRefreshTarget(t1.html, t1.effectiveUrl ?? req.url)
      if (refresh) {
        t1.status = "needs-js"
        t1.reason = "meta-refresh-needs-browser"
      }
    }
    if (
      t1.status === "success" &&
      t1.html &&
      isHtmlContentType(t1.contentType) &&
      deps.externalCaptcha?.profiles?.some(
        (profile) => profile.hostname === new URL(t1.effectiveUrl ?? req.url).hostname,
      )
    ) {
      t1.status = "needs-js"
      t1.reason = "external-captcha-profile-needs-browser"
    }
    capture.anubisDetected = t1.reason === "anubis-challenge"
    if (ignoreCertificateErrors) certificateError = t1.certificateError
    const crossed1 = hasUsablePayload(t1)
      ? await refuseCrossed(t1.effectiveUrl, httpUserAgent, tier1RequestProxy)
      : undefined
    emit(crossed1 ? crossedTiming(t1, crossed1) : t1)
    if (t1.status === "error" && t1.reason?.match(/^cloudflare-origin-http-52[0-6]$/)) throw failure(t1.reason)
    if (explicitProxy && t1.status === "error" && t1.reason?.startsWith("proxy-")) {
      throw new ScrapeError(t1.reason, timings)
    }
    if (jar && httpReplayPost && !hasUsablePayload(t1) && !t1.explicitChallenge) {
      throw failure(`POST replay ${failureReason(t1, crossed1)}; the request was not resent`)
    }
    if (hasUsablePayload(t1) && !crossed1) {
      if (jar && session && t1.cookies) {
        await deps.saveSession(cacheKey, { ...session, cookies: t1.cookies, savedAt: Date.now() })
      }
      return {
        url: t1.effectiveUrl ?? req.url,
        html: resultHtml(t1),
        cookies: t1.cookies ?? [],
        userAgent: httpUserAgent,
        statusCode: t1.statusCode ?? 200,
        tier: 1,
        sessionCached: Boolean(jar),
        timings,
        totalMs: Date.now() - totalStart,
        proxyUsed: Boolean(tier1RequestProxy),
        certificateError,
        body: t1.body,
        responseHeaders: t1.responseHeaders,
        contentType: t1.contentType,
      }
    }
    if (jar && httpReplayPost) capture.postReplay = new PostReplay(budget)
    headful = t1.challenge === "datadome"
  }

  if (maxTier < 2) {
    throw failure("Max tier reached without success")
  }
  // Browser header overrides persist through redirects, unlike HTTP credential stripping.
  if (proxyAuthorization)
    throw failure("Proxy Authorization is supported by HTTP forwarding only; use cookies for browser requests")

  budget.check()
  // Acquire browser for tiers 2-4
  // Pass our own budget so the pool's stall detector doesn't reclaim this browser
  // while the request is still inside the time the caller asked for.
  let handle = await deps.acquireBrowser(domain, Math.max(maxTimeout - (Date.now() - totalStart), 0), { headful })
  let handleReleased = false

  const checkPostReplay = async (result: TierResult): Promise<void> => {
    if (capture.postReplay && !(await capture.postReplay.canRetry())) {
      throw failure(`POST replay ${failureReason(result)}; the request was not resent`)
    }
  }

  const switchToHeadful = async (): Promise<void> => {
    if (handle.headful) return
    deps.releaseBrowser(handle)
    handleReleased = true
    handle = await deps.acquireBrowser(domain, Math.max(maxTimeout - (Date.now() - totalStart), 0), { headful: true })
    handleReleased = false
  }

  // A Camoufox content process can crash while running Anubis workers. Retry
  // once in a new context on the same proxy, only for safe requests and within
  // the original budget. A browser failure does not make a proxy unhealthy.
  const oomKillCount = runners.oomKillCount ?? anubisOomKills
  const initialOomKills = oomKillCount()
  let anubisCrashRetried = false
  const retryAnubisCrash = (result: TierResult): boolean => {
    if (anubisCrashRetried || result.status !== "error" || result.reason !== "anubis-browser-closed") return false
    if (req.method && req.method !== "GET" && req.method !== "HEAD") return false
    if (Date.now() - totalStart >= maxTimeout) return false
    if (typeof handle.browser.isConnected === "function" && !handle.browser.isConnected()) return false
    const currentOomKills = oomKillCount()
    if (initialOomKills !== undefined && currentOomKills !== undefined && currentOomKills !== initialOomKills)
      return false
    anubisCrashRetried = true
    emit(result)
    return true
  }

  try {
    if (handle.waitedForSlot && initialCache?.missed && safeMethod && !ignoreCertificateErrors) {
      // Another request may have populated the cache before handing over the slot.
      const refreshed = await budget.run(readSessionForRequest)
      session = refreshed.session
      sessionProxy = refreshed.proxy
    }
    // Tier 2: browser with cached session
    if (session && maxTier >= 2 && ignoreCertificateErrors) {
      // Tier 2 replays the cached session inside the pool's shared browser context, whose
      // TLS policy is fixed when the browser launches and stays verified for every other
      // caller. There is no per-request exception to make there, so the ladder goes straight
      // to the fresh-context tiers instead of spending the session on a handshake this
      // request has already been told to tolerate.
      emit({ tier: 2, status: "skipped", durationMs: 0, reason: "ignore-certificate-errors-needs-fresh-context" })
    } else if (session && maxTier >= 2) {
      const remaining = maxTimeout - (Date.now() - totalStart)
      const tier2Runner = runners.tier2 ?? runTier2
      capture.postReplay?.beginAttempt()
      let t2 = await tier2Runner(
        req.url,
        handle,
        session,
        remaining,
        browserHeaders,
        req.method,
        target.body,
        deps.validateOutboundUrl,
        req.screenshot,
        capture,
        sessionProxy,
      )
      if (t2.challenge === "datadome" && !handle.headful) {
        await checkPostReplay(t2)
        await switchToHeadful()
        capture.postReplay?.beginAttempt()
        t2 = await tier2Runner(
          req.url,
          handle,
          session,
          maxTimeout - (Date.now() - totalStart),
          browserHeaders,
          req.method,
          target.body,
          deps.validateOutboundUrl,
          req.screenshot,
          capture,
          sessionProxy,
        )
      }
      // Unreachable while the skip above stands, and kept anyway: every tier that can
      // return a page runs the guard, so re-enabling Tier 2 here cannot quietly bypass it.
      const crossed2 = hasUsablePayload(t2)
        ? await refuseCrossed(t2.effectiveUrl, session.userAgent, sessionProxy)
        : undefined
      emit(crossed2 ? crossedTiming(t2, crossed2) : t2)
      if (t2.status === "error" && t2.reason?.match(/^cloudflare-origin-http-52[0-6]$/)) throw failure(t2.reason)
      if (hasUsablePayload(t2) && !crossed2) {
        if (t2.cookies && t2.cookies.length > 0) {
          await deps.saveSession(cacheKey, {
            ...session,
            cookies: t2.cookies,
            userAgent: session.userAgent,
            savedAt: Date.now(),
            httpOrigin: httpOrigin(t2.effectiveUrl),
            httpReplay:
              httpOrigin(t2.effectiveUrl) && isHtmlContentType(t2.contentType)
                ? httpReplayProof(t2.effectiveUrl ?? req.url, t2.html ?? "", t2.cookies)
                : undefined,
          })
        }
        return {
          url: t2.effectiveUrl ?? req.url,
          html: resultHtml(t2),
          cookies: t2.cookies ?? [],
          userAgent: session.userAgent,
          statusCode: t2.statusCode ?? 200,
          tier: 2,
          sessionCached: true,
          timings,
          totalMs: Date.now() - totalStart,
          captchasSolved: t2.captchasSolved,
          captchaDiagnostics: capture.externalCaptcha?.diagnostics(),
          proxyUsed: Boolean(sessionProxy),
          certificateError,
          body: t2.body,
          responseHeaders: t2.responseHeaders,
          contentType: t2.contentType,
          screenshot: t2.screenshot,
          consoleLogs: t2.consoleLogs,
          networkLogs: t2.networkLogs,
          redirectChain: t2.redirectChain,
          capturedResponses: t2.capturedResponses,
          favicons: t2.favicons,
          mhtml: t2.mhtml,
        }
      }
      // Session failed - purge it
      await checkPostReplay(t2)
      await deps.invalidateSession(cacheKey)
    }

    if (maxTier < 3) {
      throw failure("Max tier reached without success")
    }

    let tier3Failure: string | undefined
    if (minTier <= 3) {
      // Tier 3: fresh challenge solve. Proxy resolves from (priority order) a per-request
      // override, then the configured datacenter proxy pool, then none (server's own IP).
      // On a "blocked" result from a pool-sourced proxy, mark it bad and retry with the
      // next pool proxy before falling through to Tier 4. A per-request override has no
      // fallback candidate, so it's tried exactly once.
      let proxy3 = req.proxy ?? deps.proxyPool?.next(domain) ?? undefined
      const tier3Capture =
        maxTier >= 4 && !callerProxy && deps.residentialProxyPool?.hasAvailable()
          ? { ...capture, cloudflareDeadline: budget.deadline - Math.min(30_000, Math.floor(budget.remaining() / 3)) }
          : capture
      let t3: Awaited<ReturnType<typeof runTier3>>
      for (let attempt = 0; ; attempt++) {
        budget.check()
        const remaining3 = maxTimeout - (Date.now() - totalStart)
        const tier3Runner = runners.tier3 ?? runTier3
        capture.postReplay?.beginAttempt()
        t3 = await tier3Runner(
          req.url,
          handle,
          remaining3,
          proxy3,
          browserHeaders,
          req.method,
          target.body,
          deps.validateOutboundUrl,
          req.screenshot,
          tier3Capture,
          ignoreCertificateErrors || Boolean(trustedProxyCa && proxy3 === explicitProxy),
        )
        if (t3.challenge === "datadome" && !handle.headful) {
          await checkPostReplay(t3)
          await switchToHeadful()
          capture.postReplay?.beginAttempt()
          t3 = await tier3Runner(
            req.url,
            handle,
            maxTimeout - (Date.now() - totalStart),
            proxy3,
            browserHeaders,
            req.method,
            target.body,
            deps.validateOutboundUrl,
            req.screenshot,
            tier3Capture,
            ignoreCertificateErrors || Boolean(trustedProxyCa && proxy3 === explicitProxy),
          )
        }

        if (retryAnubisCrash(t3)) {
          attempt--
          continue
        }
        const pool = deps.proxyPool
        if (t3.status !== "blocked" || callerProxy || !proxy3 || !pool || attempt + 1 >= MAX_PROXY_ATTEMPTS) break
        await checkPostReplay(t3)
        pool.markBad(proxy3)
        const next = pool.next(domain)
        if (!next || next === proxy3) break
        console.log(
          `[orchestrator] Tier 3 proxy ${proxy3.replace(/\/\/[^@]*@/, "//**@")} blocked - retrying with next proxy`,
        )
        proxy3 = next
      }
      const crossed3 = hasUsablePayload(t3) ? await refuseCrossed(t3.effectiveUrl, t3.userAgent, proxy3) : undefined
      emit(crossed3 ? crossedTiming(t3, crossed3) : t3)
      if (t3.status === "error" && t3.reason?.match(/^cloudflare-origin-http-52[0-6]$/)) throw failure(t3.reason)
      if (hasUsablePayload(t3) && !crossed3) {
        const cookies: Cookie[] = t3.cookies ?? []
        if (cookies.length > 0 && cacheAllowed) {
          await deps.saveSession(cacheKey, {
            cookies,
            userAgent: t3.userAgent ?? handle.fingerprint.userAgent,
            savedAt: Date.now(),
            proxyId: proxy3 ? proxyIdentity(proxy3) : undefined,
            httpOrigin: httpOrigin(t3.effectiveUrl),
            httpReplay:
              httpOrigin(t3.effectiveUrl) && isHtmlContentType(t3.contentType)
                ? httpReplayProof(t3.effectiveUrl ?? req.url, t3.html ?? "", cookies)
                : undefined,
          })
        }
        return {
          url: t3.effectiveUrl ?? req.url,
          html: resultHtml(t3),
          cookies,
          userAgent: t3.userAgent ?? FINGERPRINT.userAgent,
          statusCode: t3.statusCode ?? 200,
          tier: 3,
          sessionCached: false,
          timings,
          totalMs: Date.now() - totalStart,
          captchasSolved: t3.captchasSolved,
          captchaDiagnostics: capture.externalCaptcha?.diagnostics(),
          proxyUsed: Boolean(proxy3),
          certificateError,
          body: t3.body,
          responseHeaders: t3.responseHeaders,
          contentType: t3.contentType,
          screenshot: t3.screenshot,
          consoleLogs: t3.consoleLogs,
          networkLogs: t3.networkLogs,
          redirectChain: t3.redirectChain,
          capturedResponses: t3.capturedResponses,
          favicons: t3.favicons,
          mhtml: t3.mhtml,
        }
      }
      tier3Failure = failureReason(t3, crossed3)
      await checkPostReplay(t3)
    }

    if (maxTier < 4) {
      throw failure("Max tier reached without success")
    }

    // Tier 4: residential proxy escalation - requires at least one residential proxy,
    // supplied either per-request (req.proxy) or via the configured residential pool.
    const selectedResidential =
      callerProxy !== undefined ? undefined : (forcedTier4Proxy ?? deps.residentialProxyPool?.next(domain))
    let proxy4 = callerProxy ?? selectedResidential ?? explicitProxy
    let fromResidentialPool = selectedResidential !== undefined
    if (!proxy4) {
      throw failure(
        tier3Failure
          ? `Tier 3 failed (${tier3Failure}). Set RESIDENTIAL_PROXY_URL (or pass a proxy per-request) to enable Tier 4 proxy escalation.`
          : "Tier 4 requires RESIDENTIAL_PROXY_URL or a per-request proxy.",
      )
    }

    let t4: Awaited<ReturnType<typeof runTier4>>
    const runTier4Lazy = runners.tier4 ?? (await import("./tiers/4")).runTier4
    // Reconnects have their own budget: a blocked exit does not use up MAX_PROXY_ATTEMPTS.
    let reconnectsLeft = Math.max(deps.residentialProxyReconnects ?? 0, 0)
    for (let attempt = 0; ; attempt++) {
      console.log(`[orchestrator] Tier 4 via residential proxy: ${proxy4.replace(/\/\/[^@]*@/, "//**@")}`)
      budget.check()
      const remaining4 = maxTimeout - (Date.now() - totalStart)
      capture.postReplay?.beginAttempt()
      t4 = await runTier4Lazy(
        req.url,
        handle,
        remaining4,
        proxy4,
        browserHeaders,
        req.method,
        target.body,
        deps.validateOutboundUrl,
        req.screenshot,
        capture,
        ignoreCertificateErrors || Boolean(trustedProxyCa && proxy4 === explicitProxy),
      )
      if (t4.challenge === "datadome" && !handle.headful) {
        await checkPostReplay(t4)
        await switchToHeadful()
        capture.postReplay?.beginAttempt()
        t4 = await runTier4Lazy(
          req.url,
          handle,
          maxTimeout - (Date.now() - totalStart),
          proxy4,
          browserHeaders,
          req.method,
          target.body,
          deps.validateOutboundUrl,
          req.screenshot,
          capture,
          ignoreCertificateErrors || Boolean(trustedProxyCa && proxy4 === explicitProxy),
        )
      }

      if (retryAnubisCrash(t4)) {
        attempt--
        continue
      }
      const pool = deps.residentialProxyPool
      if (t4.status !== "blocked" || callerProxy || !pool) break
      if (
        reconnectsLeft > 0 &&
        fromResidentialPool &&
        (req.method === undefined || req.method === "GET" || req.method === "HEAD")
      ) {
        await checkPostReplay(t4)
        reconnectsLeft--
        attempt--
        console.log(
          `[orchestrator] Tier 4 blocked, reconnecting residential proxy ${proxy4.replace(/\/\/[^@]*@/, "//**@")}`,
        )
        continue
      }
      if (attempt + 1 >= MAX_PROXY_ATTEMPTS) break
      await checkPostReplay(t4)
      pool.markBad(proxy4)
      const next = pool.next(domain)
      if (!next || next === proxy4) break
      proxy4 = next
      fromResidentialPool = true
    }
    const crossed4 = hasUsablePayload(t4) ? await refuseCrossed(t4.effectiveUrl, t4.userAgent, proxy4) : undefined
    emit(crossed4 ? crossedTiming(t4, crossed4) : t4)
    if (hasUsablePayload(t4) && !crossed4) {
      const cookies: Cookie[] = t4.cookies ?? []
      if (cookies.length > 0 && cacheAllowed) {
        await deps.saveSession(cacheKey, {
          cookies,
          userAgent: t4.userAgent ?? handle.fingerprint.userAgent,
          savedAt: Date.now(),
          proxyId: proxyIdentity(proxy4),
          httpOrigin: httpOrigin(t4.effectiveUrl),
          httpReplay:
            httpOrigin(t4.effectiveUrl) && isHtmlContentType(t4.contentType)
              ? httpReplayProof(t4.effectiveUrl ?? req.url, t4.html ?? "", cookies)
              : undefined,
        })
      }
      return {
        url: t4.effectiveUrl ?? req.url,
        html: resultHtml(t4),
        cookies,
        userAgent: t4.userAgent ?? FINGERPRINT.userAgent,
        statusCode: t4.statusCode ?? 200,
        tier: 4,
        sessionCached: false,
        timings,
        totalMs: Date.now() - totalStart,
        captchasSolved: t4.captchasSolved,
        captchaDiagnostics: capture.externalCaptcha?.diagnostics(),
        proxyUsed: true,
        certificateError,
        body: t4.body,
        responseHeaders: t4.responseHeaders,
        contentType: t4.contentType,
        screenshot: t4.screenshot,
        consoleLogs: t4.consoleLogs,
        networkLogs: t4.networkLogs,
        redirectChain: t4.redirectChain,
        capturedResponses: t4.capturedResponses,
        favicons: t4.favicons,
        mhtml: t4.mhtml,
      }
    }

    throw failure(`All tiers exhausted. Last failure: ${failureReason(t4, crossed4)}`)
  } finally {
    if (!handleReleased) deps.releaseBrowser(handle)
  }
}
