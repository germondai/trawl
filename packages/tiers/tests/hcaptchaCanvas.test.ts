import { describe, expect, test } from "bun:test"
import {
  type CanvasSample,
  canvasChange,
  grabPoints,
  locatePieces,
  snapToBox,
  summarizeCanvas,
} from "../src/solvers/hcaptchaCanvas"

// A 250x235 sample of a canvas drawn at (10, 130) and 500x470 CSS px in the frame
// (scale 2): a muted, textured background with optional painted rectangles.
function canvas(paint: (x: number, y: number) => [number, number, number] | undefined = () => undefined): CanvasSample {
  const width = 250
  const height = 235
  const pixels = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      // A smooth, low-saturation gradient: many colours, but no edges or saturated blobs.
      const base = 60 + (x + y) * 0.4
      const [r, g, b] = paint(x, y) ?? [base, base + (8 * y) / height, base - (8 * x) / width]
      pixels[i] = r
      pixels[i + 1] = g
      pixels[i + 2] = b
      pixels[i + 3] = 255
    }
  }
  return { width, height, pixels, rect: { left: 10, top: 130, width: 500, height: 470 } }
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a located piece")
  return value
}

const inBox = (x: number, y: number, left: number, top: number, size: number) =>
  x >= left && x < left + size && y >= top && y < top + size

describe("summarizeCanvas", () => {
  test("a painted puzzle is not blank and does not change between samples", () => {
    const first = summarizeCanvas(canvas())
    expect(first.blank).toBeFalse()
    expect(canvasChange(summarizeCanvas(canvas()), first)).toBe(0)
  })

  test("a flat or transparent canvas is blank", () => {
    expect(summarizeCanvas(canvas(() => [235, 235, 235])).blank).toBeTrue()
    const empty = canvas()
    empty.pixels = new Uint8ClampedArray(empty.pixels.length)
    expect(summarizeCanvas(empty).blank).toBeTrue()
  })
})

describe("canvasChange", () => {
  const still = summarizeCanvas(canvas())

  test("a sprite fading on part of the puzzle is a small change", () => {
    const fading = summarizeCanvas(canvas((x, y) => (inBox(x, y, 100, 100, 40) ? [150, 150, 210] : undefined)))
    expect(canvasChange(fading, still)).toBeGreaterThan(0)
    expect(canvasChange(fading, still)).toBeLessThan(0.05)
  })

  test("a new image changes most of the canvas", () => {
    const next = summarizeCanvas(canvas((x, y) => [200 - (x + y) * 0.3, 90 + y * 0.2, 40 + x * 0.3]))
    expect(canvasChange(next, still)).toBeGreaterThan(0.9)
  })

  test("colour noise below the threshold is not a change", () => {
    const noisy = summarizeCanvas(canvas((x, y) => [62 + (x + y) * 0.4, 58 + (x + y) * 0.4, 66 + (x + y) * 0.4]))
    expect(canvasChange(noisy, still)).toBe(0)
  })
})

