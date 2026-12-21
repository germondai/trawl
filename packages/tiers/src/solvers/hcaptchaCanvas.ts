// Pixel analysis for hCaptcha's canvas challenges.
//
// The solver samples a compositor screenshot of the challenge canvas as an
// RGBA image (every `step`-th rendered pixel) and uses these helpers to tell when
// the puzzle has actually rendered, to notice when it changes, and to correct the start
// point of a drag: a vision model names roughly where a piece is, and the piece itself
// is the nearest compact blob of saturated colour or strong edges around that point.

import type { RgbaImage } from "./geetestImage"

export interface ClientRect {
  left: number
  top: number
  width: number
  height: number
}

/** A sampled canvas plus where the canvas sits in its frame's viewport (CSS px). */
export interface CanvasSample extends RgbaImage {
  rect: ClientRect
}

export interface LocatedPiece {
  centre: { x: number; y: number }
  box: ClientRect
}

export const MAX_HCAPTCHA_PIXELS = 4_194_304

function validImage(img: RgbaImage): boolean {
  return (
    Number.isSafeInteger(img.width) &&
    Number.isSafeInteger(img.height) &&
    img.width > 0 &&
    img.height > 0 &&
    img.width * img.height <= MAX_HCAPTCHA_PIXELS &&
    img.pixels.length >= img.width * img.height * 4
  )
}

const ALPHA_VISIBLE = 40
// A rendered photo has many colours; a placeholder or fade-in frame has a handful.
const MIN_DISTINCT_COLORS = 24
const SIGNATURE_COLS = 32
const SIGNATURE_ROWS = 24
const CELL_CHANGE = 24

const alphaAt = (img: RgbaImage, x: number, y: number) => img.pixels[(y * img.width + x) * 4 + 3] ?? 0
const quantized = (img: RgbaImage, i: number) =>
  ((img.pixels[i] >> 4) << 8) | ((img.pixels[i + 1] >> 4) << 4) | (img.pixels[i + 2] >> 4)
const luma = (img: RgbaImage, i: number) =>
  img.pixels[i] * 0.299 + img.pixels[i + 1] * 0.587 + img.pixels[i + 2] * 0.114

function opaqueBounds(img: RgbaImage) {
  let minX = img.width
  let minY = img.height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      if (alphaAt(img, x, y) <= 0) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  return maxX < minX ? undefined : { minX, minY, maxX, maxY }
}

export interface CanvasSummary {
  blank: boolean
  cells: Uint32Array
}

/**
 * Whether the canvas holds a rendered puzzle, and its colour at a grid of points to compare
 * with {@link canvasChange}. `colorStride` is the sampling distance, in sample pixels, used
 * to count distinct colours.
 */
export function summarizeCanvas(img: RgbaImage, colorStride = 1): CanvasSummary {
  const cells = new Uint32Array(SIGNATURE_COLS * SIGNATURE_ROWS)
  if (!validImage(img)) return { blank: true, cells }
  for (let row = 0; row < SIGNATURE_ROWS; row++) {
    const y = Math.min(img.height - 1, Math.floor(((row + 0.5) * img.height) / SIGNATURE_ROWS))
    for (let col = 0; col < SIGNATURE_COLS; col++) {
      const x = Math.min(img.width - 1, Math.floor(((col + 0.5) * img.width) / SIGNATURE_COLS))
      const i = (y * img.width + x) * 4
      cells[row * SIGNATURE_COLS + col] = (img.pixels[i] << 16) | (img.pixels[i + 1] << 8) | img.pixels[i + 2]
    }
  }
  const bounds = opaqueBounds(img)
  if (!bounds) return { blank: true, cells }
  const colors = new Set<number>()
  const stride = Math.max(1, Math.round(colorStride))
  for (let y = bounds.minY; y <= bounds.maxY && colors.size < MIN_DISTINCT_COLORS; y += stride) {
    for (let x = bounds.minX; x <= bounds.maxX && colors.size < MIN_DISTINCT_COLORS; x += stride) {
      const i = (y * img.width + x) * 4
      if (img.pixels[i + 3] !== 0) colors.add(quantized(img, i))
    }
  }
  return { blank: colors.size < MIN_DISTINCT_COLORS, cells }
}

