import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Page } from "patchright"
import { solvePageCaptchas } from "../src/solvers"
import {
  arrowPresses,
  hasFunCaptchaWidget,
  roundInstruction,
  roundProgress,
  solveFunCaptcha,
  visionPrompt,
} from "../src/solvers/funcaptcha"
import { runTier1 } from "../src/tiers/1"
import { routeChallengeWait } from "../src/utils/challengeRouter"
import { detectChallengeType, hasFunCaptcha, needsJs } from "../src/utils/detect"
import { withFetch } from "./helpers/fetch"

const ARKOSE_SHELL = '<form id="signup"><script src="https://client-api.arkoselabs.com/v2/KEY/api.js"></script></form>'
const ARKOSE_ORIGIN = "https://client-api.arkoselabs.com"
const COMPLETED = JSON.stringify({ eventId: "challenge-complete", payload: { sessionToken: "123.456|r=eu-west-1" } })

describe("funcaptcha detection", () => {
  test("detects Arkose and FunCaptcha frames", () => {
    expect(hasFunCaptcha('<iframe src="https://iframe.arkoselabs.com/KEY/index.html"></iframe>')).toBe(true)
    expect(hasFunCaptcha('<iframe src="https://funcaptcha.com/fc/api/"></iframe>')).toBe(true)
  })

  test("detects the Arkose API script", () => {
    expect(hasFunCaptcha('<script src="https://client-api.arkoselabs.com/v2/KEY/api.js"></script>')).toBe(true)
  })

  test("detects a FunCaptcha container", () => {
    expect(hasFunCaptcha('<div class="funcaptcha-container">FunCaptcha here</div>')).toBe(true)
  })

  test("ignores pages without Arkose markers", () => {
    expect(hasFunCaptcha("<h1>Hello World</h1><p>No captcha here</p>")).toBe(false)
    expect(hasFunCaptcha('<div class="g-recaptcha"></div><div class="h-captcha"></div>')).toBe(false)
  })

  test("ignores text mentions without an active widget", () => {
    expect(hasFunCaptcha("<p>We use Arkose Labs FunCaptcha on sign-up.</p>")).toBe(false)
  })
})

describe("funcaptcha tier 1 escalation", () => {
  test("classifies an Arkose shell as a provider widget that needs a browser", () => {
    expect(detectChallengeType(ARKOSE_SHELL)).toBe("funcaptcha")
    expect(needsJs(ARKOSE_SHELL, {})).toBe(true)
    expect(detectChallengeType("<p>We use Arkose Labs FunCaptcha on sign-up.</p>")).toBe("none")
  })

  test("does not return an Arkose shell as a completed HTTP scrape", async () => {
    await withFetch(new Response(ARKOSE_SHELL, { headers: { "content-type": "text/html" } }), async () => {
      const result = await runTier1("https://example.test/signup")
      expect(result.status).toBe("needs-js")
      expect(result.challenge).toBe("funcaptcha")
      expect(result.reason).toBe("funcaptcha-shell")
    })
  })

  test("leaves the widget to the page solvers instead of a wall waiter", async () => {
    const fail = async () => {
      throw new Error("waiter must not run")
    }
    const waiters = {
      cloudflare: fail,
      ddosGuard: fail,
      imperva: fail,
      akamai: fail,
      awsWaf: fail,
      dataDome: fail,
      kasada: fail,
    }
    expect(await routeChallengeWait({} as Page, ARKOSE_SHELL, {}, 100, undefined, waiters, 200)).toEqual({
      challengeType: "funcaptcha",
      resolution: "ok",
    })
  })
})

describe("funcaptcha carousel", () => {
  test("drops the round counter from the instruction", () => {
    expect(roundInstruction("Use the arrows to move the icon to the correct orbit. (1 / 3)")).toBe(
      "Use the arrows to move the icon to the correct orbit.",
    )
    expect(roundInstruction("Siirrä kuvake oikealle kiertoradalle nuolia käyttämällä.(2/2)")).toBe(
      "Siirrä kuvake oikealle kiertoradalle nuolia käyttämällä.",
    )
    expect(roundInstruction("Pick the matching image")).toBe("Pick the matching image")
  })

  test("reads the round counter from the instruction", () => {
    expect(roundProgress("Use the arrows to move the icon to the correct orbit. (1 / 3)")).toEqual({
      index: 1,
      count: 3,
    })
    expect(roundProgress("Siirrä kuvake oikealle kiertoradalle nuolia käyttämällä.(2/2)")).toEqual({
      index: 2,
      count: 2,
    })
    expect(roundProgress("Pick the matching image")).toBeUndefined()
  })

  test("counts right-arrow presses with wrap-around", () => {
    expect(arrowPresses(1, 1, 5)).toBe(0)
    expect(arrowPresses(1, 4, 5)).toBe(3)
    expect(arrowPresses(4, 2, 5)).toBe(3)
    expect(arrowPresses(5, 1, 5)).toBe(1)
  })

  test("numbers as many candidates as the carousel has", () => {
    expect(visionPrompt(3)).toContain("3 candidates numbered 1-3")
    expect(visionPrompt(3)).toContain("matching candidate (1-3)")
    expect(visionPrompt(8)).toContain("8 candidates numbered 1-8")
    expect(visionPrompt(8)).not.toContain("1-5")
  })
})

