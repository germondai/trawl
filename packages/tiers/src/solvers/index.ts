import { CAPTCHA_TYPES, type CaptchaType } from "@trawl/types"
import { sleep } from "../utils/deadline"
// Solve embedded widgets after interstitial resolution. Built-in solvers run
// first; an explicitly configured external solver can handle remaining widgets.

import type { Page } from "patchright"
import {
  hasAltcha as hasAltchaMarkup,
  hasCapChallenge,
  hasCaptchaFox as hasCaptchaFoxMarkup,
  hasFriendlyCaptcha as hasFriendlyCaptchaMarkup,
  hasFunCaptcha as hasFunCaptchaMarkup,
  hasShumei as hasShumeiMarkup,
  hasTcaptcha as hasTcaptchaMarkup,
} from "../utils/detect"
import { notePointer } from "../utils/pointer"
import { hasAltchaWidget, solveAltcha } from "./altcha"
import { hasBaxiaNcMarkup, hasBaxiaNcWidget, solveBaxiaNc } from "./baxiaNc"
import { hasCapWidget, solveCap } from "./cap"
import { hasCaptchaFoxWidget, solveCaptchaFox } from "./captchafox"
import type { ExternalCaptchaSession } from "./externalCaptcha"
import { hasFriendlyCaptchaWidget, solveFriendlyCaptcha } from "./friendlyCaptcha"
import { hasFunCaptchaWidget, solveFunCaptcha } from "./funcaptcha"
import { hasGeetestSlide, solveGeetestSlide } from "./geetest"
import { hasHcaptchaWidget, solveHcaptcha } from "./hcaptcha"
import { hasRecaptchaV2, solveRecaptchaV2 } from "./recaptcha"
import { hasShumeiWidget, solveShumei } from "./shumei"
import { hasTcaptchaWidget, solveTcaptcha } from "./tcaptcha"
import { solveTurnstile } from "./turnstile"
import { visionConfigured } from "./vision"
import { embeddedWidgetHints } from "./widgetMarkup"

export { hasAltchaWidget, solveAltcha } from "./altcha"
export { hasFriendlyCaptchaWidget, solveFriendlyCaptcha } from "./friendlyCaptcha"
export { hasFunCaptchaWidget, solveFunCaptcha } from "./funcaptcha"

export interface SolveResult {
  attempted: string[]
  solved: string[]
}

export { CAPTCHA_TYPES, type CaptchaType }

const AWAITED_DETECT_MS = 15_000

// Check for an in-page Turnstile widget via frame URLs and DOM polling.
// Avoids page.waitForSelector whose timeout option is silently ignored by Camoufox -
// it always uses the 30s Playwright default regardless of what we pass. We poll instead.
//
// IMPORTANT: we distinguish in-page widgets from the CF interstitial (just-solved)
// by requiring the page's own URL to NOT be a CF challenge/platform URL.
async function detectTurnstile(page: Page, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const POLL_INTERVAL = 300
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    // If the current page is itself a CF challenge, skip - we're still in the interstitial,
    // not on the target page with an embedded in-page widget.
    const pageUrl = page.url()
    const pageIsCfChallenge =
      pageUrl.includes("cdn-cgi/challenge-platform") || pageUrl.includes("challenges.cloudflare.com")
    if (!pageIsCfChallenge) {
      // Frame URL scan - only count sub-frames in the current (non-challenge) page
      const viaFrame = page.frames().some((f) => {
        // Skip main frame (already checked above), skip same-origin CF challenge frames
        if (f === page.mainFrame()) return false
        const u = f.url()
        return u.includes("challenges.cloudflare.com") || u.includes("cdn-cgi/challenge-platform")
      })
      if (viaFrame) {
        console.log("[solvers] turnstile detected via frame scan")
        return true
      }

      // DOM check - immediate evaluate on the real page
      const viaDOM = await page
        .evaluate(() => {
          if (
            document.querySelector(
              'iframe[src*="challenges.cloudflare.com"], iframe[src*="cdn-cgi/challenge-platform"]',
            )
          )
            return "iframe"
          const input = document.querySelector('input[name="cf-turnstile-response"]')
          if (input instanceof HTMLInputElement && input.value.length > 10) return "token"
          const mounts = Array.from(document.querySelectorAll(".cf-turnstile, #cf-turnstile"))
          if (mounts.some((mount) => mount.childElementCount > 0 || mount.checkVisibility?.() !== false))
            return "iframe"
          return mounts.length ? "dormant" : undefined
        })
        .catch(() => undefined)

      if (viaDOM === "iframe") return true
      if (viaDOM === "token") {
        console.log("[solvers] turnstile already auto-solved (token present)")
        return true
      }
    }

    await sleep(POLL_INTERVAL, signal)
  }

  return false
}

