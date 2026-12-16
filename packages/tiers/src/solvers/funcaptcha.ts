import type { Frame, Locator, Page } from "patchright"
import { sleep } from "../utils/deadline"
import { askVision, visionConfigured } from "./vision"

// Arkose FunCaptcha: answers carousel games (game type 4) with one vision call per round.

const WIDGET_FRAME = 'iframe[src*="arkoselabs.com"], iframe[src*="funcaptcha.com"]'
const HOME_BUTTON = '[data-theme="home.verifyButton"]'
const SUBMIT_BUTTON = "button.button:not(.icon-button)"
const NEXT_ARROW = ".answer-frame .right-arrow"
const PIPS = ".pip-container"
// A submit button without a carousel can also be a round that is still loading, so the retry
// screen is recognised only by its own control.
const RETRY_BUTTON =
  'button[data-theme*="retry" i], button[data-theme*="tryagain" i], button[data-theme*="try_again" i]'
const RETRY_TEXT = /^\s*(?:try again|retry)\s*$/i
const ROUND_COUNTER = /\s*\((\d+)\s*\/\s*(\d+)\)\s*$/
const MAX_GAMES = 3
const MAX_UNANSWERED = 2
// Without any game frame the enforcement is passive or suppressed; a game frame can stay blank
// for several seconds while it runs proof-of-work and loads assets.
const GAME_FRAME_MS = 8000
const GAME_LOAD_MS = 15_000
// A submitted round still on screen after this long did not take.
const ROUND_ADVANCE_MS = 8000
const VISION_CALL_MAX_MS = 45_000

export function visionPrompt(total: number): string {
  return `You solve Arkose FunCaptcha carousel puzzles.
The image shows a reference on the left (narrower) and ${total} candidates numbered 1-${total} in yellow boxes.
Find the ONE candidate that matches the reference according to the instruction.
Common tasks: match rotation, match position, match the character/object.
Reply ONLY with JSON: {"type":"grid","tiles":[N]} where N is the matching candidate (1-${total}).
If unsure, pick the most visually similar candidate.`
}

type ArkoseHost = Window & { __trawlArkoseDone?: boolean; __trawlArkoseWatch?: boolean }

type Screen =
  | { kind: "home" | "retry" | "other" }
  | { kind: "round"; instruction: string; caption: string; current: number; total: number; key: string }

// Arkose's api.js attaches a hidden enforcement frame as soon as it is set up; only a visible frame
// holds a challenge. Detection also starts listening for the result, so a result posted while other
// solvers run is kept, and forgets the result of an earlier challenge on a kept page.
export async function hasFunCaptchaWidget(page: Page, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  await watchCompletion(page, true)
  while (Date.now() < deadline) {
    if (await widgetVisible(page)) return true
    await sleep(200)
  }
  return false
}

export async function solveFunCaptcha(page: Page, timeoutMs = 45_000, signal?: AbortSignal): Promise<boolean> {
  if (timeoutMs <= 0 || signal?.aborted) return false
  if (!visionConfigured()) {
    console.log("[funcaptcha] carousel games need VISION_URL and VISION_MODEL")
    return false
  }
  const deadline = Date.now() + timeoutMs
  const budget = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
  // A site can submit or redirect from Arkose's completion callback, which takes the in-page result
  // with the old document. A main-frame navigation after the last round is that completion.
  let awaitingVerdict = false
  let completedByNavigation = false
  let relisten = false
  const onNavigation = (frame: Frame) => {
    if (frame !== page.mainFrame()) return
    if (awaitingVerdict) completedByNavigation = true
    else relisten = true
  }
  const outcome = async () => {
    const done = completedByNavigation || (await isSolved(page))
    if (done) console.log("[funcaptcha] solved ✓")
    return done
  }
  page.on("framenavigated", onNavigation)
  try {
    await page.waitForSelector(WIDGET_FRAME, { state: "attached", timeout: Math.min(8000, timeoutMs) })
    await watchCompletion(page, false)
    let games = 0
    let unanswered = 0
    let gameSeen = false
    let submitted: { key: string; at: number } | undefined
    let idleSince = Date.now()
    while (Date.now() < deadline) {
      if (await outcome()) return true
      if (relisten) {
        relisten = false
        await watchCompletion(page, false)
      }
      const game = page.frames().find((frame) => frame.url().includes("/game-core/"))
      gameSeen ||= Boolean(game)
      const screen = game ? await readScreen(game) : ({ kind: "other" } as const)
      if (game && screen.kind === "round" && screen.key === submitted?.key) {
        // Wait for the next round instead of paying for the same answer again.
        if (Date.now() - submitted.at > ROUND_ADVANCE_MS) {
          console.log("[funcaptcha] the round did not advance after submitting")
          return false
        }
        await sleep(500, budget)
        continue
      }
      if (game && screen.kind === "home") {
        awaitingVerdict = false
        await press(game.locator(HOME_BUTTON).first(), deadline)
        games++
      } else if (game && screen.kind === "round") {
        awaitingVerdict = false
        if (!(await answerRound(game, screen, deadline, budget))) {
          if (++unanswered >= MAX_UNANSWERED) return false
          await sleep(1000, budget)
          continue
        }
        unanswered = 0
        submitted = { key: screen.key, at: Date.now() }
        const progress = roundProgress(screen.instruction)
        awaitingVerdict = !progress || progress.index >= progress.count
      } else if (game && screen.kind === "retry") {
        // Arkose grades a game only after its last round; a wrong game ends on a retry screen.
        awaitingVerdict = false
        console.log(`[funcaptcha] game ${games} was not accepted`)
        if (games >= MAX_GAMES) return false
        await press(
          game
            .locator(RETRY_BUTTON)
            .or(game.locator("button", { hasText: RETRY_TEXT }))
            .first(),
          deadline,
        )
        games++
      } else if (Date.now() - idleSince > (gameSeen ? GAME_LOAD_MS : GAME_FRAME_MS)) {
        console.log(`[funcaptcha] no carousel challenge appeared${gameSeen ? "" : " (no game frame)"}`)
        return false
      } else {
        await sleep(500, budget)
        continue
      }
      idleSince = Date.now()
      await sleep(1500, budget)
    }
    return await outcome()
  } catch (error) {
    if (!budget.aborted) console.log(`[funcaptcha] error: ${error instanceof Error ? error.message : error}`)
    // The budget can run out inside a wait after Arkose has already accepted the last round.
    return !signal?.aborted && (await outcome())
  } finally {
    page.off("framenavigated", onNavigation)
  }
}

