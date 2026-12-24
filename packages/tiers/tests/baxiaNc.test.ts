import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { Page } from "patchright"
import { hasBaxiaNcMarkup, hasBaxiaNcWidget, planNcDrag, solveBaxiaNc } from "../src/solvers/baxiaNc"
import { persistentBrowserWall } from "../src/utils/browserWall"
import { detectChallengeType, hasBaxiaPunish, needsJs } from "../src/utils/detect"

const FAST = { appearMs: 300, resultMs: 400, retryMs: 400 }
const KNOB = { x: 100, y: 200, width: 40, height: 40 }
const TRACK = { x: 100, y: 200, width: 300, height: 40 }

describe("Baxia NC detection", () => {
  test("recognises the punish page and the NC script", () => {
    expect(hasBaxiaNcMarkup('<iframe src="https://x.test/_____tmd_____/punish?x5secdata=a"></iframe>')).toBe(true)
    expect(hasBaxiaNcMarkup('<script src="https://g.alicdn.com/AWSC/nc/1.97.2/nc.js"></script>')).toBe(true)
    expect(hasBaxiaNcMarkup('<span id="nc_1_n1z" class="btn_slide"></span>')).toBe(true)
    expect(hasBaxiaNcMarkup('<script src="https://cf.aliyun.com/nocaptcha/initialize.jsonp?a=x"></script>')).toBe(true)
  })

  test("ignores unrelated pages and look-alike ids", () => {
    expect(hasBaxiaNcMarkup("<html><body>hello</body></html>")).toBe(false)
    expect(hasBaxiaNcMarkup('<div id="nc_1_n1zz"></div>')).toBe(false)
    expect(hasBaxiaNcMarkup('<script src="https://example.test/nc.js"></script>')).toBe(false)
  })
})

describe("NC drag plan", () => {
  test("the knob's centre travels the track minus the knob and the drag overshoots then settles", () => {
    for (let i = 0; i < 50; i++) {
      const plan = planNcDrag(KNOB, TRACK)
      expect(plan.press).toEqual({ x: 120, y: 220 })
      expect(plan.release.x).toBeCloseTo(120 + 260, 5)
      expect(plan.overshoot.x).toBeGreaterThan(plan.release.x)
      expect(plan.overshoot.x).toBeLessThanOrEqual(120 + 260 * 1.12 + 1e-9)
      expect(plan.start.x).toBeLessThan(plan.press.x)
      expect(plan.start.y).toBeGreaterThan(plan.press.y)
      expect(plan.pauses.hover).toBeGreaterThanOrEqual(80)
      expect(plan.pauses.held).toBeLessThanOrEqual(200)
    }
  })

  test("is deterministic for a given random source and never has a zero-length span", () => {
    const fixed = () => 0.5
    expect(planNcDrag(KNOB, TRACK, fixed)).toEqual(planNcDrag(KNOB, TRACK, fixed))
    const degenerate = planNcDrag({ ...KNOB, width: 50 }, { ...TRACK, width: 40 }, fixed)
    expect(degenerate.release.x).toBeGreaterThan(degenerate.press.x)
  })
})

interface FakeOptions {
  // Which drag (1-based) makes the server issue a clearance cookie; none when undefined.
  passOnDrag?: number
  existingCookie?: string
  hasWidget?: boolean
  hasRetry?: boolean
  knobHomesOnRetry?: boolean
  navigateOnMove?: number
  navigateMidDrag?: boolean
  navigateOnRelease?: boolean
}

function fakePage(options: FakeOptions = {}) {
  const { hasWidget = true, hasRetry = true, knobHomesOnRetry = true } = options
  const log: string[] = []
  const cookies: { name: string; value: string; domain: string; path: string }[] = options.existingCookie
    ? [{ name: "x5sec", value: options.existingCookie, domain: ".example.test", path: "/" }]
    : []
  let drags = 0
  let moves = 0
  const events = new EventEmitter()
  let knobX = KNOB.x
  const locator = (selector: string) => {
    const first = {
      boundingBox: async () => {
        if (!hasWidget) return null
        if (selector === "#nc_1_n1z") return { ...KNOB, x: knobX }
        if (selector === "#nc_1_n1t") return TRACK
        if (hasRetry && selector.includes("refresh")) return KNOB
        return null
      },
      isVisible: async () => hasRetry && selector.includes("refresh"),
      scrollIntoViewIfNeeded: async () => {},
      dispose: async () => {},
    }
    return { first: () => ({ ...first, elementHandle: async () => first }) }
  }
  const frame = { locator }
  let retryPress = false
  const page = {
    on: events.on.bind(events),
    off: events.off.bind(events),
    mainFrame: () => frame,
    frames: () => [frame],
    context: () => ({ cookies: async () => cookies }),
    isClosed: () => false,
    mouse: {
      move: async (x: number, y: number) => {
        log.push(`move ${Math.round(x)},${Math.round(y)}`)
        retryPress = x === 120 && y === 220 && knobX !== KNOB.x
        if (++moves === options.navigateOnMove) events.emit("framenavigated", frame)
        if (options.navigateMidDrag && log.includes("down")) events.emit("framenavigated", frame)
      },
      down: async () => void log.push("down"),
      up: async () => {
        log.push("up")
        if (retryPress) {
          log.push("retry")
          if (knobHomesOnRetry) knobX = KNOB.x
          retryPress = false
          return
        }
        drags++
        knobX = KNOB.x + 260
        if (options.passOnDrag === drags) {
          cookies.push({ name: "x5sec", value: `issued-${drags}`, domain: ".example.test", path: "/" })
        }
        if (options.navigateOnRelease) events.emit("framenavigated", frame)
      },
    },
  }
  return { page: page as unknown as Page, log, drags: () => drags, events }
}

