import { sleep } from "../utils/deadline"
// hCaptcha solver - checkbox auto-pass, vision model, then audio STT fallback.
//
// Flow:
//   1. Click the hCaptcha checkbox. With a good IP and a Camoufox Firefox fingerprint,
//      hCaptcha's risk scoring sometimes auto-passes without showing an image challenge.
//   2. If a visual challenge appears and VISION_URL/VISION_MODEL are configured, send a
//      screenshot of the challenge to the vision model and perform the clicks or drags it
//      returns, one challenge page at a time.
//   3. Otherwise (or if that fails), switch to the audio challenge and solve via
//      speech-to-text (Google's free API or a configured Whisper-compatible endpoint).
//
// Site owners can disable the audio option per sitekey - when that happens and no vision
// model is configured, the solver gives up cleanly and returns false.

import { createHash } from "node:crypto"
import type { FrameLocator, Locator, Page } from "patchright"
import {
  type CanvasSample,
  type ClientRect,
  grabPoints,
  locatePieces,
  MAX_HCAPTCHA_PIXELS,
  snapToBox,
  summarizeCanvas,
} from "./hcaptchaCanvas"
import { transcribeAudio } from "./stt"
import { askVision, MAX_VISION_IMAGE_BYTES, type VisionAnswer, visionConfigured } from "./vision"

// hCaptcha widget iframe. newassets.hcaptcha.com is their CDN; don't filter by title
// since the title attribute may not be set yet or may vary across versions.
const WIDGET_FRAME = 'iframe[src*="hcaptcha.com"]:not([src*="frame=challenge"])'
const CHALLENGE_FRAME = 'iframe[src*="hcaptcha.com"][src*="frame=challenge"]'

// Selectors within the hCaptcha challenge UI. Source: Asmodei513/hcaptcha-solver,
// NotHarshhaa/hc_audio_challenger, dev1siN/hc-audio-solver (cross-verified).
const AUDIO_BUTTON = "#audio-button"
const AUDIO_RESPONSE = "textarea#audio-response"
const AUDIO_SUBMIT = "#audio-submit"
const RELOAD_BUTTON = 'button[aria-label="Get a new challenge"]'

const MAX_AUDIO_ATTEMPTS = 3

export async function solveHcaptcha(page: Page, timeoutMs = 30_000, signal?: AbortSignal): Promise<boolean> {
  if (timeoutMs <= 0 || signal?.aborted) return false
  const deadline = Date.now() + timeoutMs
  signal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, timeoutMs))])
    : AbortSignal.timeout(Math.max(1, timeoutMs))
  try {
    const hasWidget = await page
      .waitForSelector(WIDGET_FRAME, { timeout: Math.max(1, Math.min(8000, deadline - Date.now())), state: "attached" })
      .then(() => true)
      .catch(() => false)
    if (!hasWidget) return false

    // Pick the first hCaptcha iframe (may be multiple on demo pages with difficulty tabs)
    const widget = page.frameLocator(WIDGET_FRAME).first()

    // Step 1: click the checkbox
    await clickCheckbox(page, widget, deadline, signal)
    console.log("[hcaptcha] clicked checkbox")

    // Return as soon as the checkbox passes; retain the full risk-scoring window.
    const autoPassed = await widget
      .locator('[aria-checked="true"]')
      .waitFor({ state: "visible", timeout: Math.max(1, Math.min(2500, deadline - Date.now())) })
      .then(() => true)
      .catch(() => false)
    if (autoPassed) {
      console.log("[hcaptcha] auto-passed ✓")
      return true
    }

    const challenge = page.frameLocator(CHALLENGE_FRAME).first()
    if (visionConfigured() && (await solveHcaptchaVision(page, challenge, widget, deadline - Date.now(), signal)))
      return true

    // Image challenge still open - try audio fallback within remaining budget
    const remaining = Math.max(0, deadline - Date.now())
    return await solveHcaptchaAudio(challenge, widget, remaining, signal, page)
  } catch (err) {
    console.log("[hcaptcha] error:", err instanceof Error ? err.message : err)
    return false
  }
}

// Runs a browser call that may throw synchronously (a closed frame, a missing method on a
// detached handle) or reject, and treats both as "no result".
async function attempt<T>(operation: () => Promise<T>): Promise<T | undefined> {
  try {
    return await operation()
  } catch {
    return undefined
  }
}

const jitter = (min: number, max: number) => min + Math.random() * (max - min)
// Sum of two uniforms: values cluster around the centre like a hand aiming at a target.
const centered = () => Math.random() + Math.random() - 1

// hCaptcha scores the pointer from page load on. A press that lands the instant the
// widget appears, dead centre, is a tell; people take a few seconds and aim loosely.
const CHECKBOX_SETTLE_MS = 4000
const CHECKBOX_AIM_X = 0.3
const CHECKBOX_AIM_Y = 0.25

// Press timing inside the challenge, and the pause between consecutive actions.
const PRESS_HOLD_MS: [number, number] = [40, 100]
const BETWEEN_ACTIONS_MS: [number, number] = [60, 140]

