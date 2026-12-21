import { sleep } from "../utils/deadline"
import { moveMouse, notePointer, wander } from "../utils/pointer"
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

import type { FrameLocator, Locator, Page } from "patchright"
import {
  type CanvasSample,
  type CanvasSummary,
  type ClientRect,
  canvasChange,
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
const INVISIBLE_WIDGET = "frame=checkbox-invisible"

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
  let solved: (SolvedProbe & { dispose(): Promise<void> }) | undefined
  try {
    const hasWidget = await page
      .waitForSelector(WIDGET_FRAME, { timeout: Math.max(1, Math.min(8000, deadline - Date.now())), state: "attached" })
      .then(() => true)
      .catch(() => false)
    if (!hasWidget) return false

    // Pick the first hCaptcha iframe (may be multiple on demo pages with difficulty tabs)
    const widget = page.frameLocator(WIDGET_FRAME).first()

    solved = await solvedProbe(page, widget, deadline - Date.now())

    // An invisible widget has no checkbox to press: the site opens the challenge itself.
    const widgetSrc = await attempt(() =>
      page
        .locator(WIDGET_FRAME)
        .first()
        .getAttribute("src", { timeout: Math.max(1, Math.min(2000, deadline - Date.now())) }),
    )
    if (typeof widgetSrc === "string" && widgetSrc.includes(INVISIBLE_WIDGET)) {
      const opened = await page
        .waitForSelector(CHALLENGE_FRAME, {
          timeout: Math.max(1, Math.min(15_000, deadline - Date.now())),
          state: "visible",
        })
        .then(() => true)
        .catch(() => false)
      if (!opened) {
        // Without a challenge the site either got its token already or never asked for one.
        const passed = await solved()
        console.log(`[hcaptcha] invisible widget: ${passed ? "passed without a challenge ✓" : "no challenge opened"}`)
        return passed
      }
      console.log("[hcaptcha] invisible widget: challenge opened")
    } else {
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
    }

    if (await solved()) return true
    const challenge = page.frameLocator(CHALLENGE_FRAME).first()
    if (visionConfigured() && (await solveHcaptchaVision(page, challenge, solved, deadline - Date.now(), signal)))
      return true

    // Image challenge still open - try audio fallback within remaining budget
    const remaining = Math.max(0, deadline - Date.now())
    return await solveHcaptchaAudio(challenge, solved, remaining, signal, page)
  } catch (err) {
    console.log("[hcaptcha] error:", err instanceof Error ? err.message : err)
    return false
  } finally {
    await solved?.dispose()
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
// Longest single reach of the pointer, and how long it looks a puzzle over before answering.
const REACH_MAX_MS = 1200
const LOOK_OVER_MS: [number, number] = [700, 1600]

// A point within `radius` px of `point`, so repeated presses do not hit the same pixel.
function nudge(point: { x: number; y: number }, radius = 2) {
  const angle = Math.random() * Math.PI * 2
  const offset = Math.random() * radius
  return { x: point.x + Math.cos(angle) * offset, y: point.y + Math.sin(angle) * offset }
}

// Glides from wherever the pointer is to a point near (x, y) within `reachMs`, settles briefly,
// then presses for a human-length hold. Camoufox does not animate moves itself, so the path is
// drawn here.
async function humanClick(
  page: Page,
  x: number,
  y: number,
  signal: AbortSignal,
  reachMs = REACH_MAX_MS,
  hold = PRESS_HOLD_MS,
  pause = jitter(30, 120),
): Promise<void> {
  const target = nudge({ x, y })
  await moveMouse(page, target, { signal, maxMs: reachMs })
  await sleep(pause, signal)
  await page.mouse.down()
  try {
    await sleep(jitter(hold[0], hold[1]), signal)
  } finally {
    await page.mouse.up()
  }
}

// Reaches the piece at `from`, grabs it, holds, carries it to `to` along a hand's path and
// lets go there. Each of the two movements takes at most `reachMs`.
async function humanDrag(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  signal: AbortSignal,
  reachMs = REACH_MAX_MS,
): Promise<void> {
  await moveMouse(page, from, { signal, maxMs: reachMs })
  await sleep(jitter(30, 120), signal)
  await page.mouse.down()
  try {
    await sleep(jitter(PRESS_HOLD_MS[0], PRESS_HOLD_MS[1]), signal)
    await moveMouse(page, to, { signal, maxMs: reachMs })
  } finally {
    await page.mouse.up()
  }
}

// Presses a control the way the puzzle is answered: a glide onto it, then a held press. Falls
// back to Playwright's own click, which jumps, when the control cannot be measured.
async function pressControl(
  page: Page,
  control: Locator,
  signal: AbortSignal,
  timeoutMs: number,
  force = false,
): Promise<boolean> {
  // One deadline for the whole press: each step gets only what the ones before it left.
  const until = Date.now() + Math.max(1, timeoutMs)
  const left = () => Math.max(1, until - Date.now())
  // A forced press used to happen at once; do not hold it up waiting for the control to show.
  const shown = await attempt(() =>
    control.scrollIntoViewIfNeeded({ timeout: force ? Math.min(left(), 1000) : left() }).then(() => true),
  )
  const box = shown ? await attempt(() => control.boundingBox({ timeout: left() })) : undefined
  if (box && box.width > 0 && box.height > 0) {
    await humanClick(
      page,
      box.x + box.width / 2 + centered() * box.width * 0.2,
      box.y + box.height / 2 + centered() * box.height * 0.2,
      signal,
      Math.min(REACH_MAX_MS, left() / 2),
    )
    return true
  }
  // A control that never showed would fail Playwright's click after the same wait.
  if (!shown && !force) return false
  notePointer(page, undefined)
  return (await attempt(() => control.click({ timeout: left(), force }).then(() => true))) ?? false
}

async function clickCheckbox(page: Page, widget: FrameLocator, deadline: number, signal: AbortSignal): Promise<void> {
  const checkbox = widget.locator("#checkbox")
  const sinceLoad = await attempt(() => page.evaluate(() => performance.now()))
  const settle = Math.max(0, CHECKBOX_SETTLE_MS - (typeof sinceLoad === "number" ? sinceLoad : CHECKBOX_SETTLE_MS))
  await checkbox.scrollIntoViewIfNeeded({ timeout: Math.max(1, Math.min(5000, deadline - Date.now())) })
  const measure = () =>
    attempt(() => checkbox.boundingBox({ timeout: Math.max(1, Math.min(5000, deadline - Date.now())) }))
  // Never let the pause and the reach onto the box eat more than a quarter of what is left for
  // the whole solve. The hand drifts around the widget meanwhile, rather than resting and then
  // jumping onto the box.
  const share = Math.max(0, (deadline - Date.now()) / 4)
  const reachMs = Math.min(REACH_MAX_MS, share / 3)
  const pause = Math.min(settle + jitter(600, 1400), share - reachMs)
  const near = await measure()
  if (near && near.width > 0 && near.height > 0)
    await wander(
      page,
      { x: near.x - 220, y: near.y - 160, width: near.width + 440, height: near.height + 320 },
      pause,
      signal,
    )
  else await sleep(pause, signal)
  // Measured again: the page can move while the hand drifts.
  const box = await measure()
  if (box && box.width > 0 && box.height > 0) {
    const r = Math.random()
    await humanClick(
      page,
      box.x + box.width / 2 + centered() * box.width * CHECKBOX_AIM_X,
      box.y + box.height / 2 + centered() * box.height * CHECKBOX_AIM_Y,
      signal,
      reachMs,
      [60, 120],
      40 + 220 * r * r,
    )
    return
  }
  notePointer(page, undefined)
  await checkbox.click({ timeout: Math.max(1, Math.min(5000, deadline - Date.now())), force: true })
}

// Each submitted page counts, so a two-page challenge followed by a retry is four screens.
const MAX_VISION_SCREENS = 8
// Kept back from the model call for the paced answer: looking the puzzle over, gliding to each
// point, the submit and a first look at the outcome.
const ANSWER_RESERVE_MS = 6000
// The answer's pace shrinks with the time left, so a short solve can hold back less.
const answerReserve = (leftMs: number) => Math.min(ANSWER_RESERVE_MS, Math.max(3000, leftMs / 2))
// Leave room for the screenshot, one model call and the answer before starting a screen.
const MIN_VISION_SCREEN_MS = 8000
const VISION_CALL_MAX_MS = 45_000
// How long a freshly shown puzzle may take to render before it is replaced.
const PUZZLE_READY_MS = 6000
// Some canvas puzzles keep sprites fading in and out, so they never stop changing entirely.
const SETTLED_CHANGE = 0.12
const NEW_IMAGE_CHANGE = 0.2
const MOVING_PUZZLE_MS = 2000
// An animated puzzle is sent as three frames this far apart, so items faded out in one show in another.
const ANIMATION_FRAME_MS = 900
const PROMPT_TEXT = ".prompt-text, .challenge-prompt"
const SUBMIT_BUTTON = ".button-submit"
const REFRESH_CHALLENGE = ".refresh.button"

const VISION_SYSTEM = `You solve hCaptcha visual challenges from a screenshot of the challenge window.
The screenshot shows the instruction at the top (sometimes with small example images), the puzzle, and controls at the bottom (language, refresh, Skip/Next/Verify). Never target the controls or the examples.
Coordinates are integers from 0 to 1000 relative to the WHOLE screenshot: x=0 left edge, x=1000 right edge, y=0 top edge, y=1000 bottom edge.
Hints for common puzzles:
- "points where the line breaks": several coloured lines are drawn; a break is a short gap that interrupts ONE line, with pieces of that line on either side. Click the middle of each gap. A line's free end is not a break, and crossings are not breaks.
- "piece in the missing spot" or "complete the image": drag the loose piece onto the hole of the same shape.
- "drag the correct item into the empty space": several candidate items are offered but only ONE fits the pattern. Return exactly one move, from that item to the empty space; never move the others.
- "shape/object that is different": click the centre of the single odd one out.
- "find/select the item related to/used in ...": cartoon stickers of everyday objects with faces, arms and legs sit on a photo, and some fade in and out. Identify each sticker carefully before choosing: a grey or silver body with a round ring or loop on top is a whistle (sports); a white oval head with strings and a handle is a racket (sports). Click the centre of the one sticker that matches the instruction.
Reply with ONLY one JSON object, no prose, in one of these shapes:
{"type":"click","points":[{"x":0,"y":0}]} - click exactly the spots the instruction asks for, one point per required click
{"type":"drag","moves":[{"from":{"x":0,"y":0},"to":{"x":0,"y":0}}]} - drag each movable piece from its center to where its center belongs
{"type":"grid","tiles":[1]} - only when the puzzle is a grid of separate images; 1-based tile numbers in reading order
{"type":"unsupported"} - when you cannot solve it reliably`

type Box = { x: number; y: number; width: number; height: number }

// Read compositor pixels: Camoufox can replace getImageData/toDataURL with
// fingerprint-protection noise even when the visible puzzle is unchanged.
async function readCanvasSample(
  page: Page,
  challenge: FrameLocator,
  step: number,
  deadline: number,
): Promise<(CanvasSample & { frameWidth: number }) | undefined> {
  const left = () => Math.max(1, Math.min(2000, deadline - Date.now()))
  if (Date.now() >= deadline) return
  const index = await attempt(() =>
    challenge.locator("canvas").evaluateAll((canvases) => {
      let index = -1
      let area = 0
      for (const [i, canvas] of canvases.entries()) {
        const rect = canvas.getBoundingClientRect()
        if (rect.width * rect.height > area) {
          index = i
          area = rect.width * rect.height
        }
      }
      return index
    }),
  )
  if (index === undefined || index < 0) return
  const canvas = challenge.locator("canvas").nth(index)
  const box = await attempt(() => canvas.boundingBox({ timeout: left() }))
  const frame = await attempt(() => page.locator(CHALLENGE_FRAME).first().boundingBox({ timeout: left() }))
  if (
    !box ||
    !frame ||
    !(box.width > 0 && box.height > 0) ||
    !Number.isFinite(box.width * box.height) ||
    box.width * box.height > MAX_HCAPTCHA_PIXELS ||
    Date.now() >= deadline
  )
    return
  const image = await attempt(() =>
    page.screenshot({
      clip: box,
      type: "png",
      scale: "css",
      timeout: left(),
      // Hide DOM underneath transparent canvas pixels without changing layout.
      style: "* { visibility: hidden !important } iframe, canvas { visibility: visible !important }",
    }),
  )
  if (
    !image ||
    image.length < 24 ||
    image.length > MAX_VISION_IMAGE_BYTES ||
    image.toString("hex", 0, 8) !== "89504e470d0a1a0a"
  )
    return
  const width = image.readUInt32BE(16),
    height = image.readUInt32BE(20)
  if (!width || !height || width * height > MAX_HCAPTCHA_PIXELS || Date.now() >= deadline) return
  const { PNG } = await import("pngjs")
  const decoded = await attempt(async () => PNG.sync.read(image))
  if (!decoded || Date.now() >= deadline) return
  const w = Math.floor(width / step),
    h = Math.floor(height / step)
  if (!w || !h) return
  const pixels = new Uint8ClampedArray(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const from = (y * step * width + x * step) * 4
      pixels.set(decoded.data.subarray(from, from + 4), (y * w + x) * 4)
    }
  }
  return {
    width: w,
    height: h,
    pixels,
    rect: { left: box.x - frame.x, top: box.y - frame.y, width: box.width, height: box.height },
    frameWidth: frame.width,
  }
}

// Waits until the puzzle has rendered and stopped changing: a grid when every tile has its
// image, a canvas when it is not blank and barely changes for half a second. "animated" is a
// canvas whose parts keep changing. A canvas that cannot be read gets the plain pause.
async function waitForPuzzle(
  page: Page,
  challenge: FrameLocator,
  deadline: number,
  signal: AbortSignal,
): Promise<"still" | "animated" | "blank"> {
  const until = Math.min(deadline, Date.now() + PUZZLE_READY_MS)
  const grid = ((await attempt(() => challenge.locator(".task-image").count())) ?? 0) > 1
  let last: string | CanvasSummary | undefined
  let since = 0
  let shown: number | undefined
  let moved = false
  const counts = { visibleSamples: 0, blankSamples: 0, unavailableSamples: 0 }
  while (Date.now() < until && !signal.aborted) {
    let current: string | CanvasSummary | undefined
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
      const sample = await readCanvasSample(page, challenge, 8, until)
      if (!sample) {
        counts.unavailableSamples++
        if (last === undefined && since === 0) {
          console.log("[hcaptcha] canvas pixels unavailable, using screenshot fallback")
          await sleep(1200, signal)
          return "still"
        }
      } else {
        const summary = summarizeCanvas(sample)
        if (summary.blank) counts.blankSamples++
        else counts.visibleSamples++
        current = summary.blank ? undefined : summary
      }
      shown = current === undefined ? undefined : (shown ?? Date.now())
    }
    const change =
      current === undefined || last === undefined
        ? 1
        : typeof current === "string" || typeof last === "string"
          ? Number(current !== last)
          : canvasChange(current, last)
    if (current !== undefined && change <= SETTLED_CHANGE) {
      moved ||= change > 0
      if (Date.now() - since >= (grid ? 300 : 500)) return moved ? "animated" : "still"
    } else {
      last = current
      since = Date.now()
      moved = false
    }
    if (shown !== undefined && Date.now() - shown >= MOVING_PUZZLE_MS) return "animated"
    await sleep(150, signal)
  }
  if (!grid && !signal.aborted) {
    const reason = counts.visibleSamples
      ? "visible canvas did not settle"
      : counts.unavailableSamples
        ? "canvas pixels unavailable"
        : "canvas remained blank"
    console.log("[hcaptcha] canvas readiness timed out", { reason, ...counts })
  }
  return "blank"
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
  answer: Exclude<VisionAnswer, { type: "unsupported" }>,
  signal: AbortSignal,
  deadline: number,
): Promise<"staged" | "unstaged"> {
  // The model saw the window where the image was taken; follow it if it moved since.
  const now = await attempt(() => frame.boundingBox())
  const dx = now && now.width > 0 ? now.x - frameAtShot.x : 0
  const dy = now && now.width > 0 ? now.y - frameAtShot.y : 0
  const origin = { x: frameAtShot.x + dx, y: frameAtShot.y + dy }
  const box = { ...frameAtShot, x: origin.x, y: origin.y }
  const at = (point: { x: number; y: number }) => ({
    x: box.x + point.x * box.width,
    y: box.y + point.y * box.height,
  })
  const pause = () => sleep(jitter(BETWEEN_ACTIONS_MS[0], BETWEEN_ACTIONS_MS[1]), signal)
  // Paced like a hand, but within the deadline even after a slow model reply: a reach takes at
  // most an even share of half the time left, with the submit counted as one more reach.
  const reach = (reaches: number) => Math.min(REACH_MAX_MS, Math.max(0, deadline - Date.now()) / (2 * (reaches + 1)))
  // Look the puzzle over before the first press: the hand drifts across the window first. Done
  // after any reading of the puzzle's pixels, so hover effects cannot reach them.
  const lookOver = () =>
    wander(
      page,
      box,
      Math.min(jitter(LOOK_OVER_MS[0], LOOK_OVER_MS[1]), Math.max(0, (deadline - Date.now()) / 8)),
      signal,
    )

  if (answer.type === "click") {
    await lookOver()
    for (const [index, point] of answer.points.entries()) {
      const { x, y } = at(point)
      await humanClick(page, x, y, signal, reach(answer.points.length - index))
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
      const sample = await readCanvasSample(page, challenge, 2, deadline)
      pieces = sample ? locatePieces(sample, local, sample.frameWidth).map((piece) => piece?.box) : []
    }
    const grabs = answer.moves.map((_, index) => {
      const piece = pieces[index]
      if (!piece) return { ...starts[index], box: undefined }
      const onPage = { ...piece, left: origin.x + piece.left, top: origin.y + piece.top }
      return { x: onPage.left + piece.width / 2, y: onPage.top + piece.height / 2, box: onPage }
    })
    await lookOver()
    for (const [index, move] of answer.moves.entries()) {
      await humanDrag(page, grabs[index], at(move.to), signal, reach(2 * (answer.moves.length - index)))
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
      await humanDrag(page, grab, nudge(at(answer.moves[0].to)), signal, reach(2))
      await pause()
      if (!(await submitIsSkip(challenge))) return "staged"
    }
    return "unstaged"
  }

  // Grid answers name DOM tiles; a canvas-only layout has none to click.
  const tiles = challenge.locator(".task-image")
  const count = (await attempt(() => tiles.count())) ?? 0
  if (count < 2 || answer.tiles.some((tile) => tile > count)) return "unstaged"
  await lookOver()
  for (const [index, tile] of answer.tiles.entries()) {
    const tileBox = await attempt(() => tiles.nth(tile - 1).boundingBox())
    if (!tileBox) return "unstaged"
    await humanClick(
      page,
      tileBox.x + tileBox.width / 2 + centered() * tileBox.width * 0.25,
      tileBox.y + tileBox.height / 2 + centered() * tileBox.height * 0.25,
      signal,
      reach(answer.tiles.length - index),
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
async function refreshChallenge(
  page: Page,
  challenge: FrameLocator,
  deadline: number,
  signal: AbortSignal,
): Promise<void> {
  const timeout = Math.min(2000, deadline - Date.now())
  const refreshed = await pressControl(page, challenge.locator(REFRESH_CHALLENGE).first(), signal, timeout)
  if (!refreshed && (await submitIsSkip(challenge)))
    await pressControl(page, challenge.locator(SUBMIT_BUTTON).first(), signal, timeout)
  await sleep(1500, signal)
}

const RESPONSE_FIELD = 'textarea[name="h-captcha-response"]'

type SolvedProbe = (waitMs?: number) => Promise<boolean>

// Solved when the checkbox shows as checked or a new response token is seen, whichever
// comes first. Tokens present before the solve do not count. A site may reset or remove
// the widget inside its own callback, so the token is also watched as it is issued:
// hCaptcha writes it to the widget iframe's data-hcaptcha-response attribute first.
async function solvedProbe(page: Page, checkbox: FrameLocator, lifetimeMs: number) {
  const tokens = () =>
    attempt(() =>
      page.locator(RESPONSE_FIELD).evaluateAll((fields) => fields.map((field) => (field as HTMLTextAreaElement).value)),
    )
  const before = new Set((await tokens()) ?? [])
  const observation = await attempt(() =>
    page.evaluateHandle(
      ({ known, ms, widgetSelector }) => {
        const attribute = "data-hcaptcha-response"
        const prior = new Set(known)
        for (const widget of document.querySelectorAll(widgetSelector)) {
          const token = widget.getAttribute(attribute)
          if (token) prior.add(token)
        }
        let issued = false
        const fresh = (token: string | null) => Boolean(token && token.length > 20 && !prior.has(token))
        const disconnect = () => {
          observer.disconnect()
          clearTimeout(timer)
        }
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            const widget = record.target as Element
            if (widget.matches(widgetSelector) && (fresh(record.oldValue) || fresh(widget.getAttribute(attribute)))) {
              issued = true
              disconnect()
              break
            }
          }
        })
        const timer = setTimeout(disconnect, ms)
        observer.observe(document, {
          subtree: true,
          attributes: true,
          attributeFilter: [attribute],
          attributeOldValue: true,
        })
        return { issued: () => issued, disconnect }
      },
      { known: [...before], ms: Math.max(1, lifetimeMs), widgetSelector: WIDGET_FRAME },
    ),
  )
  const check = async () =>
    (await attempt(async () => observation?.evaluate((state) => state.issued()))) ||
    (await isChecked(checkbox)) ||
    Boolean((await tokens())?.some((token) => token.length > 20 && !before.has(token)))
  return Object.assign(
    async (waitMs = 0) => {
      const until = Date.now() + waitMs
      for (;;) {
        if (await check()) return true
        if (Date.now() >= until) return false
        await sleep(Math.min(250, Math.max(1, until - Date.now())))
      }
    },
    {
      dispose: async () => {
        await attempt(async () => observation?.evaluate((state) => state.disconnect()))
        await attempt(async () => observation?.dispose())
      },
    },
  )
}

