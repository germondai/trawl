// Alibaba Baxia "slide to verify" (NC / NoCaptcha) solver.
//
// Baxia answers a flagged request with a punish page (`.../_____tmd_____/punish`) whose
// widget is a plain slider: drag the knob to the end of the track. Passing it makes the
// server issue the `x5sec` cookie, which is the clearance itself. A failed slide issues
// none, so success is only ever a new, non-empty `x5sec`; the widget's own "verified" text
// and the challenge's beacon traffic (`/_____tmd_____/report`) answer 2xx either way and
// prove nothing.
//
// The widget lives in the punish document or in an iframe of it, so every frame is checked.
// Camoufox no longer animates pointer moves, and Baxia rejects a drag that jumps, so every move
// follows a hand's path.

import type { Frame, Page } from "patchright"
import { sleep } from "../utils/deadline"
import { moveMouse } from "../utils/pointer"
import { baxiaPuzzleId, dragBaxiaPuzzle, findBaxiaPuzzle, renewBaxiaPuzzle } from "./baxiaPuzzle"

const KNOB = "#nc_1_n1z"
const TRACK = "#nc_1_n1t"
const RETRY = "#nc_1_refresh1, #nc_1_refresh2, .nc_iconfont.btn_refresh, .errloading"
const CLEARANCE_COOKIE = "x5sec"

const MAX_ATTEMPTS = 3
// The widget's iframe loads after the punish document itself.
const APPEAR_MS = 12_000
const RESULT_MS = 8_000
const RETRY_MS = 5_000
const MOVE_MS = 1_500
const PUNISH_URL = /\/_____tmd_____\/punish/

// Injectable so the retry loop can be exercised without waiting out real delays.
export interface NcTiming {
  appearMs: number
  resultMs: number
  retryMs: number
}
const TIMING: NcTiming = { appearMs: APPEAR_MS, resultMs: RESULT_MS, retryMs: RETRY_MS }

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

export interface NcDragPlan {
  /** Where the pointer first appears, off the knob to the lower left. */
  start: { x: number; y: number }
  /** The knob's centre, where the button goes down. */
  press: { x: number; y: number }
  /** Past the end of the track. Landing exactly on it in one pass reads as a machine. */
  overshoot: { x: number; y: number }
  /** The end of the track, where the button comes up. */
  release: { x: number; y: number }
  /** Milliseconds to wait before pressing, after pressing and before releasing. */
  pauses: { hover: number; held: number; settle: number }
}

// Whether the page carries Alibaba's NC widget. Markup only: the knob exists once the
// scripts run, which `hasBaxiaNcWidget` waits for.
export function hasBaxiaNcMarkup(html: string): boolean {
  return /_____tmd_____\/punish|\bnc_1_n1[zt]\b|AWSC\/nc\/[\d.]+\/nc\.js|cf\.aliyun\.com\/nocaptcha/i.test(html)
}

// The knob's centre can travel the track minus the knob. Pure, so the geometry is testable
// without a browser; `random` is injectable for the same reason.
export function planNcDrag(knob: Box, track: Box, random: () => number = Math.random): NcDragPlan {
  const between = (low: number, high: number) => low + random() * (high - low)
  const x = knob.x + knob.width / 2
  const y = knob.y + knob.height / 2
  const span = Math.max(1, track.width - knob.width)
  return {
    start: { x: x - between(15, 30), y: y + between(8, 22) },
    press: { x, y },
    overshoot: { x: x + span * between(1.02, 1.12), y: y + between(1, 3) },
    release: { x: x + span, y: y + between(-0.5, 0.5) },
    pauses: { hover: between(80, 200), held: between(80, 200), settle: between(20, 80) },
  }
}

async function boxOf(frame: Frame, selector: string): Promise<Box | undefined> {
  const box = await frame
    .locator(selector)
    .first()
    .boundingBox({ timeout: 300 })
    .catch(() => null)
  return box ?? undefined
}

// The knob and track, in whichever frame holds them. Playwright reports both in the page's
// own coordinates, so the mouse needs no frame offset.
async function ncSlider(page: Page): Promise<{ knob: Box; track: Box; frame: Frame } | undefined> {
  for (const frame of page.frames()) {
    const knob = await boxOf(frame, KNOB)
    const track = knob ? await boxOf(frame, TRACK) : undefined
    if (knob && track && track.width > 0 && knob.width > 0) return { knob, track, frame }
  }
}