// A point within `radius` px of `point`, so repeated presses do not hit the same pixel.
function nudge(point: { x: number; y: number }, radius = 2) {
  const angle = Math.random() * Math.PI * 2
  const offset = Math.random() * radius
  return { x: point.x + Math.cos(angle) * offset, y: point.y + Math.sin(angle) * offset }
}

// Moves to a point (Camoufox humanizes the path), settles briefly, then presses for a
// human-length hold.
async function humanClick(
  page: Page,
  x: number,
  y: number,
  signal: AbortSignal,
  hold = PRESS_HOLD_MS,
  pause = jitter(30, 120),
): Promise<void> {
  const target = nudge({ x, y })
  await page.mouse.move(target.x, target.y)
  await sleep(pause, signal)
  await page.mouse.down()
  try {
    await sleep(jitter(hold[0], hold[1]), signal)
  } finally {
    await page.mouse.up()
  }
}

// Grabs at `from`, holds, carries the piece to `to` and lets go there.
async function humanDrag(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  signal: AbortSignal,
): Promise<void> {
  await page.mouse.move(from.x, from.y)
  await sleep(jitter(30, 120), signal)
  await page.mouse.down()
  try {
    await sleep(jitter(PRESS_HOLD_MS[0], PRESS_HOLD_MS[1]), signal)
    await page.mouse.move(to.x, to.y, { steps: 14 + Math.floor(Math.random() * 5) })
  } finally {
    await page.mouse.up()
  }
}

async function clickCheckbox(page: Page, widget: FrameLocator, deadline: number, signal: AbortSignal): Promise<void> {
  const checkbox = widget.locator("#checkbox")
  const sinceLoad = await attempt(() => page.evaluate(() => performance.now()))
  const settle = Math.max(0, CHECKBOX_SETTLE_MS - (typeof sinceLoad === "number" ? sinceLoad : CHECKBOX_SETTLE_MS))
  // Never let the pause eat more than a quarter of what is left for the whole solve.
  await sleep(Math.min(settle + jitter(600, 1400), Math.max(0, (deadline - Date.now()) / 4)), signal)
  await checkbox.scrollIntoViewIfNeeded({ timeout: Math.max(1, Math.min(5000, deadline - Date.now())) })
  const box = await attempt(() => checkbox.boundingBox({ timeout: Math.max(1, Math.min(5000, deadline - Date.now())) }))
  if (box && box.width > 0 && box.height > 0) {
    const r = Math.random()
    await humanClick(
      page,
      box.x + box.width / 2 + centered() * box.width * CHECKBOX_AIM_X,
      box.y + box.height / 2 + centered() * box.height * CHECKBOX_AIM_Y,
      signal,
      [60, 120],
      40 + 220 * r * r,
    )
    return
  }
  await checkbox.click({ timeout: Math.max(1, Math.min(5000, deadline - Date.now())), force: true })
}

// Each submitted page counts, so a two-page challenge followed by a retry is four screens.
const MAX_VISION_SCREENS = 8
// Leave room for the screenshot, one model call and the submit before starting a screen.
const MIN_VISION_SCREEN_MS = 8000
const VISION_CALL_MAX_MS = 45_000
// How long a freshly shown puzzle may take to render before it is replaced.
const PUZZLE_READY_MS = 6000
const PROMPT_TEXT = ".prompt-text, .challenge-prompt"
const SUBMIT_BUTTON = ".button-submit"
const REFRESH_CHALLENGE = ".refresh.button"

const VISION_SYSTEM = `You solve hCaptcha visual challenges from a screenshot of the challenge window.
The screenshot shows the instruction at the top (sometimes with small example images), the puzzle, and controls at the bottom (language, refresh, Skip/Next/Verify). Never target the controls or the examples.
Coordinates are integers from 0 to 1000 relative to the WHOLE screenshot: x=0 left edge, x=1000 right edge, y=0 top edge, y=1000 bottom edge.
Hints for common puzzles:
- "points where the line breaks": several coloured lines are drawn; a break is a short gap that interrupts ONE line, with pieces of that line on either side. Click the middle of each gap. A line's free end is not a break, and crossings are not breaks.
- "piece in the missing spot" or "complete the image": drag the loose piece onto the hole of the same shape.
- "shape/object that is different": click the centre of the single odd one out.
Reply with ONLY one JSON object, no prose, in one of these shapes:
{"type":"click","points":[{"x":0,"y":0}]} - click exactly the spots the instruction asks for, one point per required click
{"type":"drag","moves":[{"from":{"x":0,"y":0},"to":{"x":0,"y":0}}]} - drag each movable piece from its center to where its center belongs
{"type":"grid","tiles":[1]} - only when the puzzle is a grid of separate images; 1-based tile numbers in reading order
{"type":"unsupported"} - when you cannot solve it reliably`

