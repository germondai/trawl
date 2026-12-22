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
import { notePointer, pointerAt } from "../src/utils/pointer"
import { withFetch } from "./helpers/fetch"

const ARKOSE_SHELL = '<form id="signup"><script src="https://client-api.arkoselabs.com/v2/KEY/api.js"></script></form>'
const ARKOSE_ORIGIN = "https://client-api.arkoselabs.com"
const COMPLETED = JSON.stringify({ eventId: "challenge-complete", payload: { sessionToken: "123.456|r=eu-west-1" } })

describe("funcaptcha detection", () => {
  test.each([
    '<script src="https://notarkoselabs.com/api.js"></script>',
    '<script src="https://arkoselabs.com.example.test/api.js"></script>',
    '<script src="https://assets.example.test/js/arkoselabs.com-helper.js"></script>',
    '<iframe src="https://example.test/?next=https://funcaptcha.com"></iframe>',
    '<iframe src="https://funcaptcha.com@example.test/widget"></iframe>',
  ])("ignores provider text outside the hostname: %s", (html) => {
    expect(hasFunCaptcha(html)).toBe(false)
  })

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

type MessageListener = (event: { origin: string; data: unknown; source?: unknown }) => void

// A host page with one Arkose frame. Page functions run against stand-ins for the browser globals.
function arkosePage(frame: { width: number; height: number; visibility?: string; src?: string }) {
  const listeners: MessageListener[] = []
  const host: Record<string, unknown> = {
    addEventListener: (type: string, listener: MessageListener) => {
      if (type === "message") listeners.push(listener)
    },
  }
  let iframe = {
    src: frame.src ?? `${ARKOSE_ORIGIN}/KEY/index.html`,
    contentWindow: {},
    getBoundingClientRect: () => ({
      width: frame.width,
      height: frame.height,
      right: frame.width,
      bottom: frame.height,
    }),
    checkVisibility: () => true,
    addEventListener: () => {},
  }
  // The legacy embed fills the token field with the session token as soon as it loads.
  const tokenField = { value: "123.456|r=eu-west-1|meta=3|pk=KEY|surl=https://client-api.arkoselabs.com" }
  const globals = {
    window: host,
    document: {
      baseURI: "https://example.test/signup",
      querySelectorAll: (selector: string) => (selector.includes("fc-token") ? [tokenField] : [iframe]),
    },
    getComputedStyle: () => ({ visibility: frame.visibility ?? "visible" }),
  }
  const mainFrame = { url: () => "https://example.test/signup" }
  const events = new Map<string, Set<() => void>>()
  const inPage = <T>(run: () => T): T => {
    const saved = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
    Object.assign(globalThis, globals)
    try {
      return run()
    } finally {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else delete (globalThis as Record<string, unknown>)[name]
      }
    }
  }
  const page = {
    evaluate: async (run: (arg: unknown) => unknown, arg?: unknown) => {
      return inPage(() => run(arg))
    },
    waitForSelector: async () => null,
    frames: () => [mainFrame],
    mainFrame: () => mainFrame,
    on: (name: string, listener: () => void) => {
      if (!events.has(name)) events.set(name, new Set())
      events.get(name)!.add(listener)
      return page
    },
    off: (name: string, listener: () => void) => {
      events.get(name)?.delete(listener)
      return page
    },
  }
  return {
    page: page as unknown as Page,
    replaceFrame: () => {
      iframe = { ...iframe, contentWindow: {} }
    },
    navigateFrame: () => {
      for (const listener of events.get("framenavigated") ?? []) listener()
    },
    post: (origin: string, data: unknown, source = iframe.contentWindow) => {
      inPage(() => {
        for (const listener of listeners) listener({ origin, data, source })
      })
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

  test("rejects a visible frame on a lookalike host", async () => {
    const { page } = arkosePage({ width: 300, height: 300, src: "https://arkoselabs.com.example.test/widget" })
    expect(await hasFunCaptchaWidget(page, 30)).toBe(false)
  })

  test("ignores completion from another provider frame", async () => {
    const { page, post } = arkosePage({ width: 300, height: 300 })
    expect(await hasFunCaptchaWidget(page, 50)).toBe(true)
    post(ARKOSE_ORIGIN, COMPLETED, {})
    expect(await solveFunCaptcha(page, 80)).toBe(false)
  })

  test("does not reuse a completion in a second direct call", async () => {
    const { page, post } = arkosePage({ width: 300, height: 300 })
    expect(await hasFunCaptchaWidget(page, 50)).toBe(true)
    post(ARKOSE_ORIGIN, COMPLETED)
    expect(await solveFunCaptcha(page, 200)).toBe(true)
    expect(await solveFunCaptcha(page, 80)).toBe(false)
  })

  test("does not credit a retained completion to a replacement frame", async () => {
    const { page, post, replaceFrame } = arkosePage({ width: 300, height: 300 })
    expect(await hasFunCaptchaWidget(page, 50)).toBe(true)
    post(ARKOSE_ORIGIN, COMPLETED)
    replaceFrame()
    expect(await solveFunCaptcha(page, 80)).toBe(false)
  })

  test("invalidates a completion when navigation commits during discovery", async () => {
    const { page, post, navigateFrame } = arkosePage({ width: 300, height: 300 })
    let pending = true
    page.evaluate = new Proxy(page.evaluate, {
      async apply(target, receiver, args) {
        const result = await Reflect.apply(target, receiver, args)
        if (pending && args[1] && typeof args[1] === "object" && "consumeCompletion" in args[1]) {
          pending = false
          post(ARKOSE_ORIGIN, COMPLETED)
          navigateFrame()
        }
        return result
      },
    })
    expect(await hasFunCaptchaWidget(page, 100)).toBe(true)
    expect(await solveFunCaptcha(page, 80)).toBe(false)
  })

  test("navigation after the final submission is not a confirmed pass", async () => {
    const { page } = arkosePage({ width: 300, height: 300 })
    const previousFetch = globalThis.fetch
    const previousNow = Date.now
    let navigate: ((frame: unknown) => void) | undefined
    let submitted = 0
    let modelCalls = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const control = {
      count: async () => 1,
      click: async () => {
        submitted++
        timer = setTimeout(() => {
          Date.now = () => previousNow() + 20_000
          navigate?.(page.mainFrame())
        }, 0)
      },
    }
    const game = {
      url: () => `${ARKOSE_ORIGIN}/game-core/index.html`,
      frameElement: async () => ({
        boundingBox: async () => ({ x: 0, y: 0, width: 300, height: 300 }),
        dispose: async () => {},
      }),
      evaluate: async (_run: unknown, arg: unknown) => {
        if (typeof arg === "number" || (arg && typeof arg === "object" && "total" in arg))
          return "data:image/jpeg;base64,AA=="
        return { kind: "round", instruction: "Fixture (1/1)", caption: "Fixture", current: 1, total: 2, key: "fixture" }
      },
      locator: () => ({ first: () => control }),
    }
    page.frames = (() => [page.mainFrame(), game]) as Page["frames"]
    page.on = ((_event: string, listener: (frame: unknown) => void) => {
      navigate = listener
      return page
    }) as Page["on"]
    try {
      globalThis.fetch = (async () => {
        modelCalls++
        return Response.json({ choices: [{ message: { content: '{"type":"grid","tiles":[1]}' } }] })
      }) as unknown as typeof fetch
      expect(await solveFunCaptcha(page, 7000)).toBe(false)
      expect(modelCalls).toBe(1)
      expect(submitted).toBe(1)
    } finally {
      clearTimeout(timer)
      globalThis.fetch = previousFetch
      Date.now = previousNow
    }
  })

  test("the dispatcher invalidates cached pointer state for its adapter", async () => {
    const { page } = arkosePage({ width: 300, height: 300 })
    notePointer(page, { x: 10, y: 20 })
    const result = await solvePageCaptchas(page, 80, undefined, undefined, undefined, 0, ["funcaptcha"])
    expect(result.attempted).toEqual(["funcaptcha"])
    expect(pointerAt(page)).toBeUndefined()
  })

  test("does not read a hidden game frame left by another widget", async () => {
    const { page } = arkosePage({ width: 300, height: 300 })
    let reads = 0
    let disposed = 0
    const hidden = {
      url: () => `${ARKOSE_ORIGIN}/game-core/index.html`,
      frameElement: async () => ({
        boundingBox: async () => null,
        dispose: async () => {
          disposed++
        },
      }),
      evaluate: async () => {
        reads++
        return { kind: "other" }
      },
    }
    page.frames = (() => [page.mainFrame(), hidden]) as Page["frames"]
    expect(await solveFunCaptcha(page, 80)).toBe(false)
    expect(reads).toBe(0)
    expect(disposed).toBeGreaterThan(0)
  })

  for (const operation of ["detect", "handle"] as const) {
    for (const end of ["cancel", "deadline"] as const) {
      test(`${operation} bounds a pending browser read on ${end}`, async () => {
        let finish!: () => void
        let reads = 0
        const listeners = new Set<unknown>()
        const pending = new Promise<void>((resolve) => {
          finish = resolve
        })
        const page = {
          evaluate: () => {
            reads++
            return pending
          },
          waitForSelector: () => pending,
          on: (_name: string, listener: unknown) => listeners.add(listener),
          off: (_name: string, listener: unknown) => listeners.delete(listener),
        } as unknown as Page
        const controller = new AbortController()
        const result =
          operation === "detect"
            ? hasFunCaptchaWidget(page, 80, controller.signal)
            : solveFunCaptcha(page, 80, controller.signal)
        if (end === "cancel") controller.abort()
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          expect(
            await Promise.race([
              result,
              new Promise<string>((resolve) => {
                timer = setTimeout(() => resolve("still pending"), 250)
              }),
            ]),
          ).toBe(false)
          expect(listeners.size).toBe(0)
        } finally {
          clearTimeout(timer)
          const before = reads
          finish()
          await result
          await Bun.sleep(0)
          expect(reads).toBe(before)
        }
      })
    }
  }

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

  test("an explicitly awaited disabled adapter leaves the page untouched", async () => {
    delete process.env.VISION_URL
    const touched: string[] = []
    const page = {
      evaluate: async () => {
        touched.push("evaluate")
      },
      frames: () => {
        touched.push("frames")
        return []
      },
    } as unknown as Page
    expect(await solvePageCaptchas(page, 1000, undefined, undefined, undefined, 0, ["funcaptcha"])).toEqual({
      attempted: [],
      solved: [],
    })
    expect(touched).toEqual([])
  })
})
