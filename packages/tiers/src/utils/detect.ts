import { parseHTML } from "linkedom"
import { detectAnubisPage } from "./anubis"

export type ChallengeType =
  | "cloudflare-interstitial"
  | "cloudflare-turnstile"
  | "hcaptcha"
  | "recaptcha"
  | "cap"
  | "imperva"
  | "akamai"
  | "ddos-guard"
  | "kasada"
  | "aws-waf"
  | "datadome"
  | "duckduckgo"
  | "anubis"
  | "altcha"
  | "friendly-captcha"
  | "shumei"
  | "funcaptcha"
  | "baxia"
  | "captchafox"
  | "tcaptcha"
  | "none"

export function isCloudflareErrorUrl(url: string): boolean {
  return /\/cdn-cgi\/error\/|error=1020|error=1015/.test(url)
}

export function hasCloudflareChallengeHeader(headers: Record<string, string> = {}): boolean {
  const cfMitigated = Object.entries(headers).find(([name]) => name.toLowerCase() === "cf-mitigated")?.[1]
  return cfMitigated?.toLowerCase() === "challenge"
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
}

export type AwsWafAction = "challenge" | "captcha"

export function getAwsWafAction(
  status: number | undefined,
  headers: Record<string, string> = {},
): AwsWafAction | undefined {
  const action = headerValue(headers, "x-amzn-waf-action")?.trim().toLowerCase()
  if (status === 202 && action === "challenge") return "challenge"
  if (status === 405 && action === "captcha") return "captcha"
  return undefined
}

const CLOUDFLARE_CHALLENGE_MARKERS = /_cf_chl_opt|orchestrate\/chl_page/i

function htmlAttribute(element: Element, name: string): string | undefined {
  for (const attribute of element.attributes) {
    if (attribute.name.toLowerCase() === name) return attribute.value
  }
}

function isActiveElement(element: Element): boolean {
  return !element.closest("template,noscript,textarea,style")
}

function isActiveScript(script: Element): boolean {
  const type = htmlAttribute(script, "type")?.trim().toLowerCase()
  return isActiveElement(script) && (!type || /^(?:module|(?:text|application)\/(?:java|ecma)script)$/.test(type))
}