// Canvas puzzles are sent as the canvas itself, at its full drawing resolution, with the
// instruction as text: twice the detail of a screenshot and no controls to confuse.
const VISION_SYSTEM_CANVAS = `You solve hCaptcha visual puzzles. You receive the puzzle image and the instruction shown above it.
Coordinates are integers from 0 to 1000 relative to the image: x=0 left edge, x=1000 right edge, y=0 top edge, y=1000 bottom edge.
Hints for common puzzles:
- "points where the line breaks": several coloured lines are drawn; a break is a short gap that interrupts ONE line, with pieces of that line on either side. Click the middle of each gap. A line's free end is not a break, and crossings are not breaks.
- "piece in the missing spot" or "complete the image": drag the loose piece onto the hole of the same shape.
- "shape/object that is different": click the centre of the single odd one out.
Reply with ONLY one JSON object, no prose, in one of these shapes:
{"type":"click","points":[{"x":0,"y":0}]} - click exactly the spots the instruction asks for, one point per required click
{"type":"drag","moves":[{"from":{"x":0,"y":0},"to":{"x":0,"y":0}}]} - drag each movable piece from its center to where its center belongs
{"type":"unsupported"} - when you cannot solve it reliably`

type Box = { x: number; y: number; width: number; height: number }

// Reads the largest canvas in the challenge frame back as RGBA, keeping every `step`-th
// pixel. Undefined when there is no canvas or it cannot be read.
async function readCanvasSample(
  challenge: FrameLocator,
  step: number,
): Promise<(CanvasSample & { frameWidth: number }) | undefined> {
  const raw = await attempt(() =>
    challenge.locator("canvas").evaluateAll(
      (canvases, { step, maxPixels }) => {
        let canvas: HTMLCanvasElement | undefined
        let area = 0
        for (const candidate of canvases as HTMLCanvasElement[]) {
          const r = candidate.getBoundingClientRect()
          if (r.width * r.height > area) {
            area = r.width * r.height
            canvas = candidate
          }
        }
        if (!canvas?.width || !canvas.height) return undefined
        const { width, height } = canvas
        if (width * height > maxPixels) return undefined
        let data: Uint8ClampedArray | undefined
        try {
          data = canvas.getContext("2d", { willReadFrequently: true })?.getImageData(0, 0, width, height).data
        } catch {}
        if (!data) {
          // A WebGL canvas has no 2D context; copying it onto one still exposes the pixels.
          try {
            const copy = document.createElement("canvas")
            copy.width = width
            copy.height = height
            const context = copy.getContext("2d")
            context?.drawImage(canvas, 0, 0)
            data = context?.getImageData(0, 0, width, height).data
          } catch {}
        }
        if (!data) return undefined
        const w = Math.floor(width / step)
        const h = Math.floor(height / step)
        const out = new Uint8Array(w * h * 4)
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const from = (y * step * width + x * step) * 4
            const to = (y * w + x) * 4
            out[to] = data[from]
            out[to + 1] = data[from + 1]
            out[to + 2] = data[from + 2]
            out[to + 3] = data[from + 3]
          }
        }
        let binary = ""
        for (let i = 0; i < out.length; i += 0x8000) binary += String.fromCharCode(...out.subarray(i, i + 0x8000))
        const r = canvas.getBoundingClientRect()
        return {
          width: w,
          height: h,
          data: btoa(binary),
          rect: { left: r.left, top: r.top, width: r.width, height: r.height },
          frameWidth: innerWidth,
        }
      },
      { step, maxPixels: MAX_HCAPTCHA_PIXELS },
    ),
  )
  if (
    !raw ||
    !Number.isSafeInteger(raw.width) ||
    !Number.isSafeInteger(raw.height) ||
    raw.width <= 0 ||
    raw.height <= 0 ||
    raw.width * raw.height > MAX_HCAPTCHA_PIXELS ||
    raw.data.length > 4 * Math.ceil((raw.width * raw.height * 4) / 3)
  )
    return
  const pixels = Buffer.from(raw.data, "base64")
  if (pixels.length !== raw.width * raw.height * 4) return
  return { ...raw, pixels }
}

