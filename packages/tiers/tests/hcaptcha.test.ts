import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Page } from "patchright"
import { solveHcaptcha } from "../src/solvers/hcaptcha"

const realFetch = globalThis.fetch
const savedEnv = { VISION_URL: process.env.VISION_URL, VISION_MODEL: process.env.VISION_MODEL }

beforeEach(() => {
  delete process.env.VISION_URL
  delete process.env.VISION_MODEL
})

afterEach(() => {
  globalThis.fetch = realFetch
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

function fixture(autoPass: boolean) {
  const frames: string[] = []
  const clicks: string[] = []
  const page = {
    waitForSelector: async () => ({}),
    frameLocator(selector: string) {
      frames.push(selector)
      return {
        first() {
          return this
        },
        locator(control: string) {
          return {
            scrollIntoViewIfNeeded: async () => {},
            click: async () => {
              clicks.push(control)
            },
            isVisible: async () => autoPass && control === '[aria-checked="true"]',
            waitFor: async () => {
              if (autoPass && control === '[aria-checked="true"]') return
              throw new Error("This fixture has no audio challenge")
            },
          }
        },
      }
    },
  } as unknown as Page
  return { page, frames, clicks }
}

test("hCaptcha keeps the checkbox auto-pass path", async () => {
  const { page, frames, clicks } = fixture(true)
  const started = Date.now()
  expect(await solveHcaptcha(page, 4000)).toBe(true)
  // Only the human pause before the press (capped at a quarter of the budget), nothing after.
  expect(Date.now() - started).toBeLessThan(1500)
  expect(clicks).toEqual(["#checkbox"])
  expect(frames).toHaveLength(1)
})

test("hCaptcha looks for audio in the challenge iframe, not the checkbox iframe", async () => {
  const { page, frames } = fixture(false)
  expect(await solveHcaptcha(page, 10000)).toBe(false)
  expect(frames).toHaveLength(2)
  expect(frames[0]).toContain(':not([src*="frame=challenge"])')
  expect(frames[1]).toBe('iframe[src*="hcaptcha.com"][src*="frame=challenge"]')
})

// A challenge window at (100, 50) sized 500x600 on the page. The checkbox turns checked
// once the answer is submitted.
function visionFixture({
  answerTaken = true,
  grid = false,
  renderedCanvas,
}: {
  answerTaken?: boolean
  grid?: boolean
  renderedCanvas?: Buffer | (() => Buffer)
} = {}) {
  const clicks: string[] = []
  const mouse: string[] = []
  let submitted = false
  const screenshots: string[] = []
  const control = (name: string) => ({
    scrollIntoViewIfNeeded: async () => {},
    first() {
      return this
    },
    click: async () => {
      clicks.push(name)
      if (name === ".button-submit") submitted = true
    },
    waitFor: async () => {
      if (name === "canvas, .task-image") return
      if (name === '[aria-checked="true"]' && submitted) return
      throw new Error(`${name} is not visible`)
    },
    isVisible: async () => name === '[aria-checked="true"]' && submitted,
    textContent: async () => "Please click on the TWO points where the line breaks",
    // On the last page; once an answer is in, the submit button is no longer a Skip.
    evaluate: async () => name !== ".button-submit" || !answerTaken,
    count: async () => (grid && name === ".task-image" ? 9 : 0),
    nth: (index: number) => ({
      scrollIntoViewIfNeeded: async () => {},
      boundingBox: async () =>
        name === "canvas"
          ? { x: 180, y: 150, width: 300, height: 200 }
          : { x: 100 + index * 10, y: 200, width: 10, height: 10 },
    }),
    evaluateAll: async (_fn?: unknown, args?: unknown) => {
      if (name === ".task-image .image") return "loaded-grid"
      if (name === "canvas" && renderedCanvas) {
        if (args === undefined) return 0
        // Protected canvas APIs return blank readback, not the visible puzzle.
        return {
          width: 37,
          height: 25,
          data: Buffer.alloc(37 * 25 * 4).toString("base64"),
          rect: { left: 80, top: 100, width: 300, height: 200 },
          frameWidth: 500,
        }
      }
      return undefined
    },
    screenshot: async () => Buffer.from(name),
  })
  const page = {
    screenshot: async (options?: { type?: string }) => {
      screenshots.push(options?.type ?? "png")
      if (options?.type === "png" && renderedCanvas)
        return typeof renderedCanvas === "function" ? renderedCanvas() : renderedCanvas
      return Buffer.from([0xff, 0xd8, 0xff])
    },
    waitForSelector: async () => ({}),
    frameLocator() {
      return {
        first() {
          return this
        },
        locator: control,
      }
    },
    locator() {
      return {
        first() {
          return this
        },
        screenshot: async () => Buffer.from([0xff, 0xd8, 0xff]),
        boundingBox: async () => ({ x: 100, y: 50, width: 500, height: 600 }),
      }
    },
    mouse: {
      click: async (x: number, y: number) => {
        mouse.push(`click ${x},${y}`)
      },
      move: async (x: number, y: number) => {
        mouse.push(`move ${x},${y}`)
      },
      down: async () => {
        mouse.push("down")
      },
      up: async () => {
        mouse.push("up")
      },
    },
  } as unknown as Page
  return { page, clicks, mouse, screenshots }
}

function visionReply(answer: object) {
  process.env.VISION_URL = "http://vision.test/v1/chat/completions"
  process.env.VISION_MODEL = "qwen-vl"
  const prompts: string[] = []
  const images: number[] = []
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const content: { type: string; text?: string }[] = JSON.parse(String(init?.body)).messages[1].content
    prompts.push(content.find((part) => part.type === "text")?.text ?? "")
    images.push(content.filter((part) => part.type === "image_url").length)
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }))
  }) as typeof fetch
  return Object.assign(prompts, { images })
}