describe("locatePieces", () => {
  // A saturated red piece of 20x20 samples at (60, 150) => client box 130..170, 430..470.
  const piece = canvas((x, y) => (inBox(x, y, 60, 150, 20) ? [210, 40, 50] : undefined))

  test("moves a rough drag start onto the nearby saturated piece", () => {
    const [found] = locatePieces(piece, [{ x: 160, y: 440 }], 520)
    expect(found).not.toBeNull()
    expect(must(found).centre.x).toBeCloseTo(10 + 69.5 * 2, 0)
    expect(must(found).centre.y).toBeCloseTo(130 + 159.5 * 2, 0)
    expect(must(found).box.width).toBeCloseTo(38, 0)
  })

  test("keeps the target when nothing nearby looks like a piece", () => {
    expect(locatePieces(canvas(), [{ x: 160, y: 440 }], 520)).toEqual([null])
  })

  test("ignores a piece that is out of reach", () => {
    expect(locatePieces(piece, [{ x: 400, y: 200 }], 520)).toEqual([null])
  })

  test("gives each target the piece nearest to it", () => {
    const two = canvas((x, y) =>
      inBox(x, y, 60, 150, 20) ? [210, 40, 50] : inBox(x, y, 160, 60, 20) ? [40, 60, 220] : undefined,
    )
    const [red, blue] = locatePieces(
      two,
      [
        { x: 150, y: 450 },
        { x: 345, y: 270 },
      ],
      520,
    )
    expect(must(red).centre.x).toBeCloseTo(149, 0)
    expect(must(blue).centre.x).toBeCloseTo(10 + 169.5 * 2, 0)
    expect(must(blue).centre.y).toBeCloseTo(130 + 69.5 * 2, 0)
  })

  test("falls back to strong edges for an unsaturated piece", () => {
    // A light-grey square outlined against the muted background has edges but no colour.
    const outlined = canvas((x, y) => (inBox(x, y, 60, 150, 20) ? [200, 200, 200] : undefined))
    const [found] = locatePieces(outlined, [{ x: 160, y: 440 }], 520)
    expect(found).not.toBeNull()
    expect(Math.abs(must(found).centre.x - 149)).toBeLessThan(6)
    expect(Math.abs(must(found).centre.y - 449)).toBeLessThan(6)
  })
})

describe("snapToBox", () => {
  const boxes = [
    { left: 100, top: 100, width: 40, height: 40 },
    { left: 300, top: 100, width: 40, height: 40 },
  ]

  test("picks the box containing the point", () => {
    expect(snapToBox({ x: 105, y: 135 }, boxes)).toBe(boxes[0])
  })

  test("picks a clearly nearest box within reach", () => {
    expect(snapToBox({ x: 160, y: 120 }, boxes)).toBe(boxes[0])
  })

  test("refuses far or ambiguous points", () => {
    expect(snapToBox({ x: 220, y: 120 }, boxes)).toBeUndefined()
    expect(snapToBox({ x: 120, y: 400 }, boxes)).toBeUndefined()
    expect(snapToBox({ x: 120, y: 120 }, [])).toBeUndefined()
  })
})

describe("grabPoints", () => {
  test("returns four points 4-9px from the centre, inside the piece", () => {
    const box = { left: 100, top: 200, width: 40, height: 30 }
    const points = grabPoints(box)
    expect(points).toHaveLength(4)
    for (const point of points) {
      const distance = Math.hypot(point.x - 120, point.y - 215)
      expect(distance).toBeGreaterThanOrEqual(4 - 1e-9)
      expect(distance).toBeLessThanOrEqual(9 + 1e-9)
    }
  })

  test("returns nothing for a piece too small to hold", () => {
    expect(grabPoints({ left: 0, top: 0, width: 2, height: 2 })).toEqual([])
  })
})

test("canvas analysis rejects excessive dimensions and truncated pixel data", () => {
  const sample = canvas()
  const oversized = { ...sample, width: 100_000, height: 100_000 }
  expect(summarizeCanvas(oversized).blank).toBeTrue()
  expect(locatePieces(oversized, [{ x: 1, y: 1 }])).toEqual([null])
  const truncated = { ...sample, pixels: new Uint8Array(4) }
  expect(summarizeCanvas(truncated).blank).toBeTrue()
  expect(locatePieces(truncated, [{ x: 1, y: 1 }])).toEqual([null])
})

test("drag search stays within an extreme-aspect-ratio canvas", () => {
  const width = 60_000
  const sample: CanvasSample = {
    width,
    height: 3,
    pixels: new Uint8ClampedArray(width * 3 * 4),
    rect: { left: 0, top: 0, width, height: 3 },
  }
  expect(locatePieces(sample, [{ x: width / 2, y: 1 }], width)).toEqual([null])
})