export function terminalResponseFailure(
  html: string,
  headers: Record<string, string> = {},
): { status: "blocked"; reason: string } | { status: "error"; reason: string } | undefined {
  if (hasCloudflareChallengeHeader(headers)) return
  if (!/cf-error-details|access denied|verification required/i.test(html)) return
  const { document } = parseHTML(html)
  const live = (element: Element) => isActiveElement(element) && !element.closest("pre,code,blockquote,article")
  const details = [...document.querySelectorAll("*")].find(
    (element) => htmlAttribute(element, "id")?.toLowerCase() === "cf-error-details" && live(element),
  )
  if (details && !hasCloudflareChallengeScript(html, document)) {
    const text = details.textContent ?? ""
    const code = /error code\s*(52[0-6])\b/i.exec(text)?.[1]
    if (code && /\bhost\s+error\b/i.test(text)) return { status: "error", reason: `cloudflare-origin-http-${code}` }
  }

  const title = [...document.querySelectorAll("title")].find(live)?.textContent?.trim() ?? ""
  if (!/^(?:access denied|verification required)$/i.test(title)) return
  const heading = [...document.querySelectorAll("h1")].find(live)?.textContent?.trim() ?? ""
  const providerLink = [...document.querySelectorAll("a")].some((link) => {
    if (!live(link)) return false
    try {
      return new URL(htmlAttribute(link, "href") ?? "").hostname === "errors.edgesuite.net"
    } catch {
      return false
    }
  })
  const registrationForm = [...document.querySelectorAll("form")].some(
    (form) =>
      htmlAttribute(form, "action") !== undefined && live(form) && [...form.querySelectorAll("input")].some(live),
  )
  for (const element of document.querySelectorAll(
    "head,script,style,template,noscript,textarea,pre,code,blockquote,article",
  ))
    element.remove()
  const text = (document.body?.textContent ?? "").replace(/\s+/g, " ").trim()
  // Provider evidence plus a short access wall; generic denial titles and article examples are content.
  if (text.length > 2000) return
  if (
    /^access denied$/i.test(title) &&
    /^access denied$/i.test(heading) &&
    /you (?:don't|do not) have permission to access\b/i.test(text) &&
    /\breference\s*#\s*[\w.]+/i.test(text) &&
    (providerLink || /https?:\/\/errors\.edgesuite\.net\//i.test(text))
  )
    return { status: "blocked", reason: "akamai-access-denied" }
  if (
    /^verification required$/i.test(title) &&
    registrationForm &&
    /\brequires registration before automated access\b|\bregister for legitimate automated access\b/i.test(text)
  )
    return { status: "blocked", reason: "automated-access-verification-required" }
}

function hasCloudflareChallengeScript(html: string, document?: Document): boolean {
  if (!CLOUDFLARE_CHALLENGE_MARKERS.test(html)) return false
  const root = document ?? parseHTML(html).document
  return [...root.querySelectorAll("script")].some((script) => {
    if (!isActiveScript(script)) return false
    return (
      /\/cdn-cgi\/challenge-platform\/.*orchestrate\/chl_page/i.test(htmlAttribute(script, "src") ?? "") ||
      /(?:^|[;{}])\s*(?:window\.)?_cf_chl_opt\s*=\s*\{/i.test(script.textContent ?? "")
    )
  })
}

export function isExplicitChallengeRejection(status: number, html: string, headers: Record<string, string>): boolean {
  return (
    hasCloudflareChallengeHeader(headers) ||
    getAwsWafAction(status, headers) === "challenge" ||
    detectAnubisPage(html) === "challenge" ||
    ((status === 403 || status === 503) && hasCloudflareChallengeScript(html))
  )
}

export const isCloudflareChallengeTitle = (title: string): boolean =>
  /^(?:just a moment|please wait|checking your browser(?: before accessing .*)?|attention required|verify you are human)[.!…]*(?:\s*[|-]\s*cloudflare)?$/i.test(
    title.trim(),
  )

export function isCloudflarePage(html: string, headers: Record<string, string>): boolean {
  if (hasCloudflareChallengeHeader(headers)) return true
  if (terminalResponseFailure(html, headers)?.status === "error") return false
  if (hasDdosGuardChallenge(html)) return false
  if (hasDuckDuckGoChallenge(html) || hasAnubisChallenge(html)) return false
  if (hasAltcha(html) || hasFriendlyCaptcha(html)) return false
  if (
    !CLOUDFLARE_CHALLENGE_MARKERS.test(html) &&
    !/just a moment|please wait|checking your browser|attention required|verify you are human|(?:cf-)?challenge-running|turnstile-wrapper|challenge-form|cf-error-details|__CF\$cv\$params|\/cdn-cgi\/challenge-platform\//i.test(
      html,
    )
  )
    return false
  const { document } = parseHTML(html)
  const title = [...document.querySelectorAll("title")].find(isActiveElement)?.textContent?.trim() ?? ""
  if (isCloudflareChallengeTitle(title)) return true
  if (hasCloudflareChallengeScript(html, document)) return true
  for (const element of document.querySelectorAll("*")) {
    if (
      /^(?:challenge-running|cf-challenge-running|turnstile-wrapper|challenge-form|cf-error-details)$/i.test(
        htmlAttribute(element, "id") ?? "",
      ) &&
      isActiveElement(element)
    )
      return true
  }
  // Lean CF challenge stub - blank title/body, just the challenge-platform bootstrap
  // script. No human-readable text at all, so none of the checks above catch it.
  //
  // CAUTION: __CF$cv$params is NOT exclusive to active challenges - Cloudflare injects
  // the same bootstrap into countless ordinary, fully-rendered pages as passive
  // bot-management telemetry. Matching on the marker alone flags real pages as blocked.
  // The actual challenge stub is always near-empty (nothing else can render before the
  // challenge resolves), so gate on page size too.
  if (html.length < 3000)
    return [...document.querySelectorAll("script")].some(
      (script) =>
        isActiveScript(script) &&
        (/__CF\$cv\$params/.test(script.textContent ?? "") ||
          /\/cdn-cgi\/challenge-platform\/[^"']*jsd\/main\.js/i.test(htmlAttribute(script, "src") ?? "")),
    )
  return false
}

// Firefox's own internal about:neterror / about:certerror page - means the browser never
// reached a real server at all (DNS failure, connection refused, TLS error, etc). Distinct
// from a Cloudflare/WAF block: there's no origin response to retry against, so callers
// should treat this the same as a hard network failure, not as scraped content.
export function isBrowserErrorPage(html: string): boolean {
  if (/chrome:\/\/global\/skin\/aboutNetError/i.test(html)) return true
  if (/data-l10n-id="(neterror|certerror)-page-title"/i.test(html)) return true
  if (/<net-error-card>/i.test(html)) return true
  return false
}

export function hasTurnstile(html: string): boolean {
  if (!/cf-turnstile|challenges\.cloudflare\.com\/turnstile|cdn-cgi\/challenge-platform[^"']*turnstile/i.test(html))
    return false
  const { document } = parseHTML(html)
  for (const element of document.querySelectorAll("*")) {
    if (!isActiveElement(element)) continue
    if (/(?:^|\s)cf-turnstile(?:\s|$)/.test(htmlAttribute(element, "class") ?? "")) return true
    if (element.localName !== "script" && element.localName !== "iframe") continue
    if (element.localName === "script" && !isActiveScript(element)) continue
    try {
      const url = new URL(htmlAttribute(element, "src") ?? "", "https://example.test/")
      if (
        /^https?:$/.test(url.protocol) &&
        ((url.hostname === "challenges.cloudflare.com" && url.pathname.startsWith("/turnstile/")) ||
          /^\/cdn-cgi\/challenge-platform\/.*turnstile/i.test(url.pathname))
      )
        return true
    } catch {
      // Malformed references do not establish the presence of a widget.
    }
  }
  return false
}

export function hasHcaptcha(html: string): boolean {
  return /class="h-captcha"|hcaptcha\.com\/1\/api/i.test(html)
}

const RECAPTCHA_SCRIPT = /(?:google\.com|recaptcha\.net)\/recaptcha\/(?:api|enterprise)\.js(?:\?[^"'\s<>]*)?/gi
const RECAPTCHA_V2_SHELL = /class\s*=\s*["'][^"']*\bg-recaptcha\b|recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)/i

export function hasRecaptcha(html: string): boolean {
  if (RECAPTCHA_V2_SHELL.test(html)) return true
  const weakShell = [...html.matchAll(RECAPTCHA_SCRIPT)].some(([script]) => {
    // A site key selects v3; explicit/onload are v2 modes, even without static markup.
    const render = /[?&](?:amp;)?render=([^&]*)/i.exec(script)?.[1]
    return !render || /^(?:explicit|onload)$/i.test(render)
  })
  if (!weakShell) return false
  // A site-wide script on a full page is passive (form captcha); only a page with
  // no meaningful visible content is the JS-only challenge shell.
  const { document } = parseHTML(html)
  for (const element of document.querySelectorAll("head, title, script, style, template, noscript, svg"))
    element.remove()
  // shortcut: hidden declarations win conservatively; render the page if full CSS cascade support is required.
  for (const element of document.querySelectorAll("*")) {
    if (
      htmlAttribute(element, "hidden") !== undefined ||
      /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!important\s*)?(?:;|$)/i.test(
        htmlAttribute(element, "style") ?? "",
      )
    )
      element.remove()
  }
  // Omitted document tags leave multiple top-level nodes in LinkeDOM.
  const text = [...document.childNodes]
    .filter((node) => node.nodeType === 1 || node.nodeType === 3)
    .map((node) => node.textContent ?? "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
  return text.length < 200
}

export function hasCapChallenge(html: string): boolean {
  return /<cap-widget(?=[\s/>])/i.test(html)
}

// ALTCHA is a Web Component. Restrict static detection to the component, its
// generated form field, or its widget script; the brand name and generic PoW
// wording also occur in ordinary articles and integration documentation.
export function hasAltcha(html: string): boolean {
  return (
    /<altcha-widget\b/i.test(html) ||
    /<input\b[^>]*\bname\s*=\s*["']altcha["']/i.test(html) ||
    /<script\b[^>]*\baltcha(?:[-_]widget)?(?:\.min)?\.[cm]?js\b/i.test(html)
  )
}

// Friendly Captcha v1/v2 mount under .frc-captcha and publish one of these two
// managed form fields. A provider iframe is only meaningful when its URL is a
// widget path; a bare friendlycaptcha/frcapi mention is not enough.
export function hasFriendlyCaptcha(html: string): boolean {
  if (/<[^>]+\bclass\s*=\s*["'][^"']*\bfrc-captcha\b[^"']*["']/i.test(html)) return true
  if (/<input\b[^>]*\bname\s*=\s*["']frc-captcha-(?:solution|response)["']/i.test(html)) return true
  return /<iframe\b[^>]*\bsrc\s*=\s*["'][^"']*(?:frcapi\.com|friendlycaptcha\.[^/"']+)[^"']*\/(?:captcha\/)?widget\b/i.test(
    html,
  )
}

// Alibaba Baxia answers a flagged request with HTTP 200, a `bxpunish: 1` header and a short stub that
// sends the browser to `.../_____tmd_____/punish` (the NC slider) or its login jump. The status
// is 200 and the body is tiny, so nothing else here would call it a wall. The header alone is not
// enough: it must come with the stub's own markers. A long page that merely mentions the path
// (documentation, a blog post) is not a punish response.
export function hasBaxiaPunish(html: string, headers: Record<string, string> = {}): boolean {
  // The stub is a few KB. Real pages can mention these words in their own scripts.
  if (html.length >= 20_000) return false
  // With the header, the stub's own path is the only marker: words like x5referer can sit in
  // an ordinary short page's scripts, and the header comes from the first response, so it is
  // still in hand after a passed slide has landed on real content.
  if (headerValue(headers, "bxpunish") === "1") return html.includes("_____tmd_____")
  return /_____tmd_____\/punish\?x5secdata=/.test(html)
}

export function hasShumei(html: string): boolean {
  if (!/shumei_captcha_wrapper|smCaptcha|sm-captcha|smcp|initSMCaptcha/i.test(html)) return false
  const { document } = parseHTML(html)
  return (
    [...document.querySelectorAll(".shumei_captcha_wrapper, .smCaptcha, .sm-captcha")].some(isActiveElement) ||
    [...document.querySelectorAll("script")].some(
      (script) =>
        isActiveScript(script) &&
        (/\/smcp(?:\.min)?\.js(?:[?#]|$)/i.test(htmlAttribute(script, "src") ?? "") ||
          /\binitSMCaptcha\s*\(/.test(script.textContent ?? "")),
    )
  )
}

// CaptchaFox: behavior and proof-of-work check. Detect the widget container by its class
// (the documented embed also carries a data-sitekey), the loader script from any
// captchafox.com host (cdn.captchafox.com/api.js), an explicit render call, or its frame.
export function hasCaptchaFox(html: string): boolean {
  if (!/captchafox/i.test(html)) return false
  const { document } = parseHTML(html)
  const isProviderUrl = (value: string | undefined) => {
    try {
      const url = new URL(value ?? "", "https://example.test/")
      return (
        /^https?:$/.test(url.protocol) &&
        (url.hostname === "captchafox.com" || url.hostname.endsWith(".captchafox.com"))
      )
    } catch {
      return false
    }
  }
  return (
    [...document.querySelectorAll(".captchafox")].some(isActiveElement) ||
    [...document.querySelectorAll("script")].some(
      (script) =>
        isActiveScript(script) &&
        (isProviderUrl(htmlAttribute(script, "src")) ||
          /\bcaptchafox\s*\.\s*render\s*\(/i.test(script.textContent ?? "")),
    ) ||
    [...document.querySelectorAll("iframe")].some(
      (iframe) => isActiveElement(iframe) && isProviderUrl(htmlAttribute(iframe, "src")),
    )
  )
}

// Tencent serves the TCaptcha SDK, its challenge frames and its verify endpoint from these
// hosts (turing.captcha.qcloud.com, ssl.captcha.qq.com, t.captcha.qq.com, captcha.gtimg.com).
export function isTcaptchaUrl(value: string): boolean {
  try {
    const url = new URL(value, "https://example.test/")
    return /^https?:$/.test(url.protocol) && /(?:^|\.)captcha\.(?:qq|gtimg|qcloud)\.com$/i.test(url.hostname)
  } catch {
    return false
  }
}

// Tencent TCaptcha (TJCaptcha) - slider/image/audio CAPTCHA used by QQ, WeChat and
// many Chinese sites. Detect either the popup iframe or the embedded dynamic widget.
// Only Tencent's own tokens count: a bare "tcaptcha" substring also occurs in getcaptcha,
// textcaptcha, botcaptcha, smartcaptcha and MTCaptcha markup.
export function hasTcaptcha(html: string): boolean {
  if (!/tcaptcha_|tencent-captcha-dy|TencentCaptcha|captcha\.(?:qq|gtimg|qcloud)\.com/i.test(html)) return false
  const { document } = parseHTML(html)
  return (
    [...document.querySelectorAll("[id^='tcaptcha_'], [class*='tencent-captcha-dy']")].some(isActiveElement) ||
    [...document.querySelectorAll("script")].some(
      (script) =>
        isActiveScript(script) &&
        (isTcaptchaUrl(htmlAttribute(script, "src") ?? "") ||
          /\bnew\s+TencentCaptcha\s*\(/.test(script.textContent ?? "")),
    ) ||
    [...document.querySelectorAll("iframe")].some(
      (iframe) => isActiveElement(iframe) && isTcaptchaUrl(htmlAttribute(iframe, "src") ?? ""),
    )
  )
}

export function isArkoseUrl(value: string): boolean {
  try {
    const url = new URL(value, "https://example.test/")
    return /^https?:$/.test(url.protocol) && /(?:^|\.)(?:arkoselabs|funcaptcha)\.com$/i.test(url.hostname)
  } catch {
    return false
  }
}

// Arkose Labs FunCaptcha widgets and their active resources.
export function hasFunCaptcha(html: string): boolean {
  if (!/arkoselabs|funcaptcha|ArkoseEnforcement/i.test(html)) return false
  const { document } = parseHTML(html)
  return (
    [...document.querySelectorAll("[class*='funcaptcha'], [class*='arkose'], [id*='funcaptcha'], [id*='arkose']")].some(
      isActiveElement,
    ) ||
    [...document.querySelectorAll("script")].some(
      (script) => isActiveScript(script) && isArkoseUrl(htmlAttribute(script, "src") ?? ""),
    ) ||
    [...document.querySelectorAll("iframe")].some(
      (iframe) => isActiveElement(iframe) && isArkoseUrl(htmlAttribute(iframe, "src") ?? ""),
    )
  )
}

// CDN identity and cookie names can appear on ordinary pages and in documentation.
// Require an active resource frame, a sensor-only shell, or an Imperva error response.
export function hasImpervaChallenge(html: string, headers: Record<string, string> = {}, status?: number): boolean {
  const fromImperva = Boolean(headerValue(headers, "x-iinfo")) || /incapsula/i.test(headerValue(headers, "x-cdn") ?? "")
  if (fromImperva && (status === 403 || status === 429 || status === 503)) return true
  if (
    /<title[^>]*>\s*Pardon Our Interruption\s*<\/title>/i.test(html) &&
    /something about your browser made us think you were a bot|pardon our interruption[^<]*imperva/i.test(html)
  )
    return true
  if (!/_incapsula_resource|reese84|___utmvc|visid_incap_|incap_ses_|nlbi_|incapsula incident id/i.test(html))
    return false

  const { document } = parseHTML(html)
  const isResource = (src: string | undefined): boolean => {
    if (!src) return false
    try {
      const url = new URL(src, "https://example.test/")
      return /^https?:$/.test(url.protocol) && /(?:^|\/)_incapsula_resource(?:\/|$)/i.test(url.pathname)
    } catch {
      return false
    }
  }
  const isActive = (element: Element): boolean => !element.closest("template, noscript")
  for (const frame of document.querySelectorAll("iframe")) {
    if (isActive(frame) && isResource(htmlAttribute(frame, "src"))) return true
  }

  if (
    /^(?:request unsuccessful|access denied)\b/i.test((document.querySelector("title")?.textContent ?? "").trim()) &&
    /incapsula incident id\s*:\s*\d/i.test(document.querySelector("body")?.textContent ?? "")
  )
    return true

  const scripts = [...document.querySelectorAll("script")].filter((script) => {
    const type = htmlAttribute(script, "type")?.trim().toLowerCase()
    return isActive(script) && (!type || /^(?:module|(?:text|application)\/(?:java|ecma)script)$/.test(type))
  })
  const hasSensor = scripts.some((script) => {
    if (isResource(htmlAttribute(script, "src"))) return true
    const code = script.textContent ?? ""
    return (
      /\b(?:window\.)?reese84\s*=/i.test(code) ||
      (/\bdocument\.cookie\s*=/i.test(code) && /reese84|___utmvc|visid_incap_|incap_ses_|nlbi_/i.test(code))
    )
  })
  if (!hasSensor) return false
  if (hasChallengeWallMarkers(html)) return true

  // Script size varies with obfuscation; visible content distinguishes a bootstrap
  // from an article that carries a passive sensor. Never execute the parsed scripts.
  for (const element of document.querySelectorAll("head, script, style, template, noscript")) element.remove()
  const text = document.documentElement?.textContent ?? ""
  return text.replace(/\s+/g, " ").trim().length < 200
}

// Akamai Bot Manager "Behavioral Detection" (sec-cpt / SBSD) interstitial. Akamai
// serves a near-empty page whose only real content is a hidden #sec-if-cpt-container
// (the "behavioral-content" widget, often a press-and-hold button) plus an obfuscated
// sensor script; once the sensor's XHR posts telemetry the page location.reload()s
// into the real content. trawl solves this by driving human-like interaction and
// waiting for the reload - see akamaiWait.ts. These DOM markers are challenge-only
// (the class/id names don't appear on ordinary Akamai-fronted pages), so no size gate
// is needed for them; the sensor-bootstrap fallback IS size-gated to avoid flagging
// full pages that merely carry passive Akamai telemetry.
export function hasAkamaiChallenge(html: string, _headers: Record<string, string> = {}): boolean {
  if (/id=["']?sec-if-cpt-container|class=["'][^"']*behavioral-content|sec-bc-tile|scf-akamai-logo/i.test(html))
    return true
  if (/\/_sec\/(cp_challenge|verify)\//i.test(html)) return true
  if (html.length < 3500 && /akamai\.com/i.test(html) && /(progress-button|behavioral|sec-cpt)/i.test(html)) return true
  return false
}

// DDoS-Guard's JS interstitial markers. The provider's generic Server header and
// bare domain mentions are intentionally excluded because ordinary protected pages
// contain them too.
export function hasDdosGuardChallenge(html: string, _headers: Record<string, string> = {}): boolean {
  if (/\/\.well-known\/ddos-guard\/js-challenge\//i.test(html)) return true
  if (/id=["']ddg-l10n-(title|description)["']|id=["']ddg-img-loading["']/i.test(html)) return true
  if (/check\.ddos-guard\.net\/check\.js/i.test(html)) return true
  return false
}

// Kasada's challenge page runs ips.js, which sets the clearance cookies and reloads the page.
// Ordinary pages of a protected site also define KPSDK, but never load ips.js.
export function hasKasadaChallenge(html: string): boolean {
  if (!/\bKPSDK\b/.test(html) || !/\/ips\.js\b/i.test(html)) return false
  const scripts = [...parseHTML(html).document.querySelectorAll("script")].filter(isActiveScript)
  return (
    scripts.some((script) => /\bKPSDK\b/.test(script.textContent ?? "")) &&
    scripts.some((script) => /\/ips\.js(?:[?#]|$)/i.test(htmlAttribute(script, "src") ?? ""))
  )
}

// DuckDuckGo's anomaly wall is an interactive image CAPTCHA. Require either its
// provider-owned endpoint or all of the structural fallback markers: each generic
// marker can occur independently in application pages and test fixtures.
export function hasDuckDuckGoChallenge(html: string, _headers: Record<string, string> = {}): boolean {
  const providerEndpoint = /(?:action|src)=["'](?:https?:)?\/\/(?:html\.)?duckduckgo\.com\/anomaly\.js(?:[?"'])/i.test(
    html,
  )
  if (providerEndpoint) return true

  const anomalyEndpoint = /(?:action|src)=["'][^"']*\/anomaly\.js(?:[?"'])/i.test(html)
  const challengeForm = /id=["']challenge-form["']/i.test(html)
  const anomalyModal =
    /data-testid=["']anomaly-modal["']/i.test(html) || /class=["'][^"']*\banomaly-modal(?:\b|__)/i.test(html)
  return anomalyEndpoint && challengeForm && anomalyModal
}

// Anubis walls can return HTTP 200; inspect their challenge payload rather than status.
export function hasAnubisChallenge(html: string): boolean {
  return detectAnubisPage(html) !== undefined
}

// AWS WAF JavaScript challenge - the interstitial page that loads challenge.js to
// issue an aws-waf-token cookie before redirecting to the protected resource.
export function hasAwsWafChallenge(html: string, headers: Record<string, string> = {}, status?: number): boolean {
  if (getAwsWafAction(status, headers) === "challenge") return true
  return /window\.gokuProps/i.test(html) && /token\.awswaf\.com\/[^"']*challenge\.js/i.test(html)
}

export function hasAwsWafCaptcha(html: string, headers: Record<string, string> = {}, status?: number): boolean {
  if (getAwsWafAction(status, headers) === "captcha") return true
  return /window\.gokuProps/i.test(html) && /token\.awswaf\.com\/[^"']*captcha\.js/i.test(html)
}

// DataDome serves every wall through captcha-delivery.com. The domain is exclusive to the
// product, and the inline `dd` object plus the two challenge scripts separate the variants:
// i.js is the passive Device Check, c.js the interactive slider.
//
// CAUTION: the `js.datadome.co/tags.js` client tag is NOT a marker. Protected sites ship
// it on every ordinary page as passive telemetry, the same trap as Cloudflare's
// __CF$cv$params. A bare captcha-delivery.com mention is not enough either: only the
// challenge paths and the `dd` object count.
export type DataDomeAction = "interstitial" | "captcha" | "blocked"

// Read the fields out of a window that starts at the object, rather than capturing up to
// the first `}`: a nested object would truncate the capture and hide `t`. `rt` and `t` sit
// in the first few fields of every observed block page, well inside the window.
const DD_OBJECT = /\bdd\s*=\s*\{/i
const DD_WINDOW = 600
const DD_RT = /["']rt["']\s*:\s*["']([^"']*)["']/i
const DD_T = /["']t["']\s*:\s*["']([^"']*)["']/i

export function getDataDomeAction(
  html: string,
  headers: Record<string, string> = {},
  _status?: number,
): DataDomeAction | undefined {
  if (/captcha-delivery\.com/i.test(html)) {
    const ddAt = html.match(DD_OBJECT)?.index
    const dd = ddAt === undefined ? undefined : html.slice(ddAt, ddAt + DD_WINDOW)
    // `t=bv` is DataDome's hard block ("Access denied"). No widget clears it, only a
    // different egress IP does, so it must not be waited on like a solvable challenge.
    // It reaches us two ways: a field of the inline `dd` object on an HTML block page,
    // or a query parameter on the challenge URL of a JSON block.
    if (dd?.match(DD_T)?.[1]?.toLowerCase() === "bv" || /[?&]t=bv\b/i.test(html)) return "blocked"
    // `rt` is the variant DataDome itself declares, so it outranks the script guesses below.
    const rt = dd?.match(DD_RT)?.[1]?.toLowerCase()
    if (rt === "i") return "interstitial"
    if (rt === "c") return "captcha"
    if (/\/interstitial\//i.test(html) || /src=["'][^"']*\/i\.js/i.test(html)) return "interstitial"
    if (/\/captcha\//i.test(html) || /src=["'][^"']*\/c\.js/i.test(html)) return "captcha"
  }
  // Header-only fallback: x-dd-b appears ONLY on the responses DataDome generates itself
  // (observed values 1, 2 and 3, all on blocks). The proxy path inspects headers before
  // the body arrives, so the variant is still unknown here: escalate to a browser, which
  // reclassifies from the page.
  //
  // DO NOT widen this to `x-datadome`. That header reads `protected` on every ordinary
  // page of a protected site, and isChallengeWall() below trusts a "datadome" verdict
  // unconditionally, so widening it turns every good page into a wall. `x-datadome-cid`
  // is block-only like x-dd-b and is the one safe second signal if you ever need it.
  if (headerValue(headers, "x-dd-b") !== undefined) return "interstitial"
  return undefined
}

export function hasDataDomeChallenge(html: string, headers: Record<string, string> = {}, status?: number): boolean {
  return getDataDomeAction(html, headers, status) !== undefined
}

export function hasDataDomeCaptcha(html: string, headers: Record<string, string> = {}, status?: number): boolean {
  return getDataDomeAction(html, headers, status) === "captcha"
}

export function detectChallengeType(
  html: string,
  headers: Record<string, string> = {},
  status?: number,
): ChallengeType {
  if (hasAwsWafChallenge(html, headers, status) || hasAwsWafCaptcha(html, headers, status)) return "aws-waf"
  if (hasCloudflareChallengeHeader(headers)) return "cloudflare-interstitial"
  if (hasDataDomeChallenge(html, headers, status)) return "datadome"
  if (hasTurnstile(html)) return "cloudflare-turnstile"
  if (hasDdosGuardChallenge(html, headers)) return "ddos-guard"
  if (hasKasadaChallenge(html)) return "kasada"
  if (hasDuckDuckGoChallenge(html, headers)) return "duckduckgo"
  if (hasAnubisChallenge(html)) return "anubis"
  if (hasAltcha(html)) return "altcha"
  if (hasFriendlyCaptcha(html)) return "friendly-captcha"
  if (isCloudflarePage(html, headers)) return "cloudflare-interstitial"
  if (hasImpervaChallenge(html, headers, status)) return "imperva"
  if (hasAkamaiChallenge(html, headers)) return "akamai"
  if (hasHcaptcha(html)) return "hcaptcha"
  if (hasRecaptcha(html)) return "recaptcha"
  if (hasCapChallenge(html)) return "cap"
  if (hasShumei(html)) return "shumei"
  if (hasCaptchaFox(html)) return "captchafox"
  if (hasTcaptcha(html)) return "tcaptcha"
  if (hasFunCaptcha(html)) return "funcaptcha"
  if (hasBaxiaPunish(html, headers)) return "baxia"
  return "none"
}

export function isBlocked(status: number, html: string): boolean {
  if (terminalResponseFailure(html)?.status === "blocked") return true
  if (status === 403 || status === 429) return true
  if (isCloudflarePage(html, {})) return true
  if (hasImpervaChallenge(html)) return true
  if (hasAkamaiChallenge(html)) return true
  if (hasDdosGuardChallenge(html)) return true
  if (hasKasadaChallenge(html)) return true
  if (hasDataDomeChallenge(html)) return true
  if (hasDuckDuckGoChallenge(html)) return true
  if (hasAnubisChallenge(html)) return true
  return false
}

export function needsJs(html: string, headers: Record<string, string>): boolean {
  return (
    isCloudflarePage(html, headers) ||
    hasImpervaChallenge(html, headers) ||
    hasAkamaiChallenge(html, headers) ||
    hasDdosGuardChallenge(html, headers) ||
    hasKasadaChallenge(html) ||
    hasDataDomeChallenge(html, headers) ||
    hasDuckDuckGoChallenge(html, headers) ||
    hasAnubisChallenge(html) ||
    hasAltcha(html) ||
    hasFriendlyCaptcha(html) ||
    hasCapChallenge(html) ||
    hasShumei(html) ||
    hasCaptchaFox(html) ||
    hasTcaptcha(html) ||
    hasFunCaptcha(html) ||
    hasBaxiaPunish(html, headers)
  )
}

// Lean-body threshold per challenge type. When a known challenge returns a response
// with body shorter than this, the page is wall-graded (only the bootstrap script
// loaded, no real content yet). Absent = the challenge is never wall-graded by
// body length alone (relies on 4xx/5xx instead).
const LEAN_BODY_THRESHOLDS: Partial<Record<ChallengeType, number>> = {
  "cloudflare-interstitial": 3000,
  imperva: 5000,
  "ddos-guard": 3000,
  kasada: 3000,
}

export function hasChallengeWallMarkers(html: string): boolean {
  if (
    /<title\b[^>]*>(?:[^<]*[-|\u2013\u2014:]\s*)?(?:captcha|challenge|security\s*check|human\s*verification|bot\s*verification|just\s*a\s*moment|attention\s*required)\b/i.test(
      html,
    )
  ) {
    return true
  }
  if (/(?:enable\s+javascript|javascript\s+is\s+required)\s+to\s+complete\s+this\s+challenge/i.test(html)) {
    return true
  }
  return false
}

// True if the response is a challenge wall (page access blocked) rather than a page
// that happens to contain a captcha widget. 4xx/5xx is HTTP-standard; the lean-stub
// checks and interstitial markers are TRAWL-specific heuristics (CF's auto-resolving
// bootstrap, Imperva's sensor cookie, and dynamic PoW challenge pages like Mojeek can
// arrive at 200).
export function isChallengeWall(
  status: number,
  bodyLength: number,
  challengeType: ChallengeType,
  html?: string,
): boolean {
  if (challengeType === "none") return false
  if (status === 403 || status === 429 || status === 503) return true
  // These five never serve real content alongside their wall, so the type alone settles
  // it. For datadome that leans on the header invariant documented in getDataDomeAction().
  if (
    challengeType === "akamai" ||
    challengeType === "aws-waf" ||
    challengeType === "datadome" ||
    challengeType === "duckduckgo" ||
    challengeType === "anubis"
  )
    return true
  if (html && hasChallengeWallMarkers(html)) return true
  const threshold = LEAN_BODY_THRESHOLDS[challengeType]
  if (threshold !== undefined && bodyLength < threshold) return true
  return false
}
