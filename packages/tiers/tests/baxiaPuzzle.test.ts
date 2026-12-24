import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { Page } from "patchright"
import { hasBaxiaNcWidget, solveBaxiaNc } from "../src/solvers/baxiaNc"
import { nextButtonTravel } from "../src/solvers/baxiaPuzzle"
import { matchBaxiaPiece } from "../src/solvers/baxiaPuzzleImage"

const FAST = { appearMs: 300, resultMs: 400, retryMs: 900 }
const HOLE = 120
const WIDTH = 320
const HEIGHT = 180
const SIZE = 50
const TOP = 46
const BUTTON = { x: 50, y: 237, width: 48, height: 34 }

function images() {
  let seed = 7
  const noise = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed % 200
  }
  const pixels: number[] = []
  for (let i = 0; i < WIDTH * HEIGHT; i++) pixels.push(noise(), noise(), noise(), 255)
  const piece: number[] = []
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = ((TOP + y) * WIDTH + HOLE + x) * 4
      const inside = x > 5 && x < 45 && y > 5 && y < 45
      piece.push(pixels[i], pixels[i + 1], pixels[i + 2], inside ? 255 : 0)
      if (inside) for (let c = 0; c < 3; c++) pixels[i + c] *= 0.4
    }
  }
  return {
    background: { width: WIDTH, height: HEIGHT, pixels },
    piece: { width: SIZE, height: SIZE, pixels: piece },
    top: TOP,
    scale: 1,
  }
}

interface Options {
  /** How far the piece moves per pixel the button moves. */
  ratio?: number
  passOnDrag?: number
  closeOnPass?: boolean
  /** The cookie lands this long after the drag, with a new picture already showing. */
  lateCookieMs?: number
  /** The first drag makes the widget reload its own frame, on this URL. */
  reloadTo?: string
  /** The page never reports where the piece is. */
  stalled?: boolean
}

function fakePage({ ratio = 1, passOnDrag, closeOnPass, lateCookieMs, reloadTo, stalled }: Options = {}) {
  const art = images()
  const events = new EventEmitter()
  const cookies: { name: string; value: string; domain: string; path: string }[] = []
  const released: number[] = []
  let held: number | undefined
  let offset = 0
  let picture = 1
  const frame = {
    isDetached: () => closeOnPass === true && cookies.length > 0,
    url: () => reloadTo ?? "https://example.test/_____tmd_____/punish?x5secdata=a",
    locator: (selector: string) => ({
      first: () => ({
        boundingBox: async () => (selector === "#puzzle-captcha-btn" ? BUTTON : null),
        getAttribute: async () => `picture-${picture}`,
      }),
    }),
    // The solver evaluates twice: once for the images, then repeatedly for the piece's offset.
    evaluate: async (fn: unknown) => (String(fn).includes("getImageData") ? { id: "p", ...art } : stalled ? 0 : offset),
  }
  let pointer = 0
  const page = {
    on: events.on.bind(events),
    off: events.off.bind(events),
    mainFrame: () => ({}),
    frames: () => [frame],
    context: () => ({ cookies: async () => cookies }),
    isClosed: () => false,
    mouse: {
      move: async (x: number) => {
        pointer = x
        if (held !== undefined) offset = Math.max(0, (x - held) * ratio)
      },
      down: async () => {
        held = pointer
      },
      up: async () => {
        held = undefined
        released.push(offset)
        if (released.length === passOnDrag) {
          const issue = () => cookies.push({ name: "x5sec", value: "issued", domain: ".example.test", path: "/" })
          if (lateCookieMs !== undefined) {
            picture++
            setTimeout(issue, lateCookieMs)
            return
          }
          issue()
          if (closeOnPass) events.emit("framedetached", frame)
          return
        }
        offset = 0
        picture++
        if (reloadTo && released.length === 1) events.emit("framenavigated", frame)
      },
      click: async () => {},
    },
  }
  return { page: page as unknown as Page, released, events }
}