test("hCaptcha clicks the vision model's points on the challenge window and submits", async () => {
  const prompts = visionReply({
    type: "click",
    points: [
      { x: 200, y: 500 },
      { x: 800, y: 250 },
    ],
  })
  const { page, clicks, mouse } = visionFixture()

  expect(await solveHcaptcha(page, 20_000)).toBe(true)

  // Each press is a held down/up whose last move lands within 2px of the target.
  const downs = mouse.flatMap((event, index) => (event === "down" ? [index] : []))
  expect(downs).toHaveLength(2)
  for (const [press, index] of downs.entries()) {
    expect(mouse[index + 1]).toBe("up")
    const [x, y] = mouse[index - 1].slice(5).split(",").map(Number)
    const [ex, ey] = [
      [200, 350],
      [500, 200],
    ][press]
    expect(Math.hypot(x - ex, y - ey)).toBeLessThanOrEqual(2)
  }
  // The pointer looks the puzzle over and travels to each point; it never jumps onto one.
  expect(downs[0]).toBeGreaterThan(10)
  expect(downs[1] - downs[0]).toBeGreaterThan(5)
  expect(clicks).toEqual(["#checkbox", ".button-submit"])
  expect(prompts[0]).toContain("Please click on the TWO points where the line breaks")
}, 15_000)

test("hCaptcha drags each piece the vision model names", async () => {
  visionReply({ type: "drag", moves: [{ from: { x: 100, y: 900 }, to: { x: 600, y: 300 } }] })
  const { page, mouse } = visionFixture()

  expect(await solveHcaptcha(page, 20_000)).toBe(true)

  // Reaches the piece along a path and grabs it exactly, then carries it along another path and
  // drops it exactly on its place.
  const down = mouse.indexOf("down")
  const up = mouse.indexOf("up")
  expect(mouse.filter((event) => event === "down")).toHaveLength(1)
  expect(down).toBeGreaterThan(5)
  expect(mouse[down - 1]).toBe("move 150,590")
  expect(up - down).toBeGreaterThan(5)
  expect(mouse[up - 1]).toBe("move 400,230")
}, 15_000)

test("hCaptcha asks for another puzzle when the widget does not take the clicks, never pressing Skip", async () => {
  visionReply({ type: "click", points: [{ x: 200, y: 500 }] })
  const { page, clicks, mouse } = visionFixture({ answerTaken: false })

  expect(await solveHcaptcha(page, 12_000)).toBe(false)

  // Per puzzle: the point once (re-clicking would toggle it off), never the submit button,
  // then a refresh.
  const refreshes = clicks.filter((control) => control === ".refresh.button").length
  expect(refreshes).toBeGreaterThanOrEqual(1)
  expect(mouse.filter((event) => event === "down")).toHaveLength(refreshes)
  expect(clicks).not.toContain(".button-submit")
}, 20_000)