// The puzzle part of the largest canvas as a JPEG at drawing resolution, with its place in
// the frame.
// Undefined when the challenge shows example images (the model needs the whole window
// then) or the canvas cannot be read.
async function readCanvasImage(challenge: FrameLocator): Promise<{ image: Buffer; rect: ClientRect } | undefined> {
  const raw = await attempt(() =>
    challenge.locator("canvas").evaluateAll(
      (canvases, { maxPixels, maxBytes }) => {
        const examples = document.querySelector(".challenge-example, .examples")
        if (
          examples &&
          [...examples.querySelectorAll("*")].some((node) => {
            const r = node.getBoundingClientRect()
            return r.width > 8 && r.height > 8
          })
        )
          return undefined
        let canvas: HTMLCanvasElement | undefined
        let area = 0
        for (const candidate of canvases as HTMLCanvasElement[]) {
          const r = candidate.getBoundingClientRect()
          if (r.width * r.height > area) {
            area = r.width * r.height
            canvas = candidate
          }
        }
        if (!canvas?.width || !canvas.height) return undefined
        const { width, height } = canvas
        if (width * height > maxPixels) return undefined
        // The canvas spans the whole window, header included; only its opaque part is the
        // puzzle. Crop to it so the model sees nothing else.
        let data: Uint8ClampedArray | undefined
        try {
          data = canvas.getContext("2d", { willReadFrequently: true })?.getImageData(0, 0, width, height).data
        } catch {}
        if (!data) {
          try {
            const copy = document.createElement("canvas")
            copy.width = width
            copy.height = height
            const context = copy.getContext("2d")
            context?.drawImage(canvas, 0, 0)
            data = context?.getImageData(0, 0, width, height).data
          } catch {}
        }
        if (!data) return undefined
        let minX = width
        let minY = height
        let maxX = -1
        let maxY = -1
        for (let y = 0; y < height; y += 2) {
          for (let x = 0; x < width; x += 2) {
            if (data[(y * width + x) * 4 + 3] <= 8) continue
            if (x < minX) minX = x
            if (x > maxX) maxX = x
            if (y < minY) minY = y
            if (y > maxY) maxY = y
          }
        }
        if (maxX < minX) return undefined
        maxX = Math.min(width - 1, maxX + 1)
        maxY = Math.min(height - 1, maxY + 1)
        const cropWidth = maxX - minX + 1
        const cropHeight = maxY - minY + 1
        let url: string | undefined
        try {
          const crop = document.createElement("canvas")
          crop.width = cropWidth
          crop.height = cropHeight
          const context = crop.getContext("2d")
          if (!context) return undefined
          context.fillStyle = "#fff"
          context.fillRect(0, 0, cropWidth, cropHeight)
          context.drawImage(canvas, minX, minY, cropWidth, cropHeight, 0, 0, cropWidth, cropHeight)
          url = crop.toDataURL("image/jpeg", 0.9)
        } catch {}
        if (!url || url.length < 1000 || url.length > 24 + 4 * Math.ceil(maxBytes / 3)) return undefined
        const r = canvas.getBoundingClientRect()
        const sx = r.width / width
        const sy = r.height / height
        return {
          url,
          rect: { left: r.left + minX * sx, top: r.top + minY * sy, width: cropWidth * sx, height: cropHeight * sy },
        }
      },
      { maxPixels: MAX_HCAPTCHA_PIXELS, maxBytes: MAX_VISION_IMAGE_BYTES },
    ),
  )
  if (!raw?.url.startsWith("data:image/jpeg;base64,")) return
  return { image: Buffer.from(raw.url.slice("data:image/jpeg;base64,".length), "base64"), rect: raw.rect }
}

