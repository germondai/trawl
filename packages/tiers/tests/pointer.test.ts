import { describe, expect, test } from "bun:test"
import type { Page } from "patchright"
import { humanPath, moveMouse, notePointer, pointerAt, viewportOf, wander } from "../src/utils/pointer"

function fakePage(viewport: { width: number; height: number } | null = { width: 800, height: 600 }) {
  const moves: { x: number; y: number }[] = []
  const page = {
    viewportSize: () => viewport,
    mouse: {
      move: async (x: number, y: number) => {
        moves.push({ x, y })
      },
    },
  }
  return { page: page as unknown as Page, raw: page, moves }
}

const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y)

describe("humanPath", () => {
  test("keeps even samples inside their own slots, so no gap is much longer than the rest", () => {
    for (let run = 0; run < 200; run++) {
      const path = humanPath({ x: 0, y: 0 }, { x: 700, y: 0 }, 800, Math.random, { samples: 50, even: true })
      expect(path).toHaveLength(50)
      for (const step of path) {
        expect(step.dt).toBeGreaterThan(0)
        expect(step.dt).toBeLessThanOrEqual((800 / 50) * 1.7 + 1e-9)
      }
      expect(path.reduce((total, step) => total + step.dt, 0)).toBeCloseTo(800)
      expect(path.at(-1)).toMatchObject({ x: 700, y: 0 })
    }
  })
})

