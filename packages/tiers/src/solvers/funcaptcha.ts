import type { Frame, Locator, Page } from "patchright"
import { RequestBudget, sleep } from "../utils/deadline"
import { isArkoseUrl } from "../utils/detect"
import { askVision, MAX_VISION_IMAGE_BYTES, visionConfigured } from "./vision"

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

const preparedPages = new WeakMap<Page, () => void>()

function forgetPreparation(page: Page): boolean {
  const dispose = preparedPages.get(page)
  preparedPages.delete(page)
  dispose?.()
  return Boolean(dispose)
}

type ArkoseHost = Window & { __trawlArkoseDone?: WindowProxy | false; __trawlArkoseWatch?: boolean }

type Screen =
  | { kind: "home" | "retry" | "other" }
  | { kind: "round"; instruction: string; caption: string; current: number; total: number; key: string }

// Arkose's api.js attaches a hidden enforcement frame as soon as it is set up; only a visible frame
// holds a challenge. Detection also starts listening for the result, so a result posted while other
// solvers run in the same document is kept. Each detection forgets earlier challenge results.
export async function hasFunCaptchaWidget(page: Page, timeoutMs = 5000, signal?: AbortSignal): Promise<boolean> {
  forgetPreparation(page)
  if (timeoutMs <= 0 || signal?.aborted || !visionConfigured()) return false
  const budget = new RequestBudget(timeoutMs, signal)
  let generation = 0
  let prepared = false
  const invalidate = () => {
    generation++
    if (prepared) forgetPreparation(page)
  }
  const dispose = () => {
    page.off("framenavigated", invalidate)
    page.off("close", invalidate)
  }
  page.on("framenavigated", invalidate)
  page.on("close", invalidate)
  try {
    return await budget.run(async () => {
      budget.check()
      let observedGeneration = generation
      await watchCompletion(page, true)
      budget.check()
      while (budget.remaining() > 0) {
        if (generation !== observedGeneration) {
          observedGeneration = generation
          await watchCompletion(page, true)
          budget.check()
          continue
        }
        const visible = await widgetVisible(page)
        budget.check()
        if (generation !== observedGeneration) continue
        if (visible) {
          prepared = true
          preparedPages.set(page, dispose)
          return true
        }
        await sleep(Math.min(200, budget.remaining()), budget.signal)
      }
      return false
    })
  } catch {
    return false
  } finally {
    if (!prepared) dispose()
    budget.dispose()
  }
}

export async function solveFunCaptcha(page: Page, timeoutMs = 45_000, signal?: AbortSignal): Promise<boolean> {
  const prepared = forgetPreparation(page)
  if (timeoutMs <= 0 || signal?.aborted) return false
  if (!visionConfigured()) {
    console.log("[funcaptcha] carousel games need VISION_URL and VISION_MODEL")
    return false
  }
  const budget = new RequestBudget(timeoutMs, signal)
  const deadline = budget.deadline
  let relisten = false
  let completed = false
  const onNavigation = () => {
    relisten = true
    completed = false
  }
  const outcome = async () => {
    budget.check()
    const observed = await isSolved(page)
    budget.check()
    if (relisten) return false
    completed ||= observed
    return completed
  }
  page.on("framenavigated", onNavigation)
  try {
    return await budget.run(async () => {
      budget.check()
      await watchCompletion(page, !prepared)
      budget.check()
      await page
        .waitForSelector(WIDGET_FRAME, { state: "attached", timeout: Math.min(8000, timeoutMs) })
        .then((handle) => handle?.dispose())
      budget.check()
      if (!(await widgetVisible(page))) return false
      budget.check()
      let games = 0
      let unanswered = 0
      let gameSeen = false
      let submitted: { key: string; at: number } | undefined
      let idleSince = Date.now()
      while (Date.now() < deadline) {
        budget.check()
        if (relisten) {
          relisten = false
          await watchCompletion(page, true)
          budget.check()
        }
        if (await outcome()) return true
        const game = await findGameFrame(page, budget.signal)
        budget.check()
        gameSeen ||= Boolean(game)
        const screen = game ? await readScreen(game) : ({ kind: "other" } as const)
        budget.check()
        if (game && screen.kind === "round" && screen.key === submitted?.key) {
          // Wait for the next round instead of paying for the same answer again.
          if (Date.now() - submitted.at > ROUND_ADVANCE_MS) {
            console.log("[funcaptcha] the round did not advance after submitting")
            return false
          }
          await sleep(500, budget.signal)
          continue
        }
        if (game && screen.kind === "home") {
          await press(game.locator(HOME_BUTTON).first(), deadline, budget.signal)
          games++
        } else if (game && screen.kind === "round") {
          if (!(await answerRound(game, screen, deadline, budget.signal))) {
            if (++unanswered >= MAX_UNANSWERED) return false
            await sleep(1000, budget.signal)
            continue
          }
          unanswered = 0
          submitted = { key: screen.key, at: Date.now() }
        } else if (game && screen.kind === "retry") {
          // Arkose grades a game only after its last round; a wrong game ends on a retry screen.
          console.log(`[funcaptcha] game ${games} was not accepted`)
          if (games >= MAX_GAMES) return false
          await press(
            game
              .locator(RETRY_BUTTON)
              .or(game.locator("button", { hasText: RETRY_TEXT }))
              .first(),
            deadline,
            budget.signal,
          )
          games++
        } else if (Date.now() - idleSince > (gameSeen ? GAME_LOAD_MS : GAME_FRAME_MS)) {
          console.log(`[funcaptcha] no carousel challenge appeared${gameSeen ? "" : " (no game frame)"}`)
          return false
        } else {
          await sleep(500, budget.signal)
          continue
        }
        idleSince = Date.now()
        await sleep(1500, budget.signal)
      }
      return await outcome()
    })
  } catch (error) {
    if (!budget.signal.aborted) console.log(`[funcaptcha] error: ${error instanceof Error ? error.message : error}`)
    return false
  } finally {
    page.off("framenavigated", onNavigation)
    budget.dispose()
  }
}