// Waits until the puzzle has rendered and stopped changing: a grid when every tile has its
// image, a canvas when it is not blank and its content is unchanged for half a second.
// Returns false when it never got there; a canvas that cannot be read gets the plain pause.
async function waitForPuzzle(challenge: FrameLocator, deadline: number, signal: AbortSignal): Promise<boolean> {
  const until = Math.min(deadline, Date.now() + PUZZLE_READY_MS)
  const grid = ((await attempt(() => challenge.locator(".task-image").count())) ?? 0) > 1
  let last: string | number | undefined
  let since = 0
  while (Date.now() < until && !signal.aborted) {
    let current: string | number | undefined
    if (grid) {
      current = await attempt(() =>
        challenge.locator(".task-image .image").evaluateAll(
          async (images, timeoutMs) => {
            const sources = () =>
              images.map((image) => {
                if (!image.isConnected) return ""
                if (image instanceof HTMLImageElement) return image.currentSrc || image.src
                return /^url\(["']?(.*?)["']?\)$/.exec(getComputedStyle(image).backgroundImage)?.[1] ?? ""
              })
            const urls = sources()
            if (urls.length < 2 || urls.some((url) => !url)) return undefined
            const loaded = await Promise.all(
              urls.map(
                (url) =>
                  new Promise<boolean>((resolve) => {
                    const image = new Image()
                    const finish = (ok: boolean) => {
                      clearTimeout(timer)
                      image.onload = null
                      image.onerror = null
                      resolve(ok)
                    }
                    const timer = setTimeout(() => finish(false), timeoutMs)
                    image.onload = () => finish(image.naturalWidth > 0 && image.naturalHeight > 0)
                    image.onerror = () => finish(false)
                    image.src = url
                    if (image.complete) finish(image.naturalWidth > 0 && image.naturalHeight > 0)
                  }),
              ),
            )
            return loaded.every(Boolean) && sources().every((url, index) => url === urls[index])
              ? urls.join("|")
              : undefined
          },
          Math.max(1, Math.min(1000, until - Date.now())),
        ),
      )
    } else {
      const sample = await readCanvasSample(challenge, 8)
      if (!sample) {
        if (last === undefined && since === 0) {
          await sleep(1200, signal)
          return true
        }
      } else {
        const summary = summarizeCanvas(sample)
        current = summary.blank ? undefined : summary.signature
      }
    }
    if (current !== undefined && current === last) {
      if (Date.now() - since >= (grid ? 300 : 500)) return true
    } else {
      last = current
      since = Date.now()
    }
    await sleep(150, signal)
  }
  return false
}

// The submit button reads "Skip" (or turns grey in other languages) until the widget has
// registered an answer; pressing it then would throw the puzzle away.
async function submitIsSkip(challenge: FrameLocator): Promise<boolean> {
  return (
    (await attempt(() =>
      challenge
        .locator(SUBMIT_BUTTON)
        .first()
        .evaluate((button) => {
          if (/^skip$/i.test((button.textContent ?? "").trim())) return true
          const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)/.exec(
            getComputedStyle(button).backgroundColor,
          )
          if (!rgb || (rgb[4] !== undefined && Number(rgb[4]) === 0)) return false
          const [r, g, b] = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
          const high = Math.max(r, g, b)
          return high === 0 || (high - Math.min(r, g, b)) / high <= 0.15
        }),
    )) ?? false
  )
}

const DRAGGABLE = '.task-answer, .answer-thumbnail, [draggable="true"], .draggable, .drag-item'

// Draggable pieces some layouts render as elements (frame client coordinates), innermost
// only and never larger than a quarter of the puzzle.
async function draggableBoxes(challenge: FrameLocator): Promise<ClientRect[]> {
  return (
    (await attempt(() =>
      challenge.locator(DRAGGABLE).evaluateAll((elements) => {
        let area = 0
        for (const canvas of document.querySelectorAll("canvas")) {
          const r = canvas.getBoundingClientRect()
          area = Math.max(area, r.width * r.height)
        }
        const limit = (area || innerWidth * innerHeight) * 0.25
        const rects = elements
          .map((element) => element.getBoundingClientRect())
          .filter((r) => r.width > 6 && r.height > 6 && r.width * r.height <= limit)
          .map((r) => ({ left: r.left, top: r.top, width: r.width, height: r.height }))
        const inside = (outer: (typeof rects)[number], inner: (typeof rects)[number]) =>
          outer.left <= inner.left + 1 &&
          outer.top <= inner.top + 1 &&
          outer.left + outer.width >= inner.left + inner.width - 1 &&
          outer.top + outer.height >= inner.top + inner.height - 1
        return rects.filter((rect) => !rects.some((other) => other !== rect && inside(rect, other)))
      }),
    )) ?? []
  )
}

// Performs the answer on the challenge. "staged" when the widget registered it (its button
// no longer offers Skip), "unstaged" when it did not even after retrying.
async function performVisionAnswer(
  page: Page,
  challenge: FrameLocator,
  frame: Locator,
  frameAtShot: Box,
  area: Box,
  answer: Exclude<VisionAnswer, { type: "unsupported" }>,
  signal: AbortSignal,
): Promise<"staged" | "unstaged"> {
  // The model saw the window where the image was taken; follow it if it moved since.
  const now = await attempt(() => frame.boundingBox())
  const dx = now && now.width > 0 ? now.x - frameAtShot.x : 0
  const dy = now && now.width > 0 ? now.y - frameAtShot.y : 0
  const origin = { x: frameAtShot.x + dx, y: frameAtShot.y + dy }
  const box = { ...area, x: area.x + dx, y: area.y + dy }
  const at = (point: { x: number; y: number }) => ({
    x: box.x + point.x * box.width,
    y: box.y + point.y * box.height,
  })
  const pause = () => sleep(jitter(BETWEEN_ACTIONS_MS[0], BETWEEN_ACTIONS_MS[1]), signal)

  if (answer.type === "click") {
    for (const point of answer.points) {
      const { x, y } = at(point)
      await humanClick(page, x, y, signal)
      await pause()
    }
    // A Skip button means the widget does not have enough points (a click next to a placed
    // point removes it). Clicking the same points again would only toggle them off.
    return (await submitIsSkip(challenge)) ? "unstaged" : "staged"
  }

  if (answer.type === "drag") {
    const starts = answer.moves.map((move) => at(move.from))
    const local = starts.map((start) => ({ x: start.x - origin.x, y: start.y - origin.y }))
    // Pieces rendered as elements are exact; otherwise find them on the canvas.
    const elements = await draggableBoxes(challenge)
    let pieces: (ClientRect | undefined)[] = elements.length ? local.map((point) => snapToBox(point, elements)) : []
    if (!elements.length) {
      const sample = await readCanvasSample(challenge, 2)
      pieces = sample ? locatePieces(sample, local, sample.frameWidth).map((piece) => piece?.box) : []
    }
    const grabs = answer.moves.map((_, index) => {
      const piece = pieces[index]
      if (!piece) return { ...starts[index], box: undefined }
      const onPage = { ...piece, left: origin.x + piece.left, top: origin.y + piece.top }
      return { x: onPage.left + piece.width / 2, y: onPage.top + piece.height / 2, box: onPage }
    })
    for (const [index, move] of answer.moves.entries()) {
      await humanDrag(page, grabs[index], at(move.to), signal)
      await pause()
    }
    if (!(await submitIsSkip(challenge))) return "staged"
    await sleep(250, signal)
    if (!(await submitIsSkip(challenge))) return "staged"

    // Nothing registered: the grab missed the piece. Try other points inside it (only the
    // first piece when there are several), dropping near the same destination.
    const first = grabs[0]
    if (answer.moves.length > 1 && !first.box) return "unstaged"
    const retryBox = first.box ?? { left: first.x - 10, top: first.y - 10, width: 20, height: 20 }
    for (const grab of grabPoints(retryBox)) {
      await humanDrag(page, grab, nudge(at(answer.moves[0].to)), signal)
      await pause()
      if (!(await submitIsSkip(challenge))) return "staged"
    }
    return "unstaged"
  }

  // Grid answers name DOM tiles; a canvas-only layout has none to click.
  const tiles = challenge.locator(".task-image")
  const count = (await attempt(() => tiles.count())) ?? 0
  if (count < 2 || answer.tiles.some((tile) => tile > count)) return "unstaged"
  for (const tile of answer.tiles) {
    const tileBox = await attempt(() => tiles.nth(tile - 1).boundingBox())
    if (!tileBox) return "unstaged"
    await humanClick(
      page,
      tileBox.x + tileBox.width / 2 + centered() * tileBox.width * 0.25,
      tileBox.y + tileBox.height / 2 + centered() * tileBox.height * 0.25,
      signal,
    )
    await pause()
  }
  return (await submitIsSkip(challenge)) ? "unstaged" : "staged"
}

// Multi-page challenges show one breadcrumb per page; the current one is drawn wider.
// Without breadcrumbs the challenge is a single page, which is also the last one.
async function onLastPage(challenge: FrameLocator): Promise<boolean> {
  return challenge
    .locator("body")
    .evaluate(() => {
      const crumbs = [...document.querySelectorAll(".challenge-breadcrumbs .Crumb")]
      const widths = crumbs.map((crumb) => crumb.getBoundingClientRect().width)
      if (widths.length < 2 || widths.every((width) => !(width > 0))) return true
      return widths.indexOf(Math.max(...widths)) === widths.length - 1
    })
    .catch(() => true)
}

// Asks for another puzzle. Some layouts hide the refresh control; an unanswered Skip
// button does the same job there.
async function refreshChallenge(challenge: FrameLocator, deadline: number, signal: AbortSignal): Promise<void> {
  const timeout = Math.max(1, Math.min(2000, deadline - Date.now()))
  const refreshed = await attempt(() =>
    challenge
      .locator(REFRESH_CHALLENGE)
      .first()
      .click({ timeout })
      .then(() => true),
  )
  if (!refreshed && (await submitIsSkip(challenge)))
    await attempt(() => challenge.locator(SUBMIT_BUTTON).first().click({ timeout }))
  await sleep(1500, signal)
}

const RESPONSE_FIELD = 'textarea[name="h-captcha-response"]'

type SolvedProbe = (waitMs?: number) => Promise<boolean>

// Solved when the checkbox shows as checked or a new response token lands in the page's
// form field, whichever is seen first. Tokens present before the solve do not count.
async function solvedProbe(page: Page, checkbox: FrameLocator): Promise<SolvedProbe> {
  const tokens = () =>
    attempt(() =>
      page.locator(RESPONSE_FIELD).evaluateAll((fields) => fields.map((field) => (field as HTMLTextAreaElement).value)),
    )
  const before = new Set((await tokens()) ?? [])
  const check = async () =>
    (await isChecked(checkbox)) || Boolean((await tokens())?.some((token) => token.length > 20 && !before.has(token)))
  return async (waitMs = 0) => {
    const until = Date.now() + waitMs
    for (;;) {
      if (await check()) return true
      if (Date.now() >= until) return false
      await sleep(Math.min(250, Math.max(1, until - Date.now())))
    }
  }
}

async function solveHcaptchaVision(
  page: Page,
  challenge: FrameLocator,
  checkbox: FrameLocator,
  remainingMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, remainingMs)
  const frame = page.locator(CHALLENGE_FRAME).first()
  const left = () => deadline - Date.now()
  const solved = await solvedProbe(page, checkbox)

  for (let screen = 1; screen <= MAX_VISION_SCREENS && left() > MIN_VISION_SCREEN_MS && !signal.aborted; screen++) {
    const ready = await challenge
      .locator("canvas, .task-image")
      .first()
      .waitFor({ state: "visible", timeout: Math.max(1, Math.min(8000, left())) })
      .then(() => true)
      .catch(() => false)
    if (!ready) {
      console.log("[hcaptcha] vision: no visual challenge to solve")
      return false
    }
    // Images fade in after the canvas appears; a puzzle that stays blank is replaced.
    if (!(await waitForPuzzle(challenge, deadline, signal))) {
      if (await solved()) {
        console.log("[hcaptcha] solved via vision ✓")
        return true
      }
      console.log(`[hcaptcha] vision screen ${screen}: puzzle did not render, requesting another`)
      await refreshChallenge(challenge, deadline, signal)
      continue
    }
    if (await solved()) {
      console.log("[hcaptcha] solved via vision ✓")
      return true
    }

    const instruction = (
      (await attempt(() =>
        challenge
          .locator(PROMPT_TEXT)
          .first()
          .textContent({ timeout: Math.max(1, Math.min(1500, left())) }),
      )) ?? ""
    )
      .replace(/\s+/g, " ")
      .trim()
    // Grids and puzzles with examples go as a screenshot of the window; other canvas
    // puzzles as the canvas itself. `box` is the area the model's coordinates refer to.
    const grid = ((await attempt(() => challenge.locator(".task-image").count())) ?? 0) > 1
    const canvasShot = grid || !instruction ? undefined : await readCanvasImage(challenge)
    await attempt(() => frame.scrollIntoViewIfNeeded({ timeout: Math.max(1, Math.min(2000, left())) }))
    const frameBox = await attempt(() => frame.boundingBox())
    if (
      !frameBox ||
      !Number.isFinite(frameBox.width * frameBox.height) ||
      frameBox.width < 50 ||
      frameBox.height < 50 ||
      frameBox.width * frameBox.height > MAX_HCAPTCHA_PIXELS
    )
      return false
    const image =
      canvasShot?.image ??
      (await attempt(() =>
        page.screenshot({
          clip: frameBox,
          type: "jpeg",
          quality: 85,
          scale: "css",
          timeout: Math.max(1, Math.min(5000, left())),
        }),
      ))
    if (!image || image.byteLength > MAX_VISION_IMAGE_BYTES) {
      console.log("[hcaptcha] vision: challenge window could not be captured")
      return false
    }
    const box = canvasShot
      ? {
          x: frameBox.x + canvasShot.rect.left,
          y: frameBox.y + canvasShot.rect.top,
          width: canvasShot.rect.width,
          height: canvasShot.rect.height,
        }
      : frameBox

    const answer = await askVision(
      image,
      "image/jpeg",
      canvasShot ? VISION_SYSTEM_CANVAS : VISION_SYSTEM,
      canvasShot
        ? `Instruction: "${instruction}". Solve it.`
        : instruction
          ? `Instruction shown: "${instruction}". Solve it.`
          : "Solve this challenge.",
      signal,
      Math.min(VISION_CALL_MAX_MS, left() - 3000),
    )
    if (!answer || answer.type === "unsupported") {
      console.log(`[hcaptcha] vision screen ${screen}: ${answer ? "unsupported" : "no answer"}, requesting another`)
      await refreshChallenge(challenge, deadline, signal)
      continue
    }
    const size =
      answer.type === "click"
        ? answer.points.length
        : answer.type === "drag"
          ? answer.moves.length
          : answer.tiles.length
    console.log(`[hcaptcha] vision screen ${screen}: ${answer.type} x${size} for "${instruction.slice(0, 80)}"`)

    if ((await performVisionAnswer(page, challenge, frame, frameBox, box, answer, signal)) === "unstaged") {
      console.log(`[hcaptcha] vision screen ${screen}: the widget did not take the answer, requesting another`)
      await refreshChallenge(challenge, deadline, signal)
      continue
    }
    const lastPage = await onLastPage(challenge)
    const answered = await canvasSignature(page, challenge, left())
    await challenge
      .locator(SUBMIT_BUTTON)
      .first()
      .click({ timeout: Math.max(1, Math.min(3000, left())) })
      .catch(() => {})

    // Verification is a server round trip; an earlier page only swaps the image.
    if (await awaitOutcome(page, challenge, solved, answered, Math.min(lastPage ? 8000 : 4000, left()), signal)) {
      console.log(`[hcaptcha] solved via vision ✓ (${screen} screen${screen === 1 ? "" : "s"})`)
      return true
    }
  }
  // A last answer can be accepted after the loop stopped watching.
  if (await solved(Math.min(2000, Math.max(1, left())))) {
    console.log("[hcaptcha] solved via vision ✓")
    return true
  }
  console.log("[hcaptcha] vision: gave up")
  return false
}

