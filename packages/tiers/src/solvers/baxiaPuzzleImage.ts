import type { RgbaImage } from "./geetestImage"

export const MAX_BAXIA_IMAGE_PIXELS = 1_000_000
export const MAX_BAXIA_PIECE_PIXELS = 100_000

// The hole never starts under the piece's own resting place.
const MIN_X = 25
// Over 60 live puzzles the true hole led every other position by 0.19 or more.
const MIN_LEAD = 0.1
const LEAD_DISTANCE = 6

// The hole is a darkened copy of the piece, so its outline steps from dark inside to light outside
// all the way round. Matching that outline works where texture correlation (GeeTest's matcher)
// does not: many pieces are cut from smooth sky, leaves or shadow.
export function matchBaxiaPiece(background: RgbaImage, piece: RgbaImage, top: number): number | undefined {
  const { width: w, height: h, pixels: bg } = background
  const { width: pw, height: ph, pixels: tile } = piece
  if (w * h > MAX_BAXIA_IMAGE_PIXELS || pw * ph > MAX_BAXIA_PIECE_PIXELS || pw < 9 || ph < 9 || top < 0 || top + ph > h)
    return undefined
  if (w - pw < MIN_X || bg.length !== w * h * 4 || tile.length !== pw * ph * 4) return undefined

  const light = new Float32Array(w * h)
  for (let i = 0; i < light.length; i++)
    light[i] = Math.log(0.299 * bg[i * 4] + 0.587 * bg[i * 4 + 1] + 0.114 * bg[i * 4 + 2] + 8)

  // Pixel pairs two apart across the left and right sides of the outline: the slide is horizontal,
  // so only those sides say where it stops.
  const inside: number[] = []
  const outside: number[] = []
  const solid = (x: number, y: number) => tile[(y * pw + x) * 4 + 3] > 128
  for (let y = 0; y < ph; y++) {
    for (let x = 2; x < pw - 2; x++) {
      if (!solid(x, y)) continue
      for (const side of [-1, 1]) {
        if (solid(x + side, y)) continue
        const at = (top + y) * w + x
        inside.push(at - side, at)
        outside.push(at + side, at + 2 * side)
      }
    }
  }
  if (inside.length < 40) return undefined

  const scores: number[] = []
  for (let x = MIN_X; x <= w - pw; x++) {
    let sum = 0
    for (let i = 0; i < inside.length; i++)
      sum += Math.max(-1, Math.min(1, light[outside[i] + x] - light[inside[i] + x]))
    scores.push((2 * sum) / inside.length)
  }
  const best = scores.indexOf(Math.max(...scores))
  const rival = Math.max(...scores.filter((_, i) => Math.abs(i - best) > LEAD_DISTANCE))
  return scores[best] - rival >= MIN_LEAD ? best + MIN_X : undefined
}