// The iframe integration reports its result to the host page by postMessage only.
async function watchCompletion(page: Page, reset: boolean): Promise<void> {
  await page
    .evaluate(
      ({ reset, selector }) => {
        const host = window as ArkoseHost
        if (reset) host.__trawlArkoseDone = false
        if (host.__trawlArkoseWatch) return
        host.__trawlArkoseWatch = true
        const watchedFrames = new WeakSet<HTMLIFrameElement>()
        window.addEventListener("message", (event) => {
          if (typeof event.data !== "string" || event.data.length > 65_536) return
          try {
            const origin = new URL(event.origin)
            if (origin.protocol !== "https:" || !/(?:^|\.)(?:arkoselabs|funcaptcha)\.com$/i.test(origin.hostname))
              return
            const frames = [...document.querySelectorAll<HTMLIFrameElement>(selector)].filter((frame) => {
              const box = frame.getBoundingClientRect()
              const url = new URL(frame.src, document.baseURI)
              return (
                /^https?:$/.test(url.protocol) &&
                /(?:^|\.)(?:arkoselabs|funcaptcha)\.com$/i.test(url.hostname) &&
                box.width > 10 &&
                box.height > 10 &&
                box.right > 0 &&
                box.bottom > 0 &&
                getComputedStyle(frame).visibility !== "hidden" &&
                frame.checkVisibility?.({ checkOpacity: true, opacityProperty: true }) !== false
              )
            })
            if (frames.length !== 1 || event.source !== frames[0].contentWindow) return
            const { eventId, payload } = JSON.parse(event.data)
            if (
              (eventId === "challenge-complete" || eventId === "challenge-suppressed") &&
              typeof payload?.sessionToken === "string" &&
              payload.sessionToken.length > 0
            ) {
              const frame = frames[0]
              if (!watchedFrames.has(frame)) {
                watchedFrames.add(frame)
                frame.addEventListener("load", () => {
                  if (host.__trawlArkoseDone === frame.contentWindow) host.__trawlArkoseDone = false
                })
              }
              host.__trawlArkoseDone = frame.contentWindow ?? false
            }
          } catch {}
        })
      },
      { reset, selector: WIDGET_FRAME },
    )
    .catch(() => {})
}

// Consume a completion only once; session token fields and navigation are not acceptance.
async function isSolved(page: Page): Promise<boolean> {
  return (await widgetState(page, true)).completed
}

async function widgetVisible(page: Page): Promise<boolean> {
  return (await widgetState(page)).visible
}

function widgetState(page: Page, consumeCompletion = false): Promise<{ visible: boolean; completed: boolean }> {
  return page
    .evaluate(
      ({ selector, consumeCompletion }) => {
        const host = window as ArkoseHost
        const done = host.__trawlArkoseDone
        if (consumeCompletion) host.__trawlArkoseDone = false
        const frames = [...document.querySelectorAll<HTMLIFrameElement>(selector)].filter((frame) => {
          try {
            const url = new URL(frame.src, document.baseURI)
            if (!/^https?:$/.test(url.protocol) || !/(?:^|\.)(?:arkoselabs|funcaptcha)\.com$/i.test(url.hostname))
              return false
            const box = frame.getBoundingClientRect()
            return (
              box.width > 10 &&
              box.height > 10 &&
              box.right > 0 &&
              box.bottom > 0 &&
              getComputedStyle(frame).visibility !== "hidden" &&
              frame.checkVisibility?.({ checkOpacity: true, opacityProperty: true }) !== false
            )
          } catch {
            return false
          }
        })
        return {
          visible: frames.length === 1,
          completed: frames.length === 1 && done === frames[0].contentWindow,
        }
      },
      { selector: WIDGET_FRAME, consumeCompletion },
    )
    .catch(() => ({ visible: false, completed: false }))
}