async function isChecked(checkbox: FrameLocator, waitMs = 0): Promise<boolean> {
  const checked = checkbox.locator('[aria-checked="true"]')
  if (waitMs <= 0) return checked.isVisible().catch(() => false)
  return checked
    .waitFor({ state: "visible", timeout: waitMs })
    .then(() => true)
    .catch(() => false)
}

// Identifies the puzzle image currently drawn, to notice when the challenge moves on.
// Reads the canvas when it can; otherwise compares screenshots of it.
async function canvasSignature(page: Page, challenge: FrameLocator, timeoutMs: number): Promise<string | undefined> {
  if (timeoutMs <= 0) return
  const deadline = Date.now() + timeoutMs
  const sample = await readCanvasSample(challenge, 8)
  if (sample) return `px:${summarizeCanvas(sample).signature}`
  const canvas = challenge.locator("canvas").first()
  if (!((await attempt(() => canvas.count())) ?? 0)) return
  const box = await attempt(() => canvas.boundingBox({ timeout: Math.max(1, Math.min(2000, deadline - Date.now())) }))
  if (!box || !(box.width > 0 && box.height > 0) || box.width * box.height > MAX_HCAPTCHA_PIXELS) return
  const shot = await attempt(() =>
    page.screenshot({
      clip: box,
      type: "png",
      scale: "css",
      timeout: Math.max(1, Math.min(2000, deadline - Date.now())),
    }),
  )
  return shot && shot.byteLength <= MAX_VISION_IMAGE_BYTES
    ? `shot:${createHash("sha1").update(shot).digest("hex")}`
    : undefined
}