/** The share of grid points (0 to 1) whose colour moved noticeably between two summaries. */
export function canvasChange(a: CanvasSummary, b: CanvasSummary): number {
  if (a.cells.length !== b.cells.length || !a.cells.length) return 1
  let changed = 0
  for (let i = 0; i < a.cells.length; i++) {
    const x = a.cells[i]
    const y = b.cells[i]
    if (
      Math.abs((x >> 16) - (y >> 16)) > CELL_CHANGE ||
      Math.abs(((x >> 8) & 255) - ((y >> 8) & 255)) > CELL_CHANGE ||
      Math.abs((x & 255) - (y & 255)) > CELL_CHANGE
    )
      changed++
  }
  return changed / a.cells.length
}

interface Blob {
  x: number
  y: number
  n: number
  w: number
  h: number
}

// 4-connected components of the marked sample pixels, in client coordinates.
function blobs(marked: Uint8Array, sample: CanvasSample, minPoints: number): Blob[] {
  const { width, height, rect } = sample
  const scaleX = rect.width / width
  const scaleY = rect.height / height
  const seen = new Uint8Array(marked.length)
  const found: Blob[] = []
  const stack: number[] = []
  for (let start = 0; start < marked.length; start++) {
    if (!marked[start] || seen[start]) continue
    let sumX = 0
    let sumY = 0
    let n = 0
    let minX = width
    let maxX = -1
    let minY = height
    let maxY = -1
    seen[start] = 1
    stack.push(start)
    for (let index = stack.pop(); index !== undefined; index = stack.pop()) {
      const x = index % width
      const y = (index - x) / width
      sumX += x
      sumY += y
      n++
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      for (const next of [x > 0 ? index - 1 : -1, x < width - 1 ? index + 1 : -1, index - width, index + width]) {
        if (next >= 0 && next < marked.length && marked[next] && !seen[next]) {
          seen[next] = 1
          stack.push(next)
        }
      }
    }
    if (n >= minPoints)
      found.push({
        x: rect.left + (sumX / n) * scaleX,
        y: rect.top + (sumY / n) * scaleY,
        n,
        w: (maxX - minX) * scaleX,
        h: (maxY - minY) * scaleY,
      })
  }
  return found
}

function saturatedBlobs(sample: CanvasSample, minX: number, maxX: number): Blob[] {
  const marked = new Uint8Array(sample.width * sample.height)
  for (let y = 0; y < sample.height; y++) {
    for (let x = Math.max(0, minX); x < Math.min(sample.width, maxX); x++) {
      const i = (y * sample.width + x) * 4
      if (sample.pixels[i + 3] < ALPHA_VISIBLE) continue
      const high = Math.max(sample.pixels[i], sample.pixels[i + 1], sample.pixels[i + 2])
      const low = Math.min(sample.pixels[i], sample.pixels[i + 1], sample.pixels[i + 2])
      if (high > 90 && (high - low) / high > 0.3) marked[y * sample.width + x] = 1
    }
  }
  return blobs(marked, sample, 40)
}

function edgeBlobs(sample: CanvasSample, minX: number, maxX: number): Blob[] {
  const { width, height } = sample
  const marked = new Uint8Array(width * height)
  for (let y = 1; y < height - 1; y++) {
    for (let x = Math.max(1, minX); x < Math.min(width - 1, maxX); x++) {
      const i = (y * width + x) * 4
      if (sample.pixels[i + 3] < ALPHA_VISIBLE) continue
      const gradient =
        Math.abs(luma(sample, i + 4) - luma(sample, i - 4)) +
        Math.abs(luma(sample, i + width * 4) - luma(sample, i - width * 4))
      if (gradient > 40) marked[y * width + x] = 1
    }
  }
  return blobs(marked, sample, 40)
}

const SNAP_RADIUS_PX = 60
const BASE_HIT_MARGIN_PX = 20
const REFERENCE_FRAME_WIDTH = 520
const MAX_BLOB_RATIO = 0.22
const MIN_BLOB_CAP_PX = 90
const BRIGHT_LUMA = 170
const BRIGHT_RADIUS = 2
const BRIGHT_FILL = 0.8
const BRIGHT_SEARCH_RATIO = 0.05