test("hCaptcha scrolls an offscreen checkbox into view before physical input", async () => {
  const events: string[] = []
  let scrolled = false
  const checkbox = {
    scrollIntoViewIfNeeded: async () => {
      scrolled = true
      events.push("scroll")
    },
    boundingBox: async () => ({ x: 10, y: scrolled ? 10 : 2000, width: 30, height: 30 }),
  }
  let checked = false
  const widget = {
    locator: (selector: string) =>
      selector === "#checkbox"
        ? checkbox
        : {
            waitFor: async () => {
              if (!checked) throw new Error("not checked")
            },
          },
  }
  const page = {
    waitForSelector: async () => ({}),
    evaluate: async () => 10_000,
    frameLocator: () => ({ first: () => widget }),
    mouse: {
      move: async (_x: number, y: number) => {
        checked = y < 100
        events.push("move")
      },
      down: async () => {},
      up: async () => {},
    },
  } as unknown as Page
  expect(await solveHcaptcha(page, 4000)).toBeTrue()
  expect(events[0]).toBe("scroll")
})

test("hCaptcha releases the mouse when cancelled during a press", async () => {
  const controller = new AbortController()
  let released = false
  const page = {
    waitForSelector: async () => ({}),
    evaluate: async () => 10_000,
    frameLocator: () => ({
      first: () => ({
        locator: () => ({
          scrollIntoViewIfNeeded: async () => {},
          boundingBox: async () => ({ x: 10, y: 10, width: 30, height: 30 }),
        }),
      }),
    }),
    mouse: {
      move: async () => {},
      down: async () => controller.abort(),
      up: async () => {
        released = true
      },
    },
  } as unknown as Page
  expect(await solveHcaptcha(page, 4000, controller.signal)).toBeFalse()
  expect(released).toBeTrue()
})

test("hCaptcha never submits grid clicks that the widget did not register", async () => {
  visionReply({ type: "grid", tiles: [1, 3] })
  const { page, clicks, mouse } = visionFixture({ grid: true, answerTaken: false })
  expect(await solveHcaptcha(page, 12_000)).toBeFalse()
  expect(mouse.filter((event) => event === "down").length).toBeGreaterThanOrEqual(2)
  expect(clicks).toContain(".refresh.button")
  expect(clicks).not.toContain(".button-submit")
}, 20_000)

test("hCaptcha releases a dragged piece when cancelled", async () => {
  visionReply({ type: "drag", moves: [{ from: [100, 900], to: [600, 300] }] })
  const { page, mouse } = visionFixture()
  const controller = new AbortController()
  page.mouse.down = async () => {
    controller.abort()
  }
  expect(await solveHcaptcha(page, 20_000, controller.signal)).toBeFalse()
  expect(mouse.at(-1)).toBe("up")
}, 15_000)

async function puzzleImage(sprite?: { size: number; frame: number }) {
  const { PNG } = await import("pngjs")
  const image = new PNG({ width: 300, height: 200 })
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const at = (y * image.width + x) * 4
      const inSprite = sprite && x >= 40 && x < 40 + sprite.size && y >= 40 && y < 40 + sprite.size
      const shade = sprite ? 60 + ((sprite.frame * 70) % 180) : 0
      image.data.set(
        inSprite ? [shade, shade, 255 - shade, 255] : [(x * 3) % 256, (y * 5) % 256, (x + y) % 256, 255],
        at,
      )
    }
  }
  return PNG.sync.write(image)
}

test("hCaptcha uses stable rendered pixels when canvas readback is protected", async () => {
  const { images } = visionReply({ type: "click", points: [[460, 400]] })
  const { page, clicks, screenshots } = visionFixture({ renderedCanvas: await puzzleImage() })
  const reply = globalThis.fetch
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    expect(screenshots.filter((type) => type === "png").length).toBeGreaterThanOrEqual(2)
    return reply(...args)
  }) as unknown as typeof fetch
  expect(await solveHcaptcha(page, 12_000)).toBeTrue()
  expect(clicks).toContain(".button-submit")
  expect(images).toEqual([1])
}, 20_000)