// After a submit, waits until the widget is checked (true), or the challenge shows a
// different image or closes (false: look at it again), or the time runs out (false).
async function awaitOutcome(
  page: Page,
  challenge: FrameLocator,
  solved: SolvedProbe,
  answered: string | undefined,
  waitMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const until = Date.now() + Math.max(0, waitMs)
  await sleep(Math.min(400, waitMs), signal)
  while (!signal.aborted) {
    if (await solved()) return true
    if (Date.now() >= until) return false
    const open = await challenge
      .locator("canvas, .task-image")
      .first()
      .isVisible()
      .catch(() => false)
    if (!open) return solved(Math.max(1, Math.min(1500, until - Date.now())))
    const current = answered ? await canvasSignature(page, challenge, until - Date.now()) : undefined
    if (current && current !== answered) {
      // A new image can also be the success animation; give the checkbox a moment.
      return solved(Math.max(1, Math.min(800, until - Date.now())))
    }
    await sleep(300, signal)
  }
  return false
}

async function solveHcaptchaAudio(
  widget: FrameLocator,
  checkbox: FrameLocator,
  remainingMs: number,
  signal: AbortSignal,
  page: Page,
): Promise<boolean> {
  if (remainingMs < 5000) {
    console.log("[hcaptcha] not enough time for audio attempt")
    return false
  }

  const deadline = Date.now() + remainingMs
  // Click the audio toggle. Some sitekeys disable audio entirely - fail cleanly.
  const hasAudioButton = await widget
    .locator(AUDIO_BUTTON)
    .waitFor({ timeout: Math.max(1, Math.min(3000, deadline - Date.now())), state: "attached" })
    .then(() => true)
    .catch(() => false)
  if (!hasAudioButton) {
    console.log("[hcaptcha] audio challenge not available for this sitekey")
    return false
  }
  await widget
    .locator(AUDIO_BUTTON)
    .click({ timeout: Math.max(1, Math.min(5000, deadline - Date.now())), force: true })
    .catch(() => {})
  console.log("[hcaptcha] switching to audio challenge")

  let attempt = 0

  while (Date.now() < deadline && attempt < MAX_AUDIO_ATTEMPTS) {
    attempt++

    // Wait for the audio element to appear. Some hCaptcha versions render it lazily
    // after the button click.
    const hasAudio = await widget
      .locator("audio")
      .waitFor({ timeout: Math.max(1, Math.min(8000, deadline - Date.now())) })
      .then(() => true)
      .catch(() => false)
    if (!hasAudio) {
      console.log(`[hcaptcha] audio element not found (attempt ${attempt})`)
      continue
    }

    // Get the audio URL via the JS property - more reliable than getAttribute("src")
    // because hCaptcha sets src dynamically after the audio challenge loads.
    const audioHref = await widget
      .locator("audio")
      .evaluate((el) => (el as HTMLAudioElement).src || "")
      .catch(() => "")

    if (!audioHref || audioHref.startsWith("blob:")) {
      console.log(`[hcaptcha] audio URL not usable: ${audioHref?.slice(0, 60) ?? "empty"}`)
      await widget
        .locator(RELOAD_BUTTON)
        .click({ timeout: Math.max(1, Math.min(3000, deadline - Date.now())), force: true })
        .catch(() => {})
      await sleep(2000, signal)
      continue
    }

    console.log(`[hcaptcha] transcribing audio (attempt ${attempt})`)

    const audioSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))])
    const answer = await transcribeAudio(audioHref, audioSignal, page, Math.max(1, deadline - Date.now()))

    if (!answer) {
      console.log(`[hcaptcha] transcription empty, reloading audio`)
      await widget
        .locator(RELOAD_BUTTON)
        .click({ timeout: Math.max(1, Math.min(3000, deadline - Date.now())), force: true })
        .catch(() => {})
      await sleep(1500, signal)
      continue
    }

    console.log(`[hcaptcha] answer: ${answer}`)

    // Submit
    await widget
      .locator(AUDIO_RESPONSE)
      .fill(answer, { timeout: Math.max(1, Math.min(3000, deadline - Date.now())) })
      .catch(() => {})
    await widget
      .locator(AUDIO_SUBMIT)
      .click({ timeout: Math.max(1, Math.min(3000, deadline - Date.now())) })
      .catch(() => {})
    await sleep(2000, signal)

    // Verify pass - hCaptcha marks the widget via aria-checked when solved
    if (
      await checkbox
        .locator('[aria-checked="true"]')
        .isVisible({ timeout: Math.max(1, Math.min(2000, deadline - Date.now())) })
        .catch(() => false)
    ) {
      console.log("[hcaptcha] solved via audio ✓")
      return true
    }

    // Wrong answer - reload the challenge and try again
    console.log(`[hcaptcha] wrong answer, reloading challenge`)
    await widget
      .locator(RELOAD_BUTTON)
      .click({ timeout: Math.max(1, Math.min(3000, deadline - Date.now())), force: true })
      .catch(() => {})
    await sleep(1500, signal)
  }

  console.log(`[hcaptcha] exhausted retries (${attempt}/${MAX_AUDIO_ATTEMPTS})`)
  return false
}

export async function hasHcaptchaWidget(page: Page, timeout = 2000): Promise<boolean> {
  return page
    .waitForSelector(WIDGET_FRAME, { timeout, state: "attached" })
    .then(() => true)
    .catch(() => false)
}