describe("solveBaxiaNc", () => {
  test("stops before pressing when the first move navigates to another document", async () => {
    const fake = fakePage({ navigateOnMove: 1 })
    expect(await solveBaxiaNc(fake.page, 5000, undefined, FAST)).toBe(false)
    expect(fake.log).toHaveLength(1)
    expect(fake.drags()).toBe(0)
    expect(fake.events.listenerCount("framenavigated")).toBe(0)
    expect(fake.events.listenerCount("framedetached")).toBe(0)
  })

  test("releases the mouse without continuing a drag after navigation", async () => {
    const fake = fakePage({ navigateMidDrag: true })
    expect(await solveBaxiaNc(fake.page, 5000, undefined, FAST)).toBe(false)
    expect(fake.log.filter((entry) => entry === "down")).toHaveLength(1)
    expect(fake.log.slice(fake.log.indexOf("down") + 1).filter((entry) => entry.startsWith("move "))).toHaveLength(1)
    expect(fake.log.at(-1)).toBe("up")
    expect(fake.log).not.toContain("retry")
  })

  test("accepts a fresh cookie when a completed drag navigates immediately", async () => {
    const fake = fakePage({ passOnDrag: 1, navigateOnRelease: true })
    expect(await solveBaxiaNc(fake.page, 5000, undefined, FAST)).toBe(true)
    expect(fake.drags()).toBe(1)
    expect(fake.events.listenerCount("framenavigated")).toBe(0)
  })

  test("releases the mouse and removes listeners when cancelled during a drag", async () => {
    const controller = new AbortController()
    const fake = fakePage()
    const down = fake.page.mouse.down.bind(fake.page.mouse)
    fake.page.mouse.down = async () => {
      await down()
      controller.abort()
    }
    expect(await solveBaxiaNc(fake.page, 5000, controller.signal, FAST)).toBe(false)
    expect(fake.log.at(-1)).toBe("up")
    expect(fake.log.at(-2)).toBe("down")
    expect(fake.events.listenerCount("framenavigated")).toBe(0)
    expect(fake.events.listenerCount("framedetached")).toBe(0)
  })

  test("passes when the first slide issues a new x5sec", async () => {
    const fake = fakePage({ passOnDrag: 1 })
    expect(await solveBaxiaNc(fake.page, 5000, undefined, FAST)).toBe(true)
    expect(fake.drags()).toBe(1)
    // Pointer goes down on the knob and comes back up once, with the long moves in between.
    expect(fake.log.filter((entry) => entry === "down")).toHaveLength(1)
    expect(fake.log.at(-1)).toBe("up")
    expect(fake.log.some((entry) => entry.startsWith("move 380,"))).toBe(true)
  })

  test("uses the widget's own retry after a rejected slide and passes on the next", async () => {
    const fake = fakePage({ passOnDrag: 2 })
    expect(await solveBaxiaNc(fake.page, 30_000, undefined, FAST)).toBe(true)
    expect(fake.drags()).toBe(2)
    expect(fake.log).toContain("retry")
  }, 30_000)

  test("a clearance cookie that was already present does not count as passing", async () => {
    const fake = fakePage({ existingCookie: "old", hasRetry: false })
    expect(await solveBaxiaNc(fake.page, 30_000, undefined, FAST)).toBe(false)
    expect(fake.drags()).toBe(1)
  }, 30_000)

  test("gives up after three rejected slides", async () => {
    const fake = fakePage({})
    expect(await solveBaxiaNc(fake.page, 30_000, undefined, FAST)).toBe(false)
    expect(fake.drags()).toBe(3)
  }, 30_000)

  test("stops when the retry control is missing or the knob never returns", async () => {
    const noRetry = fakePage({ hasRetry: false })
    expect(await solveBaxiaNc(noRetry.page, 30_000, undefined, FAST)).toBe(false)
    expect(noRetry.drags()).toBe(1)
    const stuck = fakePage({ knobHomesOnRetry: false })
    expect(await solveBaxiaNc(stuck.page, 30_000, undefined, FAST)).toBe(false)
    expect(stuck.drags()).toBe(1)
  }, 30_000)

  test("does nothing when the page has no NC widget", async () => {
    const fake = fakePage({ hasWidget: false })
    expect(await hasBaxiaNcWidget(fake.page, 100)).toBe(false)
    expect(await solveBaxiaNc(fake.page, 1000, undefined, FAST)).toBe(false)
    expect(fake.log).toEqual([])
  })

  test("respects an aborted signal and a zero budget", async () => {
    const aborted = fakePage({ passOnDrag: 1 })
    expect(await solveBaxiaNc(aborted.page, 5000, AbortSignal.abort(), FAST)).toBe(false)
    expect(aborted.log).toEqual([])
    const none = fakePage({ passOnDrag: 1 })
    expect(await solveBaxiaNc(none.page, 0, undefined, FAST)).toBe(false)
    expect(none.log).toEqual([])
  })
})