// The iframe integration reports its result to the host page by postMessage only.
async function watchCompletion(page: Page, reset: boolean): Promise<void> {
  await page
    .evaluate((reset) => {
      const host = window as ArkoseHost
      if (reset) host.__trawlArkoseDone = false
      if (host.__trawlArkoseWatch) return
      host.__trawlArkoseWatch = true
      window.addEventListener("message", (event) => {
        if (!/^https:\/\/[^/]+\.(arkoselabs|funcaptcha)\.com$/.test(event.origin) || typeof event.data !== "string")
          return
        try {
          const { eventId, payload } = JSON.parse(event.data)
          if ((eventId === "challenge-complete" || eventId === "challenge-suppressed") && payload?.sessionToken)
            host.__trawlArkoseDone = true
        } catch {}
      })
    }, reset)
    .catch(() => {})
}

// The token fields hold the session token from the moment the widget loads, so only Arkose's own
// completion message is proof of a passed challenge.
function isSolved(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as ArkoseHost).__trawlArkoseDone === true).catch(() => false)
}

function widgetVisible(page: Page): Promise<boolean> {
  return page
    .evaluate(
      (selector) =>
        [...document.querySelectorAll(selector)].some((frame) => {
          const box = frame.getBoundingClientRect()
          return (
            box.width > 10 &&
            box.height > 10 &&
            box.right > 0 &&
            box.bottom > 0 &&
            getComputedStyle(frame).visibility !== "hidden" &&
            frame.checkVisibility?.({ checkOpacity: true, opacityProperty: true }) !== false
          )
        }),
      WIDGET_FRAME,
    )
    .catch(() => false)
}

function readScreen(game: Frame): Promise<Screen> {
  return game
    .evaluate(
      ({ home, pips, retry, retryText }): Screen => {
        const shown = (element: Element | null) => element instanceof HTMLElement && element.offsetParent !== null
        if (shown(document.querySelector(home))) return { kind: "home" }
        const option = document.querySelector<HTMLElement>(".answer-frame img")
        const position = document
          .querySelector(pips)
          ?.getAttribute("aria-label")
          ?.match(/(\d+)\s*\/\s*(\d+)/)
        if (option && shown(option) && shown(document.querySelector(".key-frame-image")) && position) {
          const instruction = document.querySelector("h2")?.textContent?.trim() ?? ""
          return {
            kind: "round",
            instruction,
            caption: document.querySelector(".key-frame-text")?.textContent?.trim() ?? "",
            current: Number(position[1]),
            total: Number(position[2]),
            // Every round loads its own sprite; the instruction alone can repeat.
            key: `${instruction}|${getComputedStyle(option).backgroundImage.slice(-160)}`,
          }
        }
        const again = new RegExp(retryText, "i")
        const retrying = [...document.querySelectorAll("button")].some(
          (button) => shown(button) && (button.matches(retry) || again.test(button.textContent ?? "")),
        )
        return { kind: retrying ? "retry" : "other" }
      },
      { home: HOME_BUTTON, pips: PIPS, retry: RETRY_BUTTON, retryText: RETRY_TEXT.source },
    )
    .catch((): Screen => ({ kind: "other" }))
}

function carouselPosition(game: Frame): Promise<number> {
  return game
    .evaluate(
      (pips) =>
        Number(
          document
            .querySelector(pips)
            ?.getAttribute("aria-label")
            ?.match(/(\d+)\s*\/\s*\d+/)?.[1] ?? 0,
        ),
      PIPS,
    )
    .catch(() => 0)
}

