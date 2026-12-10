import type { Frame, Locator, Page } from "patchright"
import { sleep } from "../utils/deadline"
import { askVision, visionConfigured } from "./vision"

// Arkose FunCaptcha: answers carousel games (game type 4) with one vision call per round.

const WIDGET_FRAME = 'iframe[src*="arkoselabs.com"], iframe[src*="funcaptcha.com"]'
const HOME_BUTTON = '[data-theme="home.verifyButton"]'
const SUBMIT_BUTTON = "button.button:not(.icon-button)"
const NEXT_ARROW = ".answer-frame .right-arrow"
const TOKEN_FIELDS = 'input[name="fc-token"], #FunCaptcha-Token, input[name="verification-token"], #verification-token'
const MAX_GAMES = 3
const MAX_UNANSWERED = 2
// Proof-of-work and asset loading can hold the game frame blank for several seconds.
const GAME_LOAD_MS = 15_000
const VISION_CALL_MAX_MS = 45_000

const VISION_SYSTEM = `You solve Arkose FunCaptcha carousel puzzles.
The image shows a reference on the left (narrower) and 5 candidates numbered 1-5 in yellow boxes.
Find the ONE candidate that matches the reference according to the instruction.
Common tasks: match rotation, match position, match the character/object.
Reply ONLY with JSON: {"type":"grid","tiles":[N]} where N is the matching candidate (1-5).
If unsure, pick the most visually similar candidate.`

type Screen =
  | { kind: "home" | "retry" | "other" }
  | { kind: "round"; instruction: string; caption: string; current: number; total: number }

export async function hasFunCaptchaWidget(page: Page, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (
      (await page
        .locator(WIDGET_FRAME)
        .count()
        .catch(() => 0)) > 0
    )
      return true
    await sleep(200)
  }
  return false
}

export async function solveFunCaptcha(page: Page, timeoutMs = 45_000, signal?: AbortSignal): Promise<boolean> {
  if (timeoutMs <= 0 || signal?.aborted) return false
  const deadline = Date.now() + timeoutMs
  const budget = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
  try {
    await page.waitForSelector(WIDGET_FRAME, { state: "attached", timeout: Math.min(8000, timeoutMs) })
    await watchCompletion(page)
    let games = 0
    let unanswered = 0
    let idleSince = Date.now()
    while (Date.now() < deadline) {
      if (await isSolved(page)) {
        console.log("[funcaptcha] solved ✓")
        return true
      }
      const game = page.frames().find((frame) => frame.url().includes("/game-core/"))
      const screen = game ? await readScreen(game) : ({ kind: "other" } as const)
      if (game && screen.kind === "home") {
        await press(game.locator(HOME_BUTTON)).catch(() => {})
        games++
      } else if (game && screen.kind === "round") {
        if (!visionConfigured()) {
          console.log("[funcaptcha] carousel needs VISION_URL and VISION_MODEL")
          return false
        }
        if (!(await answerRound(game, screen, deadline, budget))) {
          if (++unanswered >= MAX_UNANSWERED) return false
          continue
        }
        unanswered = 0
      } else if (game && screen.kind === "retry") {
        // Arkose grades a game only after its last round; a wrong game ends on a retry screen.
        console.log(`[funcaptcha] game ${games} was not accepted`)
        if (games >= MAX_GAMES) return false
        await press(game.locator(SUBMIT_BUTTON).first()).catch(() => {})
        games++
      } else if (Date.now() - idleSince > GAME_LOAD_MS) {
        console.log("[funcaptcha] no carousel challenge appeared")
        return false
      } else {
        await sleep(500, budget)
        continue
      }
      idleSince = Date.now()
      await sleep(1500, budget)
    }
    return await isSolved(page)
  } catch (error) {
    if (!budget.aborted) console.log(`[funcaptcha] error: ${error instanceof Error ? error.message : error}`)
    return false
  }
}

// The iframe integration reports its result to the host page by postMessage only.
async function watchCompletion(page: Page): Promise<void> {
  await page.evaluate(() => {
    const host = window as Window & { __trawlArkoseDone?: boolean; __trawlArkoseWatch?: boolean }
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
  })
}

function isSolved(page: Page): Promise<boolean> {
  return page
    .evaluate((selector) => {
      if ((window as Window & { __trawlArkoseDone?: boolean }).__trawlArkoseDone) return true
      return [...document.querySelectorAll<HTMLInputElement>(selector)].some((input) => input.value.includes("|r="))
    }, TOKEN_FIELDS)
    .catch(() => false)
}

async function readScreen(game: Frame): Promise<Screen> {
  const read = () =>
    game
      .evaluate(
        ({ home, submit }): Screen => {
          const shown = (element: Element | null) => element instanceof HTMLElement && element.offsetParent !== null
          if (shown(document.querySelector(home))) return { kind: "home" }
          const option = document.querySelector(".answer-frame img")
          const pips = document
            .querySelector(".pip-container")
            ?.getAttribute("aria-label")
            ?.match(/(\d+)\s*\/\s*(\d+)/)
          if (shown(option) && shown(document.querySelector(".key-frame-image")) && pips)
            return {
              kind: "round",
              instruction: document.querySelector("h2")?.textContent?.trim() ?? "",
              caption: document.querySelector(".key-frame-text")?.textContent?.trim() ?? "",
              current: Number(pips[1]),
              total: Number(pips[2]),
            }
          return shown(document.querySelector(submit)) ? { kind: "retry" } : { kind: "other" }
        },
        { home: HOME_BUTTON, submit: SUBMIT_BUTTON },
      )
      .catch((): Screen => ({ kind: "other" }))
  const first = await read()
  if (first.kind !== "retry") return first
  // A round swap briefly shows the submit button without the carousel.
  await sleep(1000)
  return read()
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
    VISION_SYSTEM,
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
  for (let left = arrowPresses(round.current, choice, round.total); left > 0; left--) {
    await press(game.locator(NEXT_ARROW))
    await sleep(300, signal)
  }
  await press(game.locator(SUBMIT_BUTTON).first())
  return true
}

// Hosts that ignore Arkose's resize message leave the controls outside the visible frame.
async function press(control: Locator): Promise<void> {
  await control.click({ timeout: 1000 }).catch(() => control.evaluate((element) => (element as HTMLElement).click()))
}

// Runs in the game frame: every candidate and the reference come from one sprite sheet.
// Scales down to ~50% and uses low JPEG quality to stay under vision model size limits.
async function drawCandidates(total: number): Promise<string | undefined> {
  const option = document.querySelector<HTMLElement>(".answer-frame img")
  const reference = document.querySelector<HTMLElement>(".key-frame-image")
  const source = option && getComputedStyle(option).backgroundImage.match(/url\("(.+)"\)/)?.[1]
  if (!option || !reference || !source || total < 2 || total > 16) return
  const sprite = document.createElement("img")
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
  return heading.replace(/\s*\(\d+\s*\/\s*\d+\)\s*$/, "").trim()
}

// The right arrow wraps from the last candidate back to the first.
export function arrowPresses(current: number, target: number, total: number): number {
  return (((target - current) % total) + total) % total
}