async function findGameFrame(page: Page, signal: AbortSignal): Promise<Frame | undefined> {
  for (const frame of page.frames()) {
    signal.throwIfAborted()
    if (frame === page.mainFrame() || !isArkoseUrl(frame.url()) || !frame.url().includes("/game-core/")) continue
    const box = await frame
      .frameElement()
      .then(async (element) => {
        try {
          signal.throwIfAborted()
          return await element.boundingBox()
        } finally {
          await element.dispose().catch(() => {})
        }
      })
      .catch(() => null)
    signal.throwIfAborted()
    if (box && box.width > 10 && box.height > 10 && box.x + box.width > 0 && box.y + box.height > 0) return frame
  }
  return undefined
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
  signal.throwIfAborted()
  const strip = await game
    .evaluate(drawCandidates, { total: round.total, timeoutMs: Math.max(0, deadline - Date.now()) })
    .catch(() => undefined)
  signal.throwIfAborted()
  if (!strip) {
    console.log("[funcaptcha] could not read the carousel images")
    return false
  }
  if (strip.length > Math.ceil((MAX_VISION_IMAGE_BYTES * 4) / 3) + 128) return false
  console.log(`[funcaptcha] composite size: ${strip.length} chars`)
  const answer = await askVision(
    Buffer.from(strip.slice(strip.indexOf(",") + 1), "base64"),
    "image/jpeg",
    visionPrompt(round.total),
    `Instruction: "${roundInstruction(round.instruction)}". Reference caption: "${round.caption}".`,
    signal,
    Math.min(VISION_CALL_MAX_MS, deadline - Date.now() - 3000),
  )
  signal.throwIfAborted()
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
      if (!(await press(game.locator(NEXT_ARROW).first(), deadline, signal))) break
      await sleep(300, signal)
    }
    current = await carouselPosition(game)
  }
  if (current !== choice) {
    console.log(`[funcaptcha] the carousel stopped at ${current}, not candidate ${choice}`)
    return false
  }
  return press(game.locator(SUBMIT_BUTTON).first(), deadline, signal)
}

// Hosts that ignore Arkose's resize message leave the controls outside the visible frame.
async function press(control: Locator, deadline: number, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  if (Date.now() >= deadline) return false
  const timeout = () => Math.max(1, Math.min(1000, deadline - Date.now()))
  if (!(await control.count().catch(() => 0))) return false
  signal.throwIfAborted()
  return control.click({ timeout: timeout() }).then(
    () => true,
    () => {
      signal.throwIfAborted()
      if (Date.now() >= deadline) return false
      return control
        .evaluate((element) => (element as HTMLElement).click(), undefined, { timeout: timeout() })
        .then(
          () => true,
          () => false,
        )
    },
  )
}

// Runs in the game frame: every candidate and the reference come from one sprite sheet.
// Limits loading time and canvas allocation without changing the composite layout.
async function drawCandidates({ total, timeoutMs }: { total: number; timeoutMs: number }): Promise<string | undefined> {
  if (!Number.isSafeInteger(total) || timeoutMs <= 0) return
  const option = document.querySelector<HTMLElement>(".answer-frame img")
  const reference = document.querySelector<HTMLElement>(".key-frame-image")
  const source = option && getComputedStyle(option).backgroundImage.match(/url\("(.+)"\)/)?.[1]
  if (!option || !reference || !source || total < 2 || total > 16) return
  const sprite = document.createElement("img")
  // A cross-origin sprite loaded without CORS taints the canvas and toDataURL throws.
  sprite.crossOrigin = "anonymous"
  sprite.src = source
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const ready = await Promise.race([
      sprite.decode().then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      }),
    ])
    if (!ready || sprite.naturalWidth * sprite.naturalHeight > 16_000_000) return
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
    const widthPx = refW + total * (optW + gap)
    const heightPx = Math.max(refH, optH)
    if (
      !Number.isSafeInteger(widthPx) ||
      !Number.isSafeInteger(heightPx) ||
      widthPx <= 0 ||
      heightPx <= 0 ||
      widthPx * heightPx > 4_000_000
    )
      return
    canvas.width = widthPx
    canvas.height = heightPx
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
  } finally {
    clearTimeout(timer)
    sprite.src = ""
  }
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