async function solveHcaptchaVision(
  page: Page,
  challenge: FrameLocator,
  solved: SolvedProbe,
  remainingMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, remainingMs)
  const frame = page.locator(CHALLENGE_FRAME).first()
  const left = () => deadline - Date.now()

  for (let screen = 1; screen <= MAX_VISION_SCREENS && left() > MIN_VISION_SCREEN_MS && !signal.aborted; screen++) {
    const ready = await challenge
      .locator("canvas, .task-image")
      .first()
      .waitFor({ state: "visible", timeout: Math.max(1, Math.min(8000, left())) })
      .then(() => true)
      .catch(() => false)
    if (!ready) {
      // A challenge that closed may have been accepted.
      if (await solved(Math.min(2000, Math.max(1, left())))) {
        console.log("[hcaptcha] solved via vision ✓ (challenge closed)")
        return true
      }
      console.log("[hcaptcha] vision: no visual challenge to solve")
      return false
    }
    await attempt(() => frame.scrollIntoViewIfNeeded({ timeout: Math.max(1, Math.min(2000, left())) }))
    // Images fade in after the canvas appears; a puzzle that stays blank is replaced.
    const puzzle = await waitForPuzzle(page, challenge, deadline, signal)
    if (puzzle === "blank") {
      if (await solved()) {
        console.log("[hcaptcha] solved via vision ✓")
        return true
      }
      console.log(`[hcaptcha] vision screen ${screen}: puzzle did not render, requesting another`)
      await refreshChallenge(page, challenge, deadline, signal)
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
    const shoot = () =>
      attempt(() =>
        page.screenshot({
          clip: frameBox,
          type: "jpeg",
          quality: 85,
          scale: "css",
          timeout: Math.max(1, Math.min(5000, left())),
        }),
      )
    const image = await shoot()
    if (!image || image.byteLength > MAX_VISION_IMAGE_BYTES) {
      console.log("[hcaptcha] vision: challenge window could not be captured")
      return false
    }
    const images = [image]
    while (puzzle === "animated" && images.length < 3 && left() > MIN_VISION_SCREEN_MS) {
      await sleep(ANIMATION_FRAME_MS, signal)
      const frameShot = await shoot()
      if (!frameShot || frameShot.byteLength > MAX_VISION_IMAGE_BYTES) break
      images.push(frameShot)
    }
    const answer = await askVision(
      images,
      "image/jpeg",
      VISION_SYSTEM,
      (instruction ? `Instruction shown: "${instruction}". Solve it.` : "Solve this challenge.") +
        (images.length > 1
          ? ` These ${images.length} screenshots of the same puzzle were taken about a second apart. Items fade in and out, so an item can be clear in one screenshot and faint or missing in another; nothing moves. Consider the items of every screenshot and give coordinates that are valid for all of them.`
          : ""),
      signal,
      Math.min(VISION_CALL_MAX_MS, left() - answerReserve(left())),
    )
    if (!answer || answer.type === "unsupported") {
      console.log(`[hcaptcha] vision screen ${screen}: ${answer ? "unsupported" : "no answer"}, requesting another`)
      await refreshChallenge(page, challenge, deadline, signal)
      continue
    }
    const size =
      answer.type === "click"
        ? answer.points.length
        : answer.type === "drag"
          ? answer.moves.length
          : answer.tiles.length
    console.log(`[hcaptcha] vision screen ${screen}: ${answer.type} x${size} for "${instruction.slice(0, 80)}"`)

    if ((await performVisionAnswer(page, challenge, frame, frameBox, answer, signal, deadline)) === "unstaged") {
      console.log(`[hcaptcha] vision screen ${screen}: the widget did not take the answer, requesting another`)
      await refreshChallenge(page, challenge, deadline, signal)
      continue
    }
    const lastPage = await onLastPage(challenge)
    const answered = await canvasSnapshot(page, challenge, left())
    await pressControl(page, challenge.locator(SUBMIT_BUTTON).first(), signal, Math.min(3000, left()))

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

// Notice a new rendered puzzle without depending on canvas readback permissions.
async function canvasSnapshot(
  page: Page,
  challenge: FrameLocator,
  timeoutMs: number,
): Promise<CanvasSummary | undefined> {
  const sample = await readCanvasSample(page, challenge, 8, Date.now() + Math.max(0, timeoutMs))
  return sample ? summarizeCanvas(sample) : undefined
}

// After a submit, waits until the widget is checked (true), or the challenge shows a
// different image or closes (false: look at it again), or the time runs out (false).
async function awaitOutcome(
  page: Page,
  challenge: FrameLocator,
  solved: SolvedProbe,
  answered: CanvasSummary | undefined,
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
    const current = answered ? await canvasSnapshot(page, challenge, until - Date.now()) : undefined
    if (current && answered && canvasChange(current, answered) >= NEW_IMAGE_CHANGE) {
      // A new image can also be the success animation; give the checkbox a moment.
      return solved(Math.max(1, Math.min(800, until - Date.now())))
    }
    await sleep(300, signal)
  }
  return false
}

async function solveHcaptchaAudio(
  widget: FrameLocator,
  solved: SolvedProbe,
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
  await pressControl(page, widget.locator(AUDIO_BUTTON), signal, Math.min(5000, deadline - Date.now()), true)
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
      await pressControl(page, widget.locator(RELOAD_BUTTON), signal, Math.min(3000, deadline - Date.now()), true)
      await sleep(2000, signal)
      continue
    }

    console.log(`[hcaptcha] transcribing audio (attempt ${attempt})`)

    const audioSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))])
    const answer = await transcribeAudio(audioHref, audioSignal, page, Math.max(1, deadline - Date.now()))

    if (!answer) {
      console.log(`[hcaptcha] transcription empty, reloading audio`)
      await pressControl(page, widget.locator(RELOAD_BUTTON), signal, Math.min(3000, deadline - Date.now()), true)
      await sleep(1500, signal)
      continue
    }

    console.log(`[hcaptcha] answer: ${answer}`)

    // Submit
    await widget
      .locator(AUDIO_RESPONSE)
      .fill(answer, { timeout: Math.max(1, Math.min(3000, deadline - Date.now())) })
      .catch(() => {})
    await pressControl(page, widget.locator(AUDIO_SUBMIT), signal, Math.min(3000, deadline - Date.now()))
    await sleep(2000, signal)

    if (await solved()) {
      console.log("[hcaptcha] solved via audio ✓")
      return true
    }

    // Wrong answer - reload the challenge and try again
    console.log(`[hcaptcha] wrong answer, reloading challenge`)
    await pressControl(page, widget.locator(RELOAD_BUTTON), signal, Math.min(3000, deadline - Date.now()), true)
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