// When no blob qualifies, a light marker near the target (a piece outline or handle on a
// darker picture) is the next best start point. A target already on a light patch, or
// boxed in by light pixels, needs no correction.
function brightPatchNear(sample: CanvasSample, target: { x: number; y: number }, radiusPx: number) {
  const { width, height, rect } = sample
  const scaleX = rect.width / width || 1
  const scaleY = rect.height / height || 1
  const bright = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false
    const i = (y * width + x) * 4
    return sample.pixels[i + 3] >= ALPHA_VISIBLE && luma(sample, i) >= BRIGHT_LUMA
  }
  const patch = (cx: number, cy: number) => {
    let hits = 0
    let total = 0
    for (let dy = -BRIGHT_RADIUS; dy <= BRIGHT_RADIUS; dy++)
      for (let dx = -BRIGHT_RADIUS; dx <= BRIGHT_RADIUS; dx++) {
        total++
        if (bright(cx + dx, cy + dy)) hits++
      }
    return hits >= total * BRIGHT_FILL
  }
  const tx = Math.round((target.x - rect.left) / scaleX)
  const ty = Math.round((target.y - rect.top) / scaleY)
  if (tx < 0 || ty < 0 || tx >= width || ty >= height || patch(tx, ty)) return null
  const radius = Math.ceil(radiusPx / scaleX)
  // Flood outwards through non-bright pixels; reaching the search edge means not enclosed.
  const limit = radius * 2
  const seen = new Set<number>([0])
  const stack: [number, number][] = [[tx, ty]]
  let enclosed = true
  for (let cell = stack.pop(); cell; cell = stack.pop()) {
    const [x, y] = cell
    if (
      x <= 0 ||
      y <= 0 ||
      x >= width - 1 ||
      y >= height - 1 ||
      Math.abs(x - tx) >= limit ||
      Math.abs(y - ty) >= limit
    ) {
      enclosed = false
      break
    }
    for (const [nx, ny] of [
      [x + 1, y],
      [x - 1, y],
      [x, y + 1],
      [x, y - 1],
    ]) {
      const key = (ny - ty) * (limit * 4 + 1) + (nx - tx)
      if (!seen.has(key) && !bright(nx, ny)) {
        seen.add(key)
        stack.push([nx, ny])
      }
    }
  }
  if (enclosed) return null
  let best: { x: number; y: number } | null = null
  let bestDistance = Infinity
  for (let y = Math.max(0, ty - radius); y <= Math.min(height - 1, ty + radius); y++) {
    for (let x = Math.max(0, tx - radius); x <= Math.min(width - 1, tx + radius); x++) {
      const distance = Math.hypot((x - tx) * scaleX, (y - ty) * scaleY)
      if (distance <= radiusPx && distance < bestDistance && patch(x, y)) {
        bestDistance = distance
        best = { x, y }
      }
    }
  }
  if (!best) return null
  const centre = { x: rect.left + best.x * scaleX, y: rect.top + best.y * scaleY }
  const half = BRIGHT_RADIUS * scaleX
  return { centre, box: { left: centre.x - half, top: centre.y - half, width: half * 2, height: half * 2 } }
}

/**
 * For each target (client coordinates in the frame), the piece it most likely points at,
 * or null to keep the target as given. A blob only counts when it is compact, nearer to
 * this target than to any other, within reach of the target and not cut off by the scan
 * window.
 */