describe("moveMouse", () => {
  test("glides in whole pixels inside the window and ends exactly on the target", async () => {
    const { page, moves } = fakePage()
    await moveMouse(page, { x: 400.5, y: 300 }, { maxMs: 150 })
    expect(moves.length).toBeGreaterThan(5)
    expect(moves.at(-1)).toEqual({ x: 400.5, y: 300 })
    for (const move of moves.slice(0, -1)) {
      expect(Number.isInteger(move.x) && Number.isInteger(move.y)).toBe(true)
      expect(move.x >= 0 && move.x < 800 && move.y >= 0 && move.y < 600).toBe(true)
    }
    expect(pointerAt(page)).toEqual({ x: 400.5, y: 300 })
  })

  test("reports about once per frame, without a gap that skips a stretch of the path", async () => {
    const { page, moves } = fakePage({ width: 1200, height: 800 })
    notePointer(page, { x: 100, y: 400 })
    await moveMouse(page, { x: 900, y: 400 }, { maxMs: 400 })
    // 400ms at one point per 16ms is 25, less any that round onto the previous pixel.
    expect(moves.length).toBeGreaterThan(15)
    expect(moves.length).toBeLessThanOrEqual(25)
    const jumps = moves.slice(1).map((move, index) => distance(move, moves[index]))
    expect(Math.max(...jumps)).toBeLessThan(125)
  })

  test("continues from where the last move left the pointer", async () => {
    const { page, moves } = fakePage()
    notePointer(page, { x: 100, y: 100 })
    await moveMouse(page, { x: 700, y: 500 }, { maxMs: 150 })
    // The first sample sits near the start of the reach, not partway along it.
    expect(distance(moves[0], { x: 100, y: 100 })).toBeLessThan(distance({ x: 100, y: 100 }, { x: 700, y: 500 }) * 0.75)
    moves.length = 0
    await moveMouse(page, { x: 650, y: 520 }, { maxMs: 150 })
    expect(distance(moves[0], { x: 700, y: 500 })).toBeLessThan(60)
  })

  test("takes the requested number of steps and skips a move that would not change position", async () => {
    const { page, moves } = fakePage()
    notePointer(page, { x: 10, y: 10 })
    await moveMouse(page, { x: 300, y: 200 }, { steps: 1 })
    expect(moves).toEqual([{ x: 300, y: 200 }])
    await moveMouse(page, { x: 300, y: 200 })
    expect(moves).toHaveLength(1)
    await moveMouse(page, { x: 600, y: 400 }, { steps: 6, maxMs: 60 })
    expect(moves.length).toBeLessThanOrEqual(7)
    expect(moves.at(-1)).toEqual({ x: 600, y: 400 })
  })

  test("keeps within maxMs and stops when cancelled", async () => {
    const { page } = fakePage()
    const started = Date.now()
    await moveMouse(page, { x: 790, y: 590 }, { maxMs: 80 })
    expect(Date.now() - started).toBeLessThan(400)
    const controller = new AbortController()
    controller.abort()
    await expect(moveMouse(page, { x: 10, y: 10 }, { signal: controller.signal, maxMs: 500 })).rejects.toThrow()
  })

  test("keeps within maxMs when each move is a slow round trip or the pauses are below a timer tick", async () => {
    // 200 moves of 5ms each would take a second on their own; the path is cut short instead and
    // the pointer goes straight to the target.
    const slow = fakePage()
    slow.raw.mouse.move = async (x: number, y: number) => {
      slow.moves.push({ x, y })
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    notePointer(slow.page, { x: 10, y: 10 })
    let started = Date.now()
    await moveMouse(slow.page, { x: 700, y: 500 }, { steps: 200, maxMs: 100 })
    expect(Date.now() - started).toBeLessThan(300)
    expect(slow.moves.length).toBeLessThan(100)
    expect(slow.moves.at(-1)).toEqual({ x: 700, y: 500 })
    expect(pointerAt(slow.page)).toEqual({ x: 700, y: 500 })

    // 500 steps in 50ms are pauses of a tenth of a millisecond; rounding each up to a timer tick
    // would take half a second or more.
    const fast = fakePage()
    notePointer(fast.page, { x: 10, y: 10 })
    started = Date.now()
    await moveMouse(fast.page, { x: 700, y: 500 }, { steps: 500, maxMs: 50 })
    expect(Date.now() - started).toBeLessThan(250)
    expect(fast.moves.at(-1)).toEqual({ x: 700, y: 500 })
  })

  test("forgets the position when the browser refuses a move", async () => {
    const { page, raw } = fakePage()
    notePointer(page, { x: 50, y: 50 })
    raw.mouse.move = async () => {
      throw new Error("Target page, context or browser has been closed")
    }
    await expect(moveMouse(page, { x: 400, y: 300 })).rejects.toThrow("closed")
    expect(pointerAt(page)).toBeUndefined()
  })
})

describe("viewportOf", () => {
  test("prefers a fixed viewport, then the window size, then the last measurement", async () => {
    expect(await viewportOf(fakePage({ width: 1024, height: 700 }).page)).toEqual({ width: 1024, height: 700 })

    let window: unknown = { width: 1366, height: 657 }
    const page = {
      viewportSize: () => null,
      evaluate: async () => window,
    } as unknown as Page
    expect(await viewportOf(page)).toEqual({ width: 1366, height: 657 })
    // Mid-navigation the page cannot answer; the last size stands in.
    window = undefined
    expect(await viewportOf(page)).toEqual({ width: 1366, height: 657 })
    expect(await viewportOf({} as unknown as Page)).toEqual({ width: 1280, height: 800 })
  })
})

describe("wander", () => {
  test("drifts through points inside the area for about the time given", async () => {
    const { page, moves } = fakePage()
    const area = { x: 200, y: 150, width: 300, height: 200 }
    const started = Date.now()
    await wander(page, area, 900)
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThan(600)
    expect(elapsed).toBeLessThan(1600)
    expect(moves.length).toBeGreaterThan(5)
    // Every resting point is inside the area; paths between them stay in the window.
    expect(moves.every((move) => move.x >= 0 && move.x < 800 && move.y >= 0 && move.y < 600)).toBe(true)
    const rest = pointerAt(page)
    expect(rest && rest.x >= 200 && rest.x <= 500 && rest.y >= 150 && rest.y <= 350).toBe(true)
  })

  test("keeps resting points inside the window when the area spills past it", async () => {
    const { page } = fakePage()
    await wander(page, { x: -400, y: 500, width: 600, height: 400 }, 500)
    const rest = pointerAt(page)
    expect(rest && rest.x >= 2 && rest.x <= 797 && rest.y >= 2 && rest.y <= 597).toBe(true)
  })
})
