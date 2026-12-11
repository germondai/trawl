// CaptchaFox solver.
//
// CaptchaFox scores the visitor from browser signals, pointer behavior and a proof-of-work
// step. api.js renders each widget inline in the host page, either into every
// .captchafox[data-sitekey] or through captchafox.render(), as a #cf-widget-<id> root that
// holds a role="checkbox" .cf-checkbox and a hidden cf-captcha-response field. A visible
// widget runs its check when the checkbox is clicked; an invisible one (data-mode="hidden")
// starts on load with data-start="auto", or on captchafox.execute(). A visitor it distrusts
// gets a slide, select, paint or audio puzzle instead, which this solver does not attempt.
// The widget writes its token to the cf-captcha-response field, and only a token there
// counts as solved.
//
// page.evaluate runs in an isolated world under Camoufox, where the page's captchafox global
// is not visible: read state from the DOM and call the API through mw: evaluation.

import type { Page } from "patchright"
import { sleep } from "../utils/deadline"

const WIDGET_ROOT = '[id^="cf-widget-"]'
const RESPONSE = '[name="cf-captcha-response"]'
// The documented container (rendered or not yet), or a widget rendered with captchafox.render().
const WIDGET = `.captchafox[data-sitekey], ${WIDGET_ROOT} > ${RESPONSE}`
const CHECKBOX = `${WIDGET_ROOT} .cf-checkbox[role="checkbox"]`
// Leave room for a slow proof-of-work step; the caller's budget still bounds the wait.
const MAX_VERIFY_WAIT_MS = 30_000
// Detection can see the container before api.js has rendered the checkbox into it.
const CHECKBOX_WAIT_MS = 8000
const POLL_MS = 500

// CaptchaFox scores the pointer. A press that lands the instant the widget appears, dead
// centre and released at once, is a tell; people take a few seconds and aim loosely.
const CHECKBOX_SETTLE_MS = 4000
const CHECKBOX_AIM_X = 0.3
const CHECKBOX_AIM_Y = 0.25
const PRESS_HOLD_MS: [number, number] = [60, 120]

const jitter = (min: number, max: number) => min + Math.random() * (max - min)
// Sum of two uniforms: values cluster around the centre like a hand aiming at a target.
const centered = () => Math.random() + Math.random() - 1

export async function hasCaptchaFoxWidget(page: Page, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  do {
    if (
      await page
        .locator(WIDGET)
        .count()
        .catch(() => 0)
    )
      return true
    await sleep(Math.min(200, Math.max(0, deadline - Date.now())))
  } while (Date.now() < deadline)
  return false
}

async function readToken(page: Page): Promise<string | undefined> {
  return page
    .evaluate((selector) => {
      for (const field of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(selector))
        if (field.value.length > 10) return field.value
      return undefined
    }, RESPONSE)
    .catch(() => undefined)
}

// Moves to the point (Camoufox humanizes the path), pauses, then presses for a human-length hold.
async function humanClick(page: Page, x: number, y: number, signal?: AbortSignal): Promise<void> {
  const r = Math.random()
  await page.mouse.move(x, y)
  await sleep(40 + 220 * r * r, signal)
  await page.mouse.down()
  try {
    await sleep(jitter(PRESS_HOLD_MS[0], PRESS_HOLD_MS[1]), signal)
  } finally {
    await page.mouse.up().catch(() => {})
  }
}

// Waits until api.js has rendered the checkbox, lets the page settle, scrolls the checkbox into
// view (the mouse cannot press outside the viewport) and presses it. Locator boxes are in page
// coordinates, which is what page.mouse expects.
async function clickCheckbox(page: Page, until: number, deadline: number, signal?: AbortSignal): Promise<boolean> {
  const checkbox = page.locator(CHECKBOX).first()
  while (!(await checkbox.isVisible().catch(() => false))) {
    if (Date.now() >= until) return false
    await sleep(Math.min(POLL_MS, Math.max(0, until - Date.now())), signal)
  }
  const sinceLoad = await page.evaluate(() => performance.now()).catch(() => undefined)
  const settle = Math.max(0, CHECKBOX_SETTLE_MS - (sinceLoad ?? CHECKBOX_SETTLE_MS))
  // Never let the pause eat more than a quarter of what is left for the whole solve.
  await sleep(Math.min(settle + jitter(600, 1400), Math.max(0, (deadline - Date.now()) / 4)), signal)
  const timeout = Math.max(1, Math.min(2000, deadline - Date.now()))
  await checkbox.scrollIntoViewIfNeeded({ timeout }).catch(() => {})
  const box = await checkbox.boundingBox({ timeout }).catch(() => null)
  if (!box || box.width <= 0 || box.height <= 0) return false
  await humanClick(
    page,
    box.x + box.width / 2 + centered() * box.width * CHECKBOX_AIM_X,
    box.y + box.height / 2 + centered() * box.height * CHECKBOX_AIM_Y,
    signal,
  )
  return true
}

// Starts an invisible widget. Camoufox's mw: prefix runs the call in the page's realm, where the
// captchafox global lives, without weakening the page CSP.
async function executeInvisible(page: Page): Promise<boolean> {
  return page
    .evaluate<boolean>(
      `mw:(() => {
        try {
          const api = window.captchafox
          if (!api || typeof api.execute !== "function") return false
          Promise.resolve(api.execute()).catch(() => {})
          return true
        } catch {
          return false
        }
      })()`,
    )
    .then((started) => started === true)
    .catch(() => false)
}

export async function solveCaptchaFox(page: Page, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  if (timeoutMs <= 0 || signal?.aborted) return false
  const deadline = Date.now() + timeoutMs
  try {
    if (await readToken(page)) {
      console.log("[captchafox] token already present")
      return true
    }

    const config = await page
      .evaluate(() => {
        const el = document.querySelector<HTMLElement>(".captchafox[data-sitekey]")
        return { mode: el?.dataset.mode, start: el?.dataset.start }
      })
      .catch(() => undefined)
    // An auto-starting widget is already running its check; starting it again could restart it.
    if (config?.start === "auto") console.log("[captchafox] waiting for the auto-started check")
    else if (
      config?.mode !== "hidden" &&
      (await clickCheckbox(page, Math.min(deadline, Date.now() + CHECKBOX_WAIT_MS), deadline, signal))
    )
      console.log("[captchafox] clicked checkbox")
    else if (await executeInvisible(page)) console.log("[captchafox] started invisible check")
    else {
      console.log("[captchafox] no checkbox and execute() is unavailable")
      return false
    }

    const verifyDeadline = Math.min(deadline, Date.now() + MAX_VERIFY_WAIT_MS)
    while (Date.now() < verifyDeadline && !signal?.aborted) {
      const token = await readToken(page)
      if (token) {
        console.log(`[captchafox] solved (token ${token.length} chars)`)
        return true
      }
      await sleep(Math.min(POLL_MS, Math.max(0, verifyDeadline - Date.now())), signal)
    }
    console.log("[captchafox] no token before the deadline")
  } catch {
    // An abort, a navigation or a spent budget is not a solution.
  }
  return false
}
