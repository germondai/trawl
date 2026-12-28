// Baxia's jigsaw variant (`action=captchacappuzzle`): slide a cut-out piece into its darkened
// hole. chat.qwen.ai serves it in place of the NC slider, usually in a dialog iframe.
//
// The widget does not promise that the piece moves as far as the button, so the drag reads the
// piece's real position and corrects itself before letting go.

import type { Frame, Page } from "patchright"
import { sleep } from "../utils/deadline"
import { moveMouse } from "../utils/pointer"
import { matchBaxiaPiece, MAX_BAXIA_IMAGE_PIXELS, MAX_BAXIA_PIECE_PIXELS } from "./baxiaPuzzleImage"
import type { RgbaImage } from "./geetestImage"

const BUTTON = "#puzzle-captcha-btn"
const IMAGE = "#puzzle-captcha-question-img"
const PIECE = ".puzzle-captcha-puzzle"
const REFRESH = ".puzzle-captcha-question-header .refresh"

const MAX_CORRECTIONS = 6
const TOLERANCE_PX = 0.75
const MOVE_MS = 1500
// Baxia configures its recorder with MinMTDwnLog: 30, which reads like a minimum of moves while pressed.
const REACH_STEPS = 45
const SETTLE_STEPS = 25
const LOAD_MS = 10_000

interface Puzzle {
  id: string
  background: RgbaImage
  piece: RgbaImage
  /** The piece's top edge, in background image pixels. */
  top: number
  /** Screen pixels per background image pixel. */
  scale: number
}

export async function findBaxiaPuzzle(page: Page): Promise<Frame | undefined> {
  for (const frame of page.frames()) {
    const box = await frame
      .locator(BUTTON)
      .first()
      .boundingBox({ timeout: 300 })
      .catch(() => null)
    if (box && box.width > 0) return frame
  }
}

// Camoufox adds noise to canvas readbacks when its profile claims another OS than the host's, and
// no hole is found in that. A VideoFrame of the same image holds the exact pixels.
export async function readBaxiaPuzzle(frame: Frame): Promise<Puzzle | undefined> {
  const read = await frame
    .evaluate(
      async ([imageSelector, pieceSelector, imageLimit, pieceLimit]) => {
        const image = document.querySelector<HTMLImageElement>(imageSelector)
        const holder = document.querySelector<HTMLElement>(pieceSelector)
        const tile = holder?.querySelector("img")
        if (!image?.naturalWidth || !holder || !tile?.naturalWidth) return null
        const fits = (width: number, height: number, limit: number) =>
          Number.isSafeInteger(width) &&
          Number.isSafeInteger(height) &&
          width > 0 &&
          height > 0 &&
          width * height <= limit
        if (
          !fits(image.naturalWidth, image.naturalHeight, imageLimit) ||
          !fits(tile.naturalWidth, tile.naturalHeight, imageLimit)
        )
          return null
        const frameBox = image.getBoundingClientRect()
        const pieceBox = holder.getBoundingClientRect()
        if (!frameBox.width || !pieceBox.width) return null
        const scale = frameBox.width / image.naturalWidth
        const pieceWidth = Math.round(pieceBox.width / scale)
        const pieceHeight = Math.round(pieceBox.height / scale)
        if (!fits(pieceWidth, pieceHeight, pieceLimit)) return null
        const copy = async (source: HTMLImageElement, width: number, height: number) => {
          if (!fits(source.naturalWidth, source.naturalHeight, imageLimit)) return null
          const video = new VideoFrame(source, { timestamp: 0 })
          try {
            const from = { width: video.displayWidth, height: video.displayHeight }
            if (!fits(from.width, from.height, imageLimit)) return null
            const data = new Uint8ClampedArray(from.width * from.height * 4)
            const layout = [{ offset: 0, stride: from.width * 4 }]
            await video.copyTo(data, { format: "RGBA", layout })
            const pixels: number[] = []
            for (let y = 0; y < height; y++)
              for (let x = 0; x < width; x++) {
                const row = Math.floor(((y + 0.5) * from.height) / height)
                const at = (row * from.width + Math.floor(((x + 0.5) * from.width) / width)) * 4
                pixels.push(data[at], data[at + 1], data[at + 2], data[at + 3])
              }
            return { width, height, pixels }
          } finally {
            video.close()
          }
        }
        const draw = (source: HTMLImageElement, width: number, height: number) => {
          if (!fits(source.naturalWidth, source.naturalHeight, imageLimit)) return null
          const canvas = document.createElement("canvas")
          canvas.width = width
          canvas.height = height
          const context = canvas.getContext("2d")
          if (!context) return null
          context.drawImage(source, 0, 0, width, height)
          return { width, height, pixels: Array.from(context.getImageData(0, 0, width, height).data) }
        }
        const pixels = (source: HTMLImageElement, width: number, height: number) =>
          copy(source, width, height).catch(() => draw(source, width, height))
        const background = await pixels(image, image.naturalWidth, image.naturalHeight)
        if (!background) return null
        const piece = await pixels(tile, pieceWidth, pieceHeight)
        if (!piece) return null
        return { id: image.src, background, piece, top: Math.round((pieceBox.top - frameBox.top) / scale), scale }
      },
      [IMAGE, PIECE, MAX_BAXIA_IMAGE_PIXELS, MAX_BAXIA_PIECE_PIXELS] as const,
    )
    .catch(() => null)
  return read ?? undefined
}

