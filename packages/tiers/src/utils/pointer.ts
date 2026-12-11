// Real pointer movement for the retained-page endpoints and the solvers.
//
// Playwright moves the mouse in one jump, and Camoufox no longer animates moves: the official
// launcher is started without `humanize`. Everything here moves it the way a hand does, along a
// curved path that starts and ends at rest, with unevenly spaced samples and pauses between them,
// so the page records a believable stream of trusted pointer events.
//
// Playwright cannot report where the pointer is, so the position is remembered per page. Code
// that moves the mouse another way should record the result with notePointer.

import type { Page } from "patchright"
import { sleep } from "./deadline"

export interface Point {
  x: number
  y: number
}

export interface Step extends Point {
  // Pause after moving to this point, in milliseconds.
  dt: number
}

export interface Size {
  width: number
  height: number
}

export interface Box extends Point, Size {}

type Random = () => number

// Minimum-jerk profile: starts and ends at rest, fastest in the middle, like a reaching hand.
function minimumJerk(t: number): number {
  return 10 * t ** 3 - 15 * t ** 4 + 6 * t ** 5
}

// A path from `from` to `to` over about `durationMs`. The pointer overshoots a little and
// corrects, wobbles off the straight line, and its samples are unevenly spaced. The wobble is
// scaled to zero at both ends so the path starts at `from` and finishes exactly on `to`.
// `samples` fixes how many points the path has; by default it follows the duration, near one per frame.
export function humanPath(
  from: Point,
  to: Point,
  durationMs: number,
  random: Random = Math.random,
  {
    overshoot = true,
    wobble = 3,
    samples,
    even = false,
  }: { overshoot?: boolean; wobble?: number; samples?: number; even?: boolean } = {},
): Step[] {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  if (length < 1) return [{ ...to, dt: 0 }]

  const count = samples ?? Math.max(12, Math.round((durationMs / 16) * (0.6 + random() * 0.6)))
  // Unevenly spaced timestamps, so the speed profile is not perfectly smooth. Fully random ones
  // leave gaps of several samples; `even` keeps each inside its own slot, so no gap passes
  // 1.7 times the average, like a pointer that reports at a steady rate.
  const times = even
    ? Array.from({ length: count }, (_, i) => (i + 1 + (random() - 0.5) * 0.7) / count)
    : Array.from({ length: count }, () => random()).sort((a, b) => a - b)
  const phases = [random() * Math.PI * 2, random() * Math.PI * 2]
  const over = overshoot && length > 40 ? 3 + random() * 5 : 0
  const settleAt = over > 0 ? 0.88 : 1

  const steps: Step[] = []
  let previous = 0
  times.forEach((t, i) => {
    const last = i === count - 1
    const u = last ? 1 : t
    // Phase one runs past the target, phase two eases back onto it.
    const along =
      u <= settleAt
        ? (length + over) * minimumJerk(u / settleAt)
        : length + over * (1 - minimumJerk((u - settleAt) / (1 - settleAt)))
    const progress = Math.min(1, along / length)
    const fade = Math.sin(Math.PI * Math.min(1, progress))
    const noise = wobble * fade * (Math.sin(u * 7 + phases[0]) * 0.6 + Math.sin(u * 17 + phases[1]) * 0.4)
    const x = from.x + (dx / length) * along + (-dy / length) * noise
    const y = from.y + (dy / length) * along + (dx / length) * noise
    steps.push({ x: last ? to.x : x, y: last ? to.y : y, dt: Math.max(0, (u - previous) * durationMs) })
    previous = u
  })
  return steps
}

const positions = new WeakMap<Page, Point>()
const viewports = new WeakMap<Page, Size>()
const FALLBACK_VIEWPORT: Size = { width: 1280, height: 800 }

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const validSize = (size: unknown): size is Size => {
  const { width, height } = (size ?? {}) as Partial<Size>
  return Number.isFinite(width) && Number.isFinite(height) && (width as number) > 0 && (height as number) > 0
}

// Where the last movement made through this module, or recorded with notePointer, left the pointer.
export function pointerAt(page: Page): Point | undefined {
  const point = positions.get(page)
  return point && { ...point }
}

// Records where the pointer is after it was moved some other way; `undefined` when unknown.
export function notePointer(page: Page, point: Point | undefined): void {
  if (point) positions.set(page, { x: point.x, y: point.y })
  else positions.delete(page)
}