export function locatePieces(
  sample: CanvasSample,
  targets: { x: number; y: number }[],
  frameWidth = REFERENCE_FRAME_WIDTH,
): (LocatedPiece | null)[] {
  const { width, height, rect } = sample
  if (!validImage(sample) || !targets.length || width <= 2 || height <= 2 || rect.width <= 0 || rect.height <= 0)
    return targets.map(() => null)
  const scaleX = rect.width / width

  // Only scan the columns around the targets, with a sixth of the canvas as margin.
  const margin = width * 0.16
  let scanMin = width
  let scanMax = 0
  for (const target of targets) {
    const x = (target.x - rect.left) / scaleX
    scanMin = Math.min(scanMin, x - margin)
    scanMax = Math.max(scanMax, x + margin)
  }
  scanMin = Math.max(0, Math.floor(scanMin))
  scanMax = Math.min(width, Math.ceil(scanMax))
  const saturated = saturatedBlobs(sample, scanMin, scanMax)
  const edges = edgeBlobs(sample, scanMin, scanMax)

  const reach = Math.max(40, rect.width * 0.28)
  const snapRadius = Math.min(reach, SNAP_RADIUS_PX)
  const maxBlob = Math.max(MIN_BLOB_CAP_PX, rect.width * MAX_BLOB_RATIO)
  const maxEdgeBlob = reach * 1.5
  const hitMargin = BASE_HIT_MARGIN_PX * Math.min(1, frameWidth / REFERENCE_FRAME_WIDTH)
  const slack = scaleX
  const scanLeft = scanMin > 0 ? rect.left + scanMin * scaleX : -Infinity
  const scanRight = scanMax < width ? rect.left + scanMax * scaleX : Infinity
  const cutOff = (blob: Blob) => blob.x - blob.w / 2 <= scanLeft + slack || blob.x + blob.w / 2 >= scanRight - slack
  const nearestTo = (blob: Blob, index: number) =>
    targets.every(
      (other, j) =>
        j === index ||
        Math.hypot(blob.x - other.x, blob.y - other.y) >=
          Math.hypot(blob.x - targets[index].x, blob.y - targets[index].y),
    )
  const covers = (blob: Blob, target: { x: number; y: number }) =>
    Math.abs(blob.x - target.x) <= blob.w / 2 + hitMargin && Math.abs(blob.y - target.y) <= blob.h / 2 + hitMargin
  const eligible = (blob: Blob, index: number) =>
    blob.w <= maxBlob &&
    blob.h <= maxBlob &&
    Math.hypot(blob.x - targets[index].x, blob.y - targets[index].y) <= snapRadius &&
    !cutOff(blob) &&
    nearestTo(blob, index) &&
    covers(blob, targets[index])
  const located = (blob: Blob): LocatedPiece => ({
    centre: { x: blob.x, y: blob.y },
    box: { left: blob.x - blob.w / 2, top: blob.y - blob.h / 2, width: blob.w, height: blob.h },
  })

  return targets.map((target, index) => {
    let best: Blob | null = null
    for (const blob of saturated) {
      if (!eligible(blob, index)) continue
      if (!best || Math.hypot(blob.x - target.x, blob.y - target.y) < Math.hypot(best.x - target.x, best.y - target.y))
        best = blob
    }
    if (best) return located(best)
    for (const blob of edges) {
      if (blob.w > maxEdgeBlob || blob.h > maxEdgeBlob || !eligible(blob, index)) continue
      if (!best || blob.n > best.n) best = blob
    }
    if (best) return located(best)
    return brightPatchNear(sample, target, rect.width * BRIGHT_SEARCH_RATIO)
  })
}

// The box a point most plausibly means: the smallest box containing it, else the nearest
// box when clearly nearer than any other and within reach.
export function snapToBox(point: { x: number; y: number }, boxes: ClientRect[]): ClientRect | undefined {
  const centre = (box: ClientRect) => ({ x: box.left + box.width / 2, y: box.top + box.height / 2 })
  const distance = (box: ClientRect) => Math.hypot(centre(box).x - point.x, centre(box).y - point.y)
  const containing = boxes
    .filter(
      (box) =>
        point.x >= box.left && point.x <= box.left + box.width && point.y >= box.top && point.y <= box.top + box.height,
    )
    .sort((a, b) => a.width * a.height - b.width * b.height)[0]
  if (containing && distance(containing) <= SNAP_RADIUS_PX) return containing
  const [nearest, second] = [...boxes].sort((a, b) => distance(a) - distance(b))
  if (
    nearest &&
    distance(nearest) <= Math.min(SNAP_RADIUS_PX, Math.hypot(nearest.width, nearest.height) / 2 + 24) &&
    (!second || distance(nearest) * 2 <= distance(second))
  )
    return nearest
  return
}

// Four grab points inside a piece, one per quadrant, 4-9px from its centre.
export function grabPoints(box: ClientRect): { x: number; y: number }[] {
  const reach = Math.min(box.width, box.height) / 2 - 1
  if (!(reach >= 1)) return []
  const outer = Math.min(9, reach)
  const inner = Math.min(4, outer)
  const cx = box.left + box.width / 2
  const cy = box.top + box.height / 2
  const base = Math.random() * Math.PI * 2
  const points = [0, 1, 2, 3].map((quadrant) => {
    const angle = base + (quadrant * Math.PI) / 2 + (Math.random() - 0.5) * (Math.PI / 6)
    const radius = inner + Math.random() * (outer - inner)
    return { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius }
  })
  return points.sort(() => Math.random() - 0.5)
}