export async function hasBaxiaNcWidget(page: Page, timeoutMs = APPEAR_MS, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  do {
    if (signal?.aborted) return false
    if ((await ncSlider(page)) || (await findBaxiaPuzzle(page))) return true
    if (Date.now() >= deadline) break
    await sleep(Math.min(250, deadline - Date.now()), signal).catch(() => {})
  } while (Date.now() < deadline)
  return false
}

async function clearance(page: Page): Promise<Map<string, string>> {
  const cookies = await page
    .context()
    .cookies()
    .catch(() => [])
  const values = new Map<string, string>()
  for (const cookie of cookies) {
    if (cookie.name === CLEARANCE_COOKIE && cookie.value) values.set(`${cookie.domain}|${cookie.path}`, cookie.value)
  }
  return values
}

// A cookie that was already there never counts as this slide passing.
function issued(before: Map<string, string>, now: Map<string, string>): boolean {
  for (const [key, value] of now) if (before.get(key) !== value) return true
  return false
}

async function drag(page: Page, plan: NcDragPlan, signal: AbortSignal): Promise<void> {
  const { mouse } = page
  signal.throwIfAborted()
  await moveMouse(page, plan.start, { signal, maxMs: MOVE_MS })
  await sleep(plan.pauses.hover, signal)
  await moveMouse(page, plan.press, { signal, maxMs: MOVE_MS })
  signal.throwIfAborted()
  try {
    await mouse.down()
    await sleep(plan.pauses.held, signal)
    await moveMouse(page, plan.overshoot, { signal, maxMs: MOVE_MS })
    signal.throwIfAborted()
    await moveMouse(page, plan.release, { signal, maxMs: MOVE_MS })
    await sleep(plan.pauses.settle, signal)
  } finally {
    await mouse.up().catch(() => {})
  }
}

// Use the widget's own retry rather than reloading: a reload opens a new verification session.
async function retry(
  page: Page,
  frame: Frame,
  home: number,
  deadline: number,
  signal: AbortSignal,
  retryMs: number,
): Promise<boolean> {
  const link = await frame
    .locator(RETRY)
    .first()
    .elementHandle({ timeout: 200 })
    .catch(() => null)
  if (!link) return false
  let clicked = false
  try {
    if (!(await link.isVisible())) return false
    signal.throwIfAborted()
    await link.scrollIntoViewIfNeeded({ timeout: 1500 })
    const box = await link.boundingBox()
    if (!box) return false
    signal.throwIfAborted()
    await moveMouse(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, { signal, maxMs: MOVE_MS })
    await sleep(100, signal)
    // Hover may navigate; keep the visibility check bound to the original element.
    if (!(await link.isVisible())) return false
    signal.throwIfAborted()
    try {
      await page.mouse.down()
      await sleep(50, signal)
    } finally {
      await page.mouse.up().catch(() => {})
    }
    clicked = true
  } finally {
    await link.dispose().catch(() => {})
  }
  if (!clicked) return false
  const until = Math.min(deadline, Date.now() + retryMs)
  while (Date.now() < until && !signal.aborted) {
    const found = await ncSlider(page)
    if (found && Math.abs(found.knob.x - home) <= 3) return true
    await sleep(250, signal).catch(() => {})
  }
  return false
}

// A lost verdict leaves the widget dead: its refresh button does nothing and later drags are never
// sent. The navigation aborts `signal`, which is what makes the solve start over.
async function reloadWidget(frame: Frame, deadline: number, signal: AbortSignal): Promise<void> {
  console.log("[baxia-puzzle] no verdict came back, reloading the widget")
  await frame.evaluate(() => location.reload()).catch(() => {})
  const until = Math.min(deadline, Date.now() + RETRY_MS)
  while (Date.now() < until && !signal.aborted) await sleep(100, signal).catch(() => {})
}