async function pieceOffset(frame: Frame): Promise<number | undefined> {
  const offset = await frame
    .evaluate(
      ([imageSelector, pieceSelector]) => {
        const image = document.querySelector(imageSelector)
        const piece = document.querySelector(pieceSelector)
        return image && piece ? piece.getBoundingClientRect().left - image.getBoundingClientRect().left : null
      },
      [IMAGE, PIECE] as const,
    )
    .catch(() => null)
  return offset ?? undefined
}

// The piece follows the button a frame or more late on a busy machine; correcting against a stale
// reading would swing the pointer back and forth. Reads until it is on target or stops moving.
async function settledOffset(frame: Frame, goal: number, signal: AbortSignal): Promise<number | undefined> {
  let last: number | undefined
  let still = 0
  for (let read = 0; read < 12 && still < 3; read++) {
    await sleep(60, signal)
    const offset = await pieceOffset(frame)
    if (offset === undefined || Math.abs(goal - offset) <= TOLERANCE_PX) return offset
    still = offset === last && offset > 1 ? still + 1 : 0
    last = offset
  }
  return last
}

// Where to put the button next, given how far the piece has followed it so far.
export function nextButtonTravel(travel: number, offset: number, goal: number): number {
  const ratio = offset > 1 ? Math.min(3, Math.max(0.33, travel / offset)) : 1
  return travel + (goal - offset) * ratio
}

// The slider button is in place before the pictures have loaded.
async function loadedPuzzle(frame: Frame, signal: AbortSignal): Promise<Puzzle | undefined> {
  const until = Date.now() + LOAD_MS
  while (Date.now() < until && !signal.aborted) {
    const puzzle = await readBaxiaPuzzle(frame)
    if (puzzle) return puzzle
    await sleep(250, signal).catch(() => {})
  }
}

/** Drags the piece into its hole. False when the hole was not found or the piece never lined up. */
export async function dragBaxiaPuzzle(page: Page, frame: Frame, signal: AbortSignal): Promise<boolean> {
  const puzzle = await loadedPuzzle(frame, signal)
  if (!puzzle) return false
  const match = matchBaxiaPiece(puzzle.background, puzzle.piece, puzzle.top)
  const button = await frame
    .locator(BUTTON)
    .first()
    .boundingBox({ timeout: 1000 })
    .catch(() => null)
  if (match === undefined || !button) return false

  const goal = match * puzzle.scale
  const between = (low: number, high: number) => low + Math.random() * (high - low)
  const press = {
    x: button.x + button.width * between(0.35, 0.65),
    y: button.y + button.height * between(0.35, 0.65),
  }
  const { mouse } = page
  signal.throwIfAborted()
  await moveMouse(page, press, { signal, maxMs: MOVE_MS })
  await sleep(between(80, 200), signal)
  signal.throwIfAborted()
  let aligned = false
  try {
    await mouse.down()
    await sleep(between(80, 200), signal)
    const carry = (x: number, sway: number, steps: number) =>
      moveMouse(page, { x: press.x + x, y: press.y + between(-sway, sway) }, { signal, maxMs: MOVE_MS, steps })
    // Quickly to near the hole, a beat, then slowly home. Baxia judges the recorded movement, and a
    // short drag made in one go was rejected about half the time.
    await carry(goal * between(0.72, 0.88), 3, REACH_STEPS)
    await sleep(between(40, 140), signal)
    let travel = goal
    for (let step = 0; step < MAX_CORRECTIONS; step++) {
      signal.throwIfAborted()
      await carry(travel, 2, SETTLE_STEPS)
      const offset = await settledOffset(frame, goal, signal)
      if (offset === undefined) return false
      // No reading at all means the page is stalled, not that the piece stayed behind.
      if (Math.abs(goal - offset) <= TOLERANCE_PX || (step === 0 && offset <= 1)) {
        aligned = true
        break
      }
      travel = nextButtonTravel(travel, offset, goal)
    }
    await sleep(between(120, 300), signal)
  } finally {
    await mouse.up().catch(() => {})
  }
  return aligned
}

export async function baxiaPuzzleId(frame: Frame): Promise<string | undefined> {
  const id = await frame
    .locator(IMAGE)
    .first()
    .getAttribute("src", { timeout: 300 })
    .catch(() => null)
  return id ?? undefined
}

/** Waits for a different puzzle with the piece back home, asking for one if the widget does not. */
export async function renewBaxiaPuzzle(
  page: Page,
  frame: Frame,
  previous: string | undefined,
  deadline: number,
  signal: AbortSignal,
): Promise<boolean> {
  const askAt = Date.now() + (deadline - Date.now()) / 3
  let asked = false
  while (Date.now() < deadline && !signal.aborted) {
    const id = await baxiaPuzzleId(frame)
    const offset = await pieceOffset(frame)
    if (id && id !== previous && offset !== undefined && Math.abs(offset) <= 2) return true
    if (!asked && Date.now() >= askAt) {
      asked = true
      const box = await frame
        .locator(REFRESH)
        .first()
        .boundingBox({ timeout: 300 })
        .catch(() => null)
      if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {})
    }
    await sleep(250, signal).catch(() => {})
  }
  return false
}