export async function solvePageCaptchas(
  page: Page,
  timeoutMs = 30_000,
  signal?: AbortSignal,
  external?: ExternalCaptchaSession,
  proxy?: string,
  detectionGraceMs = 0,
  awaitTypes?: CaptchaType[],
): Promise<SolveResult> {
  if (timeoutMs <= 0 || signal?.aborted) return { attempted: [], solved: [] }
  const deadline = Date.now() + Math.max(0, timeoutMs)
  const attempted: string[] = []
  const solved: string[] = []

  // When awaitTypes is specified, skip HTML scan and wait for those widget types to appear.
  // This handles dynamically loaded captchas (e.g., after clicking a button).
  let mightHaveTurnstile: boolean
  let mightHaveRecaptcha: boolean
  let mightHaveHcaptcha: boolean
  let mightHaveGeetest: boolean
  let mightHaveAltcha: boolean
  let mightHaveCap: boolean
  let mightHaveFriendlyCaptcha: boolean
  let mightHaveShumei: boolean
  let mightHaveBaxiaNc: boolean
  let mightHaveCaptchaFox: boolean
  let mightHaveTcaptcha: boolean
  let mightHaveFunCaptcha: boolean
  let externalProfiles: string[] = []

  if (awaitTypes && awaitTypes.length > 0) {
    // Bypass HTML scan - trust the caller knows which captcha will appear
    mightHaveTurnstile = awaitTypes.includes("turnstile")
    mightHaveRecaptcha = awaitTypes.includes("recaptcha")
    mightHaveHcaptcha = awaitTypes.includes("hcaptcha")
    mightHaveGeetest = awaitTypes.includes("geetest")
    mightHaveAltcha = awaitTypes.includes("altcha")
    mightHaveCap = awaitTypes.includes("cap")
    mightHaveFriendlyCaptcha = awaitTypes.includes("friendly-captcha")
    mightHaveShumei = awaitTypes.includes("shumei")
    mightHaveBaxiaNc = awaitTypes.includes("baxia-nc")
    mightHaveCaptchaFox = awaitTypes.includes("captchafox")
    mightHaveTcaptcha = awaitTypes.includes("tcaptcha")
    // Only the vision model answers FunCaptcha; without one it must not take a share of the budget.
    mightHaveFunCaptcha = awaitTypes.includes("funcaptcha") && visionConfigured()
  } else {
    // Quick HTML scan - skip detection entirely for pages with no widget markers
    const html = await page.content().catch(() => "")
    externalProfiles = (await external?.discover(page, html).catch(() => [])) ?? []
    mightHaveTurnstile = /cf-turnstile|cloudflare\.com\/turnstile/i.test(html)
    mightHaveRecaptcha = /g-recaptcha|google\.com\/recaptcha|recaptcha\.net|grecaptcha/i.test(html)
    mightHaveHcaptcha = /h-captcha|hcaptcha\.com/i.test(html)
    if (mightHaveTurnstile || mightHaveRecaptcha || mightHaveHcaptcha) {
      const hints = embeddedWidgetHints(html)
      mightHaveTurnstile &&= hints.turnstile
      mightHaveRecaptcha &&= hints.recaptcha
      mightHaveHcaptcha &&= hints.hcaptcha
    }
    mightHaveGeetest = /geetest|gt_container|initGeetest/i.test(html)
    mightHaveAltcha = hasAltchaMarkup(html)
    mightHaveCap = hasCapChallenge(html)
    mightHaveFriendlyCaptcha = hasFriendlyCaptchaMarkup(html)
    mightHaveShumei = hasShumeiMarkup(html)
    mightHaveBaxiaNc = hasBaxiaNcMarkup(html)
    mightHaveCaptchaFox = hasCaptchaFoxMarkup(html)
    mightHaveTcaptcha = hasTcaptchaMarkup(html)
    mightHaveFunCaptcha = visionConfigured() && hasFunCaptchaMarkup(html)
  }

  if (
    !mightHaveTurnstile &&
    !mightHaveRecaptcha &&
    !mightHaveHcaptcha &&
    !mightHaveGeetest &&
    !mightHaveAltcha &&
    !mightHaveFriendlyCaptcha &&
    !mightHaveCap &&
    !mightHaveShumei &&
    !mightHaveBaxiaNc &&
    !mightHaveCaptchaFox &&
    !mightHaveTcaptcha &&
    !mightHaveFunCaptcha &&
    !externalProfiles.length
  ) {
    return { attempted: [], solved: [] }
  }

  // Trigger IntersectionObserver-based lazy loading by scrolling, then wait briefly
  // for JS-rendered widget iframes to appear (CF Turnstile api.js: 2-5s in Firefox).
  await page
    .evaluate(() => {
      const h = document.body.scrollHeight
      window.scrollTo(0, Math.min(h, 600))
    })
    .catch(() => {})

  const frameUrls = page
    .frames()
    .map((f) => f.url())
    .filter((u) => u && u !== "about:blank")
  if (frameUrls.length > 0) console.log("[solvers] frames:", frameUrls.map((u) => u.slice(0, 80)).join(" | "))

  // waitForSelector already handles waiting for widgets - no blind sleep needed.
  // 5s: Turnstile/reCAPTCHA iframes typically appear within 2s of page load;
  // dynamic script-mounted widgets (e.g. Mojeek ALTCHA) can take 2-4s to load module scripts.
  // Retain the original discovery window when verification overlaps page settling.
  // A widget the caller is waiting for is mounted by a page action, which can take longer.
  const DETECT_MS = Math.min(
    (awaitTypes?.length ? AWAITED_DETECT_MS : 5_000) + Math.max(0, detectionGraceMs),
    Math.max(0, deadline - Date.now()),
  )

  const recaptchaKind =
    mightHaveRecaptcha && !signal?.aborted && (await external?.canSolve(page, "recaptcha-v2-enterprise", proxy))
      ? "recaptcha-v2-enterprise"
      : "recaptcha-v2"
  const externalRecaptcha =
    mightHaveRecaptcha && !signal?.aborted && (await external?.canSolve(page, recaptchaKind, proxy))
  const [
    hasTurnstile,
    hasHcaptcha,
    hasRecaptchaFrame,
    hasGeetest,
    hasAltcha,
    hasFriendlyCaptcha,
    hasCap,
    hasShumei,
    hasBaxiaNc,
    hasCaptchaFox,
    hasTcaptcha,
    hasFunCaptcha,
  ] = await Promise.all([
    mightHaveTurnstile ? detectTurnstile(page, DETECT_MS, signal) : Promise.resolve(false),
    mightHaveHcaptcha ? hasHcaptchaWidget(page, DETECT_MS) : Promise.resolve(false),
    mightHaveRecaptcha
      ? externalRecaptcha
        ? page
            .evaluate(() => Boolean(document.querySelector('iframe[src*="recaptcha"][src*="anchor"]')))
            .catch(() => false)
        : hasRecaptchaV2(page, DETECT_MS)
      : Promise.resolve(false),
    mightHaveGeetest ? hasGeetestSlide(page, DETECT_MS, awaitTypes?.includes("geetest")) : Promise.resolve(false),
    mightHaveAltcha ? hasAltchaWidget(page, DETECT_MS) : Promise.resolve(false),
    mightHaveFriendlyCaptcha ? hasFriendlyCaptchaWidget(page, DETECT_MS) : Promise.resolve(false),
    mightHaveCap ? hasCapWidget(page, DETECT_MS, signal) : Promise.resolve(false),
    mightHaveShumei ? hasShumeiWidget(page, DETECT_MS, signal) : Promise.resolve(false),
    mightHaveBaxiaNc ? hasBaxiaNcWidget(page, DETECT_MS, signal) : Promise.resolve(false),
    mightHaveCaptchaFox ? hasCaptchaFoxWidget(page, DETECT_MS, signal) : Promise.resolve(false),
    mightHaveTcaptcha ? hasTcaptchaWidget(page, DETECT_MS, signal) : Promise.resolve(false),
    mightHaveFunCaptcha ? hasFunCaptchaWidget(page, DETECT_MS, signal) : Promise.resolve(false),
  ])

  const hasRecaptcha = hasRecaptchaFrame || Boolean(externalRecaptcha)
  const count = [
    hasTurnstile,
    hasHcaptcha,
    hasRecaptcha,
    hasGeetest,
    hasAltcha,
    hasFriendlyCaptcha,
    hasCap,
    hasShumei,
    hasBaxiaNc,
    hasCaptchaFox,
    hasTcaptcha,
    hasFunCaptcha,
  ].filter(Boolean).length
  if (count === 0 && !externalProfiles.length) {
    console.log(
      `[solvers] markers found in HTML but no interactive widgets detected (${[
        mightHaveTurnstile && "turnstile",
        mightHaveRecaptcha && "recaptcha",
        mightHaveHcaptcha && "hcaptcha",
        mightHaveGeetest && "geetest",
        mightHaveAltcha && "altcha",
        mightHaveFriendlyCaptcha && "friendly-captcha",
        mightHaveCap && "cap",
        mightHaveShumei && "shumei",
        mightHaveBaxiaNc && "baxia-nc",
        mightHaveCaptchaFox && "captchafox",
        mightHaveTcaptcha && "tcaptcha",
        mightHaveFunCaptcha && "funcaptcha",
      ]
        .filter(Boolean)
        .join(",")})`,
    )
    return { attempted: [], solved: [] }
  }

  const available = Math.max(0, deadline - Date.now())
  let profileReady = false
  for (const kind of externalProfiles) {
    if (signal?.aborted) break
    if (await external?.canSolve(page, kind, proxy)) profileReady = true
  }
  const perMs = Math.floor(
    (profileReady && external ? external.localBudget(available) : available) / Math.max(1, count),
  )
  const remaining = () => Math.min(perMs, Math.max(0, deadline - Date.now()))
  // Only the hCaptcha solver records where it leaves the pointer. Any other may move the mouse
  // without recording it, so the position is forgotten before each of them runs.
  const forgetPointer = () => notePointer(page, undefined)

  const attempt = async (kind: string, local: typeof solveTurnstile) => {
    attempted.push(kind)
    forgetPointer()
    const eligible = remaining() > 5000 && !signal?.aborted && (await external?.canSolve(page, kind, proxy))
    const ms = eligible && external ? external.localBudget(remaining()) : remaining()
    if (await local(page, ms, signal).catch(() => false)) {
      solved.push(kind)
    } else if (eligible && external?.supports(kind) && !signal?.aborted && remaining() > 0) {
      attempted.push(`${kind}:2captcha`)
      if (await external.solve(page, kind, remaining(), signal, proxy)) solved.push(`${kind}:2captcha`)
    }
  }

  if (hasTurnstile && !signal?.aborted && remaining() > 0) {
    await attempt("turnstile", solveTurnstile)
  }

  if (hasRecaptcha && !signal?.aborted && remaining() > 0) {
    await attempt(recaptchaKind, hasRecaptchaFrame ? solveRecaptchaV2 : async () => false)
  }

  if (hasHcaptcha && !signal?.aborted && remaining() > 0) {
    attempted.push("hcaptcha")
    if (await solveHcaptcha(page, remaining(), signal).catch(() => false)) solved.push("hcaptcha")
  }

  if (hasGeetest && !signal?.aborted && remaining() > 0) {
    attempted.push("geetest-slide")
    forgetPointer()
    if (await solveGeetestSlide(page, remaining(), signal).catch(() => false)) solved.push("geetest-slide")
  }

  if (hasAltcha && !signal?.aborted && remaining() > 0) {
    attempted.push("altcha")
    forgetPointer()
    if (await solveAltcha(page, remaining(), signal).catch(() => false)) solved.push("altcha")
  }

  if (hasFriendlyCaptcha && !signal?.aborted && remaining() > 0) {
    attempted.push("friendly-captcha")
    forgetPointer()
    if (await solveFriendlyCaptcha(page, remaining(), signal).catch(() => false)) solved.push("friendly-captcha")
  }

  if (hasCap && !signal?.aborted && remaining() > 0) {
    attempted.push("cap")
    forgetPointer()
    if (await solveCap(page, remaining(), signal).catch(() => false)) solved.push("cap")
  }

  if (hasShumei && !signal?.aborted && remaining() > 0) {
    attempted.push("shumei")
    forgetPointer()
    if (await solveShumei(page, remaining(), signal).catch(() => false)) solved.push("shumei")
  }

  if (hasBaxiaNc && !signal?.aborted && remaining() > 0) {
    attempted.push("baxia-nc")
    forgetPointer()
    if (await solveBaxiaNc(page, remaining(), signal).catch(() => false)) solved.push("baxia-nc")
  }

  if (hasCaptchaFox && !signal?.aborted && remaining() > 0) {
    attempted.push("captchafox")
    forgetPointer()
    if (await solveCaptchaFox(page, remaining(), signal).catch(() => false)) solved.push("captchafox")
  }

  if (hasTcaptcha && !signal?.aborted && remaining() > 0) {
    attempted.push("tcaptcha")
    forgetPointer()
    if (await solveTcaptcha(page, remaining(), signal).catch(() => false)) solved.push("tcaptcha")
  }

  if (hasFunCaptcha && !signal?.aborted && remaining() > 0) {
    attempted.push("funcaptcha")
    forgetPointer()
    if (await solveFunCaptcha(page, remaining(), signal).catch(() => false)) solved.push("funcaptcha")
  }

  for (const kind of externalProfiles) {
    if (signal?.aborted || deadline - Date.now() <= 5000) break
    if (!external || !(await external.canSolve(page, kind, proxy))) continue
    attempted.push(`${external.label(kind)}:2captcha`)
    forgetPointer()
    if (await external.solve(page, kind, deadline - Date.now(), signal, proxy))
      solved.push(`${external.label(kind)}:2captcha`)
  }

  if (attempted.length > 0) {
    console.log(`[solvers] attempted=[${attempted.join(",")}] solved=[${solved.join(",")}]`)
  }

  return { attempted, solved }
}