describe("Baxia punish detection", () => {
  const stub =
    '<script>localStorage.x5referer = window.location.href; var jump = "/_____tmd_____/page/login_jump?x";</script>'

  test("a bxpunish response with the stub's markers is a challenge, not a page", () => {
    expect(hasBaxiaPunish(stub, { bxpunish: "1" })).toBe(true)
    expect(hasBaxiaPunish(stub, { BxPunish: "1" })).toBe(true)
    expect(detectChallengeType(stub, { bxpunish: "1" }, 200)).toBe("baxia")
    expect(needsJs(stub, { bxpunish: "1" })).toBe(true)
  })

  test("the header alone, or a page that only mentions the path, is not enough", () => {
    expect(hasBaxiaPunish("<html>ordinary page</html>", { bxpunish: "1" })).toBe(false)
    expect(hasBaxiaPunish(stub, {})).toBe(false)
    expect(hasBaxiaPunish(`${"x".repeat(25_000)}/_____tmd_____/punish?x5secdata=a`, {})).toBe(false)
    expect(detectChallengeType("<html>ordinary page</html>", {}, 200)).toBe("none")
  })

  test("a short stub that carries the punish link is recognised without the header", () => {
    expect(hasBaxiaPunish('<a href="https://x.test/_____tmd_____/punish?x5secdata=abc&x5step=1">go</a>', {})).toBe(true)
  })
})

describe("Baxia in browser tiers", () => {
  const stub =
    '<script>localStorage.x5referer = window.location.href; var jump = "/_____tmd_____/page/login_jump?x";</script>'

  test("a punish stub that is still on screen is a persistent wall", () => {
    expect(persistentBrowserWall(stub, "https://s.1688.com/x", { bxpunish: "1" }, 302, "baxia")).toEqual({
      reason: "baxia-persistent",
    })
    expect(
      persistentBrowserWall("<html></html>", "https://x.test/_____tmd_____/punish?x5secdata=a", {}, 200, "baxia"),
    ).toEqual({ reason: "baxia-persistent" })
  })

  test("the real page after a passed slide is not a wall, even if its scripts mention x5sec", () => {
    const page = `<html><body>${"content ".repeat(4000)} x5secdata x5referer</body></html>`
    expect(persistentBrowserWall(page, "https://s.1688.com/x", { bxpunish: "1" }, 200, "baxia")).toBeUndefined()
  })
})

describe("Baxia punish detection, header branch", () => {
  test("only the stub's own path counts next to the header, not words real pages may use", () => {
    expect(hasBaxiaPunish("<script>var x5referer = 1; var x5secdata = 2</script>", { bxpunish: "1" })).toBe(false)
    expect(hasBaxiaPunish('<a href="/_____tmd_____/page/login_jump?x">go</a>', { bxpunish: "1" })).toBe(true)
  })
})

describe("Baxia stub after a passed slide", () => {
  const stub = "<script>var jump = localStorage.x5referer; if (!jump) window.history.go(-2); /_____tmd_____/</script>"
  const url = "https://chat.qwen.ai//api/v2/chat/completions/_____tmd_____/punish?x5secdata=a&x5step=1"

  test("a solved NC is not reported as a wall even if the page stays on the stub", () => {
    expect(persistentBrowserWall(stub, url, { bxpunish: "1" }, 200, "baxia", ["baxia-nc"])).toBeUndefined()
    expect(persistentBrowserWall(stub, url, { bxpunish: "1" }, 200, "baxia", ["turnstile", "baxia-nc"])).toBeUndefined()
  })

  test("without a solved NC the same stub is still a wall", () => {
    expect(persistentBrowserWall(stub, url, { bxpunish: "1" }, 200, "baxia", [])).toEqual({
      reason: "baxia-persistent",
    })
    expect(persistentBrowserWall(stub, url, { bxpunish: "1" }, 200, "baxia", ["turnstile"])).toEqual({
      reason: "baxia-persistent",
    })
  })
})