// Camoufox contexts have no fixed viewport; the window size decides it. The last measurement
// stands in while the page cannot answer, during a navigation for instance.
export async function viewportOf(page: Page): Promise<Size> {
  try {
    const fixed = page.viewportSize()
    if (validSize(fixed)) return fixed
  } catch {}
  try {
    const measured = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    if (validSize(measured)) {
      viewports.set(page, measured)
      return measured
    }
  } catch {}
  return viewports.get(page) ?? FALLBACK_VIEWPORT
}

// Where a pointer the page has not seen yet comes in from: a short reach from the target,
// inside the window.
function arrival(to: Point, viewport: Size): Point {
  const angle = Math.random() * Math.PI * 2
  const reach = 160 + Math.random() * 280
  return {
    x: clamp(to.x + Math.cos(angle) * reach, 2, viewport.width - 3),
    y: clamp(to.y + Math.sin(angle) * reach, 2, viewport.height - 3),
  }
}

export interface MoveOptions {
  signal?: AbortSignal
  // Upper bound on how long the movement takes, in milliseconds.
  maxMs?: number
  // How many points the path has; by default about one per frame.
  steps?: number
}

// Moves the real mouse to `to`, in viewport pixels, starting where the pointer was left. The page
// sees mousemove and pointermove events along the way, plus over/enter/out/leave as the path
// crosses elements. Longer reaches take longer.
export async function moveMouse(page: Page, to: Point, { signal, maxMs, steps }: MoveOptions = {}): Promise<void> {
  const viewport = await viewportOf(page)
  const from = positions.get(page) ?? arrival(to, viewport)
  const distance = Math.hypot(to.x - from.x, to.y - from.y)
  const limit = Math.max(0, maxMs ?? Number.POSITIVE_INFINITY)
  const duration = Math.min(250 + distance * 0.6 + Math.random() * 250, limit)
  const path = humanPath(from, to, duration, Math.random, {
    wobble: Math.min(12, 2 + distance / 80),
    // About one point per 16ms frame unless the caller chose a count.
    samples: steps ?? Math.max(12, Math.round(duration / 16)),
    even: true,
  })
  // Paced by the clock rather than by adding up pauses: each move is a round trip to the browser,
  // and a pause shorter than a timer tick would be rounded up to one. A pause only waits out what
  // the moves before it have not used, and once maxMs has passed the pointer goes straight to the
  // target.
  const started = Date.now()
  let due = 0
  for (const [index, step] of path.entries()) {
    signal?.throwIfAborted()
    const last = index === path.length - 1
    if (!last && Date.now() - started >= limit) continue
    // Whole pixels inside the window, as a real pointer reports them; the last point is exact.
    const point = last
      ? { x: to.x, y: to.y }
      : {
          x: clamp(Math.round(step.x), 0, viewport.width - 1),
          y: clamp(Math.round(step.y), 0, viewport.height - 1),
        }
    const at = positions.get(page)
    if (point.x !== at?.x || point.y !== at?.y) {
      try {
        await page.mouse.move(point.x, point.y)
      } catch (error) {
        positions.delete(page)
        throw error
      }
      positions.set(page, point)
    }
    due += step.dt
    const wait = Math.min(due, limit) - (Date.now() - started)
    if (wait >= 1) await sleep(wait, signal)
  }
}

// Drifts the pointer through a few points inside `area`, resting briefly at each, for about
// `ms`: the idle moments before an action, when a person's hand is rarely still.
export async function wander(page: Page, area: Box, ms: number, signal?: AbortSignal): Promise<void> {
  const until = Date.now() + ms
  const viewport = await viewportOf(page)
  while (until - Date.now() > 200) {
    const point = {
      x: Math.round(clamp(area.x + area.width * (0.1 + Math.random() * 0.8), 2, viewport.width - 3)),
      y: Math.round(clamp(area.y + area.height * (0.1 + Math.random() * 0.8), 2, viewport.height - 3)),
    }
    await moveMouse(page, point, { signal, maxMs: Math.min(900, (until - Date.now()) * 0.6) })
    await sleep(Math.max(0, Math.min(120 + Math.random() * 380, until - Date.now())), signal)
  }
}