async function answerRound(
  game: Frame,
  round: Extract<Screen, { kind: "round" }>,
  deadline: number,
  signal: AbortSignal,
): Promise<boolean> {
  const strip = await game.evaluate(drawCandidates, round.total).catch(() => undefined)
  if (!strip) {
    console.log("[funcaptcha] could not read the carousel images")
    return false
  }
  console.log(`[funcaptcha] composite size: ${strip.length} chars`)
  const answer = await askVision(
    Buffer.from(strip.slice(strip.indexOf(",") + 1), "base64"),
    "image/jpeg",
    visionPrompt(round.total),
    `Instruction: "${roundInstruction(round.instruction)}". Reference caption: "${round.caption}".`,
    signal,
    Math.min(VISION_CALL_MAX_MS, deadline - Date.now() - 3000),
  )
  const choice = answer?.type === "grid" && answer.tiles.length === 1 ? answer.tiles[0] : 0
  if (choice < 1 || choice > round.total) {
    console.log(`[funcaptcha] no usable answer for "${round.instruction.slice(0, 80)}"`)
    return false
  }
  console.log(`[funcaptcha] ${round.instruction.slice(0, 80)}: candidate ${choice}/${round.total}`)
  // A press that did not land would submit another candidate, so confirm the position first.
  let current = round.current
  for (let pass = 0; pass < 2 && current !== choice; pass++) {
    for (let left = arrowPresses(current, choice, round.total); left > 0; left--) {
      if (!(await press(game.locator(NEXT_ARROW).first(), deadline))) break
      await sleep(300, signal)
    }
    current = await carouselPosition(game)
  }
  if (current !== choice) {
    console.log(`[funcaptcha] the carousel stopped at ${current}, not candidate ${choice}`)
    return false
  }
  return press(game.locator(SUBMIT_BUTTON).first(), deadline)
}

// Hosts that ignore Arkose's resize message leave the controls outside the visible frame.
async function press(control: Locator, deadline: number): Promise<boolean> {
  const timeout = () => Math.max(1, Math.min(1000, deadline - Date.now()))
  if (!(await control.count().catch(() => 0))) return false
  return control.click({ timeout: timeout() }).then(
    () => true,
    () =>
      control
        .evaluate((element) => (element as HTMLElement).click(), undefined, { timeout: timeout() })
        .then(
          () => true,
          () => false,
        ),
  )
}

// Runs in the game frame: every candidate and the reference come from one sprite sheet.
// Scales down to ~50% and uses low JPEG quality to stay under vision model size limits.
async function drawCandidates(total: number): Promise<string | undefined> {
  const option = document.querySelector<HTMLElement>(".answer-frame img")
  const reference = document.querySelector<HTMLElement>(".key-frame-image")
  const source = option && getComputedStyle(option).backgroundImage.match(/url\("(.+)"\)/)?.[1]
  if (!option || !reference || !source || total < 2 || total > 16) return
  const sprite = document.createElement("img")
  // A cross-origin sprite loaded without CORS taints the canvas and toDataURL throws.
  sprite.crossOrigin = "anonymous"
  sprite.src = source
  await sprite.decode()
  const offset = (element: HTMLElement) =>
    getComputedStyle(element)
      .backgroundPosition.split(" ")
      .map((value) => -Number.parseFloat(value))
  const [referenceX, referenceY] = offset(reference)
  const optionY = offset(option)[1]
  const { offsetWidth: width, offsetHeight: height } = option
  const scale = 0.75
  const gap = Math.round(10 * scale)
  const refW = Math.round(reference.offsetWidth * scale)
  const refH = Math.round(reference.offsetHeight * scale)
  const optW = Math.round(width * scale)
  const optH = Math.round(height * scale)
  const canvas = document.createElement("canvas")
  canvas.width = refW + total * (optW + gap)
  canvas.height = Math.max(refH, optH)
  const context = canvas.getContext("2d")
  if (!context) return
  context.fillStyle = "#fff"
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.drawImage(sprite, referenceX, referenceY, reference.offsetWidth, reference.offsetHeight, 0, 0, refW, refH)
  context.font = "bold 18px sans-serif"
  for (let index = 0; index < total; index++) {
    const x = refW + gap + index * (optW + gap)
    context.drawImage(sprite, index * width, optionY, width, height, x, 0, optW, optH)
    context.fillStyle = "#ff0"
    context.fillRect(x, 0, 24, 24)
    context.fillStyle = "#000"
    context.fillText(String(index + 1), x + 6, 18)
  }
  return canvas.toDataURL("image/jpeg", 0.7)
}

export function roundInstruction(heading: string): string {
  return heading.replace(ROUND_COUNTER, "").trim()
}

/** The game's round counter from the heading, e.g. "(2 / 3)"; absent on single-round games. */
export function roundProgress(heading: string): { index: number; count: number } | undefined {
  const counter = ROUND_COUNTER.exec(heading)
  return counter ? { index: Number(counter[1]), count: Number(counter[2]) } : undefined
}

// The right arrow wraps from the last candidate back to the first.
export function arrowPresses(current: number, target: number, total: number): number {
  return (((target - current) % total) + total) % total
}