test("hCaptcha reports visible and blank samples when canvas readiness times out", async () => {
  const { images } = visionReply({ type: "unsupported" })
  const { PNG } = await import("pngjs")
  const visible = await puzzleImage()
  const blank = PNG.sync.write(new PNG({ width: 300, height: 200 }))
  let samples = 0
  const { page } = visionFixture({ renderedCanvas: () => (samples++ % 2 ? blank : visible) })
  const log = console.log
  const messages: unknown[][] = []
  console.log = (...args) => messages.push(args)
  try {
    expect(await solveHcaptcha(page, 12_000)).toBeFalse()
    const report = messages.find(([message]) => message === "[hcaptcha] canvas readiness timed out")?.[1]
    expect(report).toMatchObject({ reason: "visible canvas did not settle", unavailableSamples: 0 })
    const counts = report as { visibleSamples: number; blankSamples: number }
    expect(counts.visibleSamples).toBeGreaterThan(0)
    expect(counts.blankSamples).toBeGreaterThan(0)
    expect(images).toEqual([])
  } finally {
    console.log = log
  }
}, 20_000)

for (const [name, size] of [
  ["a small sprite", 40],
  ["most of the puzzle", 160],
] as const) {
  test(`hCaptcha solves a canvas puzzle that keeps animating ${name}`, async () => {
    const frames = await Promise.all([0, 1, 2, 3].map((frame) => puzzleImage({ size, frame })))
    let shot = 0
    const prompts = visionReply({ type: "click", points: [[460, 400]] })
    const { page, clicks } = visionFixture({ renderedCanvas: () => frames[shot++ % frames.length] })
    expect(await solveHcaptcha(page, 25_000)).toBeTrue()
    expect(prompts).toHaveLength(1)
    expect(prompts.images).toEqual([3])
    expect(clicks).not.toContain(".refresh.button")
    expect(clicks).toContain(".button-submit")
  }, 30_000)
}

// An invisible widget: no checkbox, and the site resets it as soon as it has the token.
function invisibleFixture(tokenIssued: boolean, invisible = true) {
  const clicks: string[] = []
  let disconnected = 0
  let disposed = 0
  const page = {
    waitForSelector: async (selector: string) => {
      if (!selector.includes(":not(")) throw new Error("no challenge opened")
      return {}
    },
    locator: (selector: string) => ({
      first() {
        return this
      },
      getAttribute: async () =>
        `https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=${invisible ? "checkbox-invisible" : "checkbox"}`,
      evaluateAll: async () => (selector.includes("h-captcha-response") ? [""] : []),
    }),
    // The page-side watcher reports whether a token was written to the widget.
    evaluate: async () => tokenIssued,
    evaluateHandle: async () => ({
      evaluate: async (read: any) =>
        read({
          issued: () => tokenIssued,
          disconnect: () => {
            disconnected++
          },
        }),
      dispose: async () => {
        disposed++
      },
    }),
    frameLocator: () => ({
      first() {
        return this
      },
      locator: (control: string) => ({
        isVisible: async () => false,
        scrollIntoViewIfNeeded: async () => {},
        waitFor: async () => {
          throw new Error("The callback reset the checkbox; no challenge is open")
        },
        click: async () => {
          clicks.push(control)
        },
      }),
    }),
  } as unknown as Page
  return { page, clicks, observation: () => ({ disconnected, disposed }) }
}

test("hCaptcha never presses a checkbox on an invisible widget and sees a token the site cleared", async () => {
  const passed = invisibleFixture(true)
  expect(await solveHcaptcha(passed.page, 4000)).toBeTrue()
  expect(passed.clicks).toEqual([])

  const idle = invisibleFixture(false)
  expect(await solveHcaptcha(idle.page, 4000)).toBeFalse()
  expect(idle.clicks).toEqual([])
}, 15_000)

test("a visible checkbox reports an observed token even when its callback reset the widget", async () => {
  const { page, clicks } = invisibleFixture(true, false)
  expect(await solveHcaptcha(page, 10_000)).toBeTrue()
  expect(clicks).toEqual(["#checkbox"])
})

test.each([false, true])(
  "the token observer is released after an invisible widget finishes, issued=%s",
  async (issued) => {
    const { page, observation } = invisibleFixture(issued)
    expect(await solveHcaptcha(page, 4000)).toBe(issued)
    expect(observation()).toEqual({ disconnected: 1, disposed: 1 })
  },
)