async function solvePuzzle(
  page: Page,
  frame: Frame,
  deadline: number,
  signal: AbortSignal,
  interactionSignal: AbortSignal,
  resultMs: number,
  retryMs: number,
): Promise<boolean> {
  // Taken once: a cookie that lands late, while the next picture loads, still belongs to this solve.
  const before = await clearance(page)
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && Date.now() < deadline && !interactionSignal.aborted; attempt++) {
    const puzzle = await baxiaPuzzleId(frame)
    console.log(`[baxia-puzzle] attempt ${attempt}/${MAX_ATTEMPTS}`)
    const aligned = await dragBaxiaPuzzle(page, frame, interactionSignal)
    if (!aligned) console.log("[baxia-puzzle] piece not aligned")

    const resultUntil = Math.min(deadline, Date.now() + (aligned ? resultMs : 0))
    while (Date.now() < resultUntil && !signal.aborted) {
      if (issued(before, await clearance(page))) {
        console.log(`[baxia-puzzle] passed on attempt ${attempt}`)
        return true
      }
      if (page.isClosed()) return false
      // Passing closes the dialog, which can happen between the cookie check and this one.
      if (interactionSignal.aborted) return issued(before, await clearance(page))
      // A new picture is the widget's own way of rejecting the last one.
      const current = await baxiaPuzzleId(frame)
      if (current && current !== puzzle) break
      await sleep(250, signal).catch(() => {})
    }
    if (attempt === MAX_ATTEMPTS) break
    const renewed = await renewBaxiaPuzzle(
      page,
      frame,
      puzzle,
      Math.min(deadline, Date.now() + retryMs),
      interactionSignal,
    )
    if (issued(before, await clearance(page))) return true
    if (!renewed) {
      if (!interactionSignal.aborted) await reloadWidget(frame, deadline, interactionSignal)
      break
    }
  }
  return issued(before, await clearance(page))
}

export async function solveBaxiaNc(
  page: Page,
  timeoutMs = 30_000,
  signal?: AbortSignal,
  timing: Partial<NcTiming> = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  const outcome = await solveOnce(page, timeoutMs, signal, timing)
  if (outcome !== "reloaded") return outcome
  console.log("[baxia-puzzle] widget reloaded itself, starting over")
  return (await solveOnce(page, deadline - Date.now(), signal, timing)) === true
}

async function solveOnce(
  page: Page,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  timing: Partial<NcTiming>,
): Promise<boolean | "reloaded"> {
  if (timeoutMs <= 0 || signal?.aborted) return false
  const { appearMs, resultMs, retryMs } = { ...TIMING, ...timing }
  signal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, timeoutMs))])
    : AbortSignal.timeout(Math.max(1, timeoutMs))
  const deadline = Date.now() + timeoutMs
  const navigation = new AbortController()
  const interactionSignal = AbortSignal.any([signal, navigation.signal])
  let widgetFrame: Frame | undefined
  let reloaded = false
  const onNavigation = (frame: Frame) => {
    if (frame === widgetFrame && !frame.isDetached() && PUNISH_URL.test(frame.url())) reloaded = true
    if (frame === page.mainFrame() || frame === widgetFrame) navigation.abort()
  }
  page.on("framenavigated", onNavigation)
  page.on("framedetached", onNavigation)
  try {
    if (!(await hasBaxiaNcWidget(page, Math.min(appearMs, timeoutMs), interactionSignal))) return false
    const first = await ncSlider(page)
    if (!first) {
      widgetFrame = await findBaxiaPuzzle(page)
      if (!widgetFrame) return false
      if (await solvePuzzle(page, widgetFrame, deadline, signal, interactionSignal, resultMs, retryMs)) return true
      // The puzzle widget answers some rejections by reloading its own frame.
      return reloaded && "reloaded"
    }
    widgetFrame = first.frame
    const home = first.knob.x

    for (let attempt = 1; attempt <= MAX_ATTEMPTS && Date.now() < deadline && !interactionSignal.aborted; attempt++) {
      const found = await ncSlider(page)
      if (!found || found.frame !== widgetFrame) return false
      const before = await clearance(page)
      console.log(`[baxia-nc] attempt ${attempt}/${MAX_ATTEMPTS}`)
      await drag(page, planNcDrag(found.knob, found.track), interactionSignal)

      // A successful release may navigate before the cookie becomes observable.
      const resultUntil = Math.min(deadline, Date.now() + resultMs)
      while (Date.now() < resultUntil && !signal.aborted) {
        if (issued(before, await clearance(page))) {
          console.log(`[baxia-nc] passed on attempt ${attempt}`)
          return true
        }
        if (navigation.signal.aborted) return false
        if (page.isClosed()) return false
        await sleep(250, signal).catch(() => {})
      }
      if (attempt === MAX_ATTEMPTS || !(await retry(page, widgetFrame, home, deadline, interactionSignal, retryMs)))
        break
    }
  } catch (err) {
    if (!interactionSignal.aborted) console.log("[baxia-nc] error:", err instanceof Error ? err.message : err)
  } finally {
    page.off("framenavigated", onNavigation)
    page.off("framedetached", onNavigation)
  }
  return false
}