type MessageListener = (event: { origin: string; data: unknown }) => void

// A host page with one Arkose frame. Page functions run against stand-ins for the browser globals.
function arkosePage(frame: { width: number; height: number; visibility?: string }) {
  const listeners: MessageListener[] = []
  const host: Record<string, unknown> = {
    addEventListener: (type: string, listener: MessageListener) => {
      if (type === "message") listeners.push(listener)
    },
  }
  const iframe = {
    getBoundingClientRect: () => ({
      width: frame.width,
      height: frame.height,
      right: frame.width,
      bottom: frame.height,
    }),
    checkVisibility: () => true,
  }
  // The legacy embed fills the token field with the session token as soon as it loads.
  const tokenField = { value: "123.456|r=eu-west-1|meta=3|pk=KEY|surl=https://client-api.arkoselabs.com" }
  const globals = {
    window: host,
    document: {
      querySelectorAll: (selector: string) => (selector.includes("fc-token") ? [tokenField] : [iframe]),
    },
    getComputedStyle: () => ({ visibility: frame.visibility ?? "visible" }),
  }
  const mainFrame = { url: () => "https://example.test/signup" }
  const page = {
    evaluate: async (run: (arg: unknown) => unknown, arg?: unknown) => {
      Object.assign(globalThis, globals)
      try {
        return run(arg)
      } finally {
        for (const name of Object.keys(globals)) delete (globalThis as Record<string, unknown>)[name]
      }
    },
    waitForSelector: async () => null,
    frames: () => [mainFrame],
    mainFrame: () => mainFrame,
    on: () => page,
    off: () => page,
  }
  return {
    page: page as unknown as Page,
    post: (origin: string, data: unknown) => {
      for (const listener of listeners) listener({ origin, data })
    },
  }
}

describe("funcaptcha solver", () => {
  const saved = { url: process.env.VISION_URL, model: process.env.VISION_MODEL }
  const restore = (name: "VISION_URL" | "VISION_MODEL", value: string | undefined) => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  beforeEach(() => {
    process.env.VISION_URL = "http://127.0.0.1:9/v1/chat/completions"
    process.env.VISION_MODEL = "test-model"
  })
  afterEach(() => {
    restore("VISION_URL", saved.url)
    restore("VISION_MODEL", saved.model)
  })

  test("only a visible Arkose frame counts as a challenge", async () => {
    expect(await hasFunCaptchaWidget(arkosePage({ width: 0, height: 0 }).page, 50)).toBe(false)
    expect(await hasFunCaptchaWidget(arkosePage({ width: 300, height: 300, visibility: "hidden" }).page, 50)).toBe(
      false,
    )
    expect(await hasFunCaptchaWidget(arkosePage({ width: 300, height: 300 }).page, 50)).toBe(true)
  })

  test("does not take the session token in the page for a result", async () => {
    const { page } = arkosePage({ width: 300, height: 300 })
    expect(await hasFunCaptchaWidget(page, 50)).toBe(true)
    const started = Date.now()
    expect(await solveFunCaptcha(page, 300)).toBe(false)
    expect(Date.now() - started).toBeLessThan(1500)
  })

  test("keeps a completion posted between detection and the solver", async () => {
    const { page, post } = arkosePage({ width: 300, height: 300 })
    expect(await hasFunCaptchaWidget(page, 50)).toBe(true)
    post(ARKOSE_ORIGIN, COMPLETED)
    expect(await solveFunCaptcha(page, 1000)).toBe(true)
  })

  test("ignores messages from other origins and messages without a session", async () => {
    const { page, post } = arkosePage({ width: 300, height: 300 })
    expect(await hasFunCaptchaWidget(page, 50)).toBe(true)
    post("https://example.com", COMPLETED)
    post(ARKOSE_ORIGIN, JSON.stringify({ eventId: "challenge-complete", payload: {} }))
    expect(await solveFunCaptcha(page, 300)).toBe(false)
  })

  test("does not carry a result over to the next challenge on a kept page", async () => {
    const { page, post } = arkosePage({ width: 300, height: 300 })
    expect(await hasFunCaptchaWidget(page, 50)).toBe(true)
    post(ARKOSE_ORIGIN, COMPLETED)
    expect(await solveFunCaptcha(page, 1000)).toBe(true)

    expect(await hasFunCaptchaWidget(page, 50)).toBe(true)
    expect(await solveFunCaptcha(page, 300)).toBe(false)
  })

  test("is skipped without a vision model", async () => {
    delete process.env.VISION_URL
    const untouched = new Proxy({} as Page, {
      get: (_, name) => (name === "content" ? async () => ARKOSE_SHELL : undefined),
    })
    expect(await solveFunCaptcha(untouched, 1000)).toBe(false)
    expect(await solvePageCaptchas(untouched, 1000)).toEqual({ attempted: [], solved: [] })
  })
})