describe("Baxia puzzle", () => {
  test("is recognised as a Baxia widget", async () => {
    expect(await hasBaxiaNcWidget(fakePage().page, 200)).toBe(true)
  })

  test("drops the piece in its hole", async () => {
    const fake = fakePage({ passOnDrag: 1 })
    expect(await solveBaxiaNc(fake.page, 8000, undefined, FAST)).toBe(true)
    expect(Math.abs(fake.released[0] - HOLE)).toBeLessThanOrEqual(0.75)
  })

  test("corrects the drag when the piece does not follow the button one to one", async () => {
    for (const ratio of [0.6, 1.4]) {
      const fake = fakePage({ ratio, passOnDrag: 1 })
      expect(await solveBaxiaNc(fake.page, 8000, undefined, FAST)).toBe(true)
      expect(Math.abs(fake.released[0] - HOLE)).toBeLessThanOrEqual(0.75)
    }
  }, 15_000)

  test("lets go at the hole when the page never reports the piece moving", async () => {
    const fake = fakePage({ passOnDrag: 1, stalled: true })
    expect(await solveBaxiaNc(fake.page, 8000, undefined, FAST)).toBe(true)
    expect(Math.abs(fake.released[0] - HOLE)).toBeLessThanOrEqual(0.75)
  }, 15_000)

  test("accepts the cookie when passing closes the dialog", async () => {
    const fake = fakePage({ passOnDrag: 1, closeOnPass: true })
    expect(await solveBaxiaNc(fake.page, 8000, undefined, FAST)).toBe(true)
    expect(fake.events.listenerCount("framedetached")).toBe(0)
  })

  test("counts a cookie that lands after the picture has already changed", async () => {
    const fake = fakePage({ passOnDrag: 1, lateCookieMs: 500 })
    expect(await solveBaxiaNc(fake.page, 15_000, undefined, FAST)).toBe(true)
    expect(fake.released).toHaveLength(1)
  }, 15_000)

  test("starts over when the widget reloads itself, but not on another page", async () => {
    const same = fakePage({ passOnDrag: 2, reloadTo: "https://example.test/_____tmd_____/punish?x5secdata=b" })
    expect(await solveBaxiaNc(same.page, 15_000, undefined, FAST)).toBe(true)
    expect(same.released).toHaveLength(2)
    const other = fakePage({ passOnDrag: 2, reloadTo: "https://example.test/" })
    expect(await solveBaxiaNc(other.page, 15_000, undefined, FAST)).toBe(false)
    expect(other.released).toHaveLength(1)
  }, 15_000)

  test("tries the next picture after a rejection and stops after three", async () => {
    const second = fakePage({ passOnDrag: 2 })
    expect(await solveBaxiaNc(second.page, 15_000, undefined, FAST)).toBe(true)
    expect(second.released).toHaveLength(2)
    const never = fakePage()
    expect(await solveBaxiaNc(never.page, 15_000, undefined, FAST)).toBe(false)
    expect(never.released).toHaveLength(3)
  }, 15_000)

  test("scales the next move by how the piece has followed so far", () => {
    expect(nextButtonTravel(100, 50, 100)).toBe(200)
    expect(nextButtonTravel(100, 100, 100)).toBe(100)
    expect(nextButtonTravel(10, 0, 40)).toBe(50)
  })
})

describe("Baxia piece matching", () => {
  // A smooth sky: the piece has no texture to correlate, only the hole's outline gives it away.
  const smooth = (hole?: number) => {
    const pixels: number[] = []
    const inside = (x: number, y: number) => (x - 25) ** 2 + (y - 25) ** 2 < 18 ** 2
    const shade = (x: number, y: number) => 120 + x / 8 + y / 4
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const dark = hole !== undefined && inside(x - hole, y - TOP)
        pixels.push(...Array(3).fill(shade(x, y) * (dark ? 0.42 : 1)), 255)
      }
    }
    const piece: number[] = []
    for (let y = 0; y < SIZE; y++)
      for (let x = 0; x < SIZE; x++)
        piece.push(...Array(3).fill(shade(x + (hole ?? 0), y + TOP)), inside(x, y) ? 255 : 0)
    return [
      { width: WIDTH, height: HEIGHT, pixels },
      { width: SIZE, height: SIZE, pixels: piece },
    ] as const
  }

  test("finds the hole of a smooth piece, up to the right edge", () => {
    for (const hole of [40, 137, WIDTH - SIZE]) expect(matchBaxiaPiece(...smooth(hole), TOP)).toBe(hole)
  })

  test("does not guess when there is no hole", () => {
    expect(matchBaxiaPiece(...smooth(), TOP)).toBeUndefined()
  })

  test("rejects images that do not fit together", () => {
    const [background, piece] = smooth(100)
    expect(matchBaxiaPiece(background, piece, HEIGHT - 10)).toBeUndefined()
    expect(matchBaxiaPiece({ ...background, width: 10 }, piece, TOP)).toBeUndefined()
  })
})
