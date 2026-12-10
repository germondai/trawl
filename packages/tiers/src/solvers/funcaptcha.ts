import { sleep } from "../utils/deadline"
// Arkose FunCaptcha solver: behavior-based auto-pass, then vision model for challenges.
//
// Flow:
//   1. Click the challenge button to start. With good fingerprint/IP (Camoufox),
//      FunCaptcha may auto-pass ("suppressed") without showing a puzzle.
//   2. If a visual challenge appears, use vision model to solve it.
//   3. Audio mode exists but requires semantic understanding (not simple digits).
//
// Challenge types:
//   - Rotation (game type 1): Rotate image to correct orientation
//   - Tiles (game type 3): Pick one of 6 tiles matching the prompt
//   - Match (game type 4): Select image matching the reference
//   - 3D/Ball: Rotate 3D object to match target
//   - Audio: Semantic "odd one out" challenges (e.g., which animal doesn't belong)

import type { Frame, Page } from "patchright"
import { askVision, askVisionRaw, type VisionAnswer, visionConfigured } from "./vision"

const VISION_SYSTEM = `You are solving an Arkose FunCaptcha visual puzzle. Analyze the screenshot and return a JSON object with your answer. Be precise with coordinates.`

// Arkose FunCaptcha iframe detection
const WIDGET_FRAME = 'iframe[src*="arkoselabs.com"], iframe[src*="funcaptcha.com"]'

/** Detect if an Arkose FunCaptcha widget is present on the page. */
export async function hasFunCaptchaWidget(page: Page, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = await page
      .evaluate(() => {
        // Check for FunCaptcha iframes
        const iframes = document.querySelectorAll("iframe")
        for (const iframe of iframes) {
          const src = iframe.src || ""
          if (src.includes("arkoselabs.com") || src.includes("funcaptcha.com")) {
            return true
          }
        }

        // Check for FunCaptcha scripts
        const scripts = document.querySelectorAll("script")
        for (const script of scripts) {
          const src = script.src || ""
          if (src.includes("arkoselabs.com") || src.includes("funcaptcha.com")) {
            return true
          }
        }

        // Check for global FunCaptcha objects
        const w = window as typeof window & {
          ArkoseEnforcement?: unknown
          FunCaptcha?: unknown
          arkose?: unknown
        }
        if (w.ArkoseEnforcement || w.FunCaptcha || w.arkose) {
          return true
        }

        // Check for FunCaptcha-specific elements
        if (
          document.querySelector('[data-callback*="arkose"]') ||
          document.querySelector('[id*="funcaptcha"]') ||
          document.querySelector('[class*="funcaptcha"]') ||
          document.querySelector('[id*="arkose"]') ||
          document.querySelector('[class*="arkose"]')
        ) {
          return true
        }

        return false
      })
      .catch(() => false)
    if (found) return true
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}
const CHALLENGE_FRAME = 'iframe[src*="arkoselabs.com"][src*="fc/"], iframe[src*="funcaptcha.com"][src*="fc/"]'

// Selectors within the FunCaptcha challenge UI
const START_BUTTON = 'button[data-theme="home"], #home button, .sc-game__button, button.button, .sc-d5trka-0'
const VERIFY_BUTTON = 'button[data-theme="submit"], #verify button, .fc-button--submit, button.button, .sc-d5trka-0'
const SUBMIT_BUTTON = 'button:has-text("Submit"), button:has-text("Lähetä"), button:has-text("Vahvista")'
const AUDIO_BUTTON = 'button[aria-label="Audio Challenge"], .audio-challenge-button'
const AUDIO_INPUT = 'input[aria-label="Audio response"], input.audio-response'
const AUDIO_PLAY = 'button[aria-label="Play audio"], .audio-play-button'
const REFRESH_BUTTON = 'button[aria-label="Refresh"], .refresh-button'

// Image challenge selectors
const CHALLENGE_IMAGE = ".challenge-image, .fc-game__image, .image-challenge"
const TILE_BUTTONS = ".tile, .fc-game__tile, [role='button'][data-index]"
const ROTATION_DIAL = ".rotation-dial, .fc-game__dial, .dial-container"

// Arrow navigation selectors (for orbit-type challenges)
const ARROW_LEFT = '[aria-label*="edelliseen"], [aria-label*="previous"], .left-arrow, .le'
const ARROW_RIGHT = '[aria-label*="seuraavaan"], [aria-label*="next"], .right-arrow, .ri'

const MAX_ATTEMPTS = 5
const MAX_AUDIO_ATTEMPTS = 3

export async function solveFunCaptcha(page: Page, timeoutMs = 45_000, signal?: AbortSignal): Promise<boolean> {
  if (timeoutMs <= 0 || signal?.aborted) return false
  const deadline = Date.now() + timeoutMs
  signal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, timeoutMs))])
    : AbortSignal.timeout(Math.max(1, timeoutMs))

  try {
    // Wait for FunCaptcha iframe to appear
    const hasWidget = await page
      .waitForSelector(WIDGET_FRAME, {
        timeout: Math.max(1, Math.min(8000, deadline - Date.now())),
        state: "attached",
      })
      .then(() => true)
      .catch(() => false)
    if (!hasWidget) return false

    console.log("[funcaptcha] widget detected")

    // Check if already solved (suppressed)
    if (await isSolved(page)) {
      console.log("[funcaptcha] auto-passed (suppressed) ✓")
      return true
    }

    // First, try to click the widget to trigger the challenge
    await clickWidgetToStart(page, deadline, signal)
    await sleep(1000, signal)

    // Now try to find the challenge frame
    const frame = await getChallengeFrame(page, deadline)
    if (!frame) {
      console.log("[funcaptcha] no challenge frame found")
      return false
    }
    console.log(`[funcaptcha] found frame: ${frame.url().slice(0, 80)}...`)

    // Click start/verify button inside the challenge frame if present
    await clickStart(frame, deadline, signal)

    // Wait for challenge content to load (not just spinner)
    await waitForChallengeContent(frame, deadline, signal)

    // Check if suppressed after clicking start
    if (await isSolved(page)) {
      console.log("[funcaptcha] suppressed after start ✓")
      return true
    }

    // Detect challenge type and solve
    for (let attempt = 0; attempt < MAX_ATTEMPTS && Date.now() < deadline && !signal.aborted; attempt++) {
      if (await isSolved(page)) {
        console.log("[funcaptcha] solved ✓")
        return true
      }

      const challengeType = await detectChallengeType(frame)
      console.log(`[funcaptcha] attempt ${attempt + 1}: challenge type = ${challengeType}`)

      let success = false
      switch (challengeType) {
        case "rotation":
          success = await solveRotation(page, frame, deadline, signal)
          break
        case "tiles":
          success = await solveTiles(page, frame, deadline, signal)
          break
        case "match":
          success = await solveMatch(page, frame, deadline, signal)
          break
        case "orbit":
          success = await solveOrbit(page, frame, deadline, signal)
          break
        case "audio":
          success = await solveAudio(frame, deadline, signal)
          break
        default:
          // Try vision model on unknown challenges
          if (visionConfigured()) {
            success = await solveWithVision(page, frame, deadline, signal)
          } else {
            // Try audio as fallback
            const hasAudio = await frame
              .locator(AUDIO_BUTTON)
              .isVisible()
              .catch(() => false)
            if (hasAudio) {
              await frame
                .locator(AUDIO_BUTTON)
                .click({ timeout: 2000 })
                .catch(() => {})
              await sleep(500, signal)
              success = await solveAudio(frame, deadline, signal)
            }
          }
          break
      }

      if (success) {
        // Click verify/submit button
        await clickVerify(frame, signal)
        await sleep(1000, signal)

        if (await isSolved(page)) {
          console.log("[funcaptcha] solved ✓")
          return true
        }
      }

      // Check for failure indicators and refresh if needed
      const failed = await frame
        .locator('text="Try again", text="Incorrect"')
        .isVisible()
        .catch(() => false)
      if (failed) {
        console.log(`[funcaptcha] attempt ${attempt + 1} failed, refreshing...`)
        await frame
          .locator(REFRESH_BUTTON)
          .click({ timeout: 2000 })
          .catch(() => {})
        await sleep(1000, signal)
      }
    }

    return await isSolved(page)
  } catch (error) {
    console.log(`[funcaptcha] error: ${error instanceof Error ? error.message : error}`)
    return false
  }
}

async function getChallengeFrame(page: Page, deadline: number): Promise<Frame | null> {
  // Wait for any arkoselabs frame to appear
  await page
    .waitForSelector(CHALLENGE_FRAME, {
      timeout: Math.max(1, Math.min(5000, deadline - Date.now())),
      state: "attached",
    })
    .catch(() => null)

  // FunCaptcha uses nested iframes. The actual game is in the deepest frame.
  // Frame chain: main -> iframe.arkoselabs.com -> client-api.../enforcement -> client-api.../game-core
  // We need the game-core frame which has the actual challenge content.

  // Wait up to 15 seconds for the game-core frame to appear (POW may load first)
  const maxWait = Math.min(15000, deadline - Date.now())
  const checkInterval = 500
  let waited = 0

  while (waited < maxWait) {
    const frames = page.frames()

    // Log frame URLs on first check for debugging
    if (waited === 0) {
      console.log(`[funcaptcha] frames found: ${frames.length}`)
      for (const f of frames) {
        const url = f.url()
        console.log(`[funcaptcha] frame: ${url.slice(0, 80)}`)
      }
    }

    // First, look for the game-core frame (deepest, has actual game)
    for (const f of frames) {
      const url = f.url()
      if (url.includes("game-core") || url.includes("fc/assets/ec-game")) {
        console.log("[funcaptcha] found game-core frame")
        return f
      }
    }

    // If we have POW/enforcement frames but no game-core, try clicking start buttons
    if (waited > 0 && waited % 2000 === 0) {
      for (const f of frames) {
        const url = f.url()
        if (url.includes("enforcement") || url.includes("pow")) {
          await f.evaluate(() => {
            const btns = document.querySelectorAll('button')
            for (const btn of btns) {
              if ((btn as HTMLElement).offsetParent !== null) {
                btn.click()
              }
            }
          }).catch(() => {})
        }
      }
    }

    await new Promise((r) => setTimeout(r, checkInterval))
    waited += checkInterval
  }

  // Final check - game-core might have loaded during the last iteration
  const finalFrames = page.frames()
  console.log(`[funcaptcha] final frames: ${finalFrames.length}`)
  for (const f of finalFrames) {
    const url = f.url()
    console.log(`[funcaptcha] final frame: ${url.slice(0, 80)}`)
    // Check for game-core one more time
    if (url.includes("game-core") || url.includes("fc/assets/ec-game")) {
      console.log("[funcaptcha] found game-core frame (final check)")
      return f
    }
  }

  // Fallback: return any arkoselabs frame if game-core not found
  for (const f of finalFrames) {
    const url = f.url()
    if (url.includes("arkoselabs.com") || url.includes("funcaptcha.com")) {
      console.log("[funcaptcha] game-core not found, using fallback frame")
      return f
    }
  }

  return null
}

async function isSolved(page: Page): Promise<boolean> {
  // Check for success indicators in the page
  return page
    .evaluate(() => {
      // Check for token in hidden inputs
      const tokenInputs = document.querySelectorAll(
        'input[name*="fc-token"], input[name*="verification-token"], input[data-callback]',
      )
      for (const input of tokenInputs) {
        const value = (input as HTMLInputElement).value
        if (value && value.length > 50) return true
      }

      // Check for success class on widget
      const widget = document.querySelector('[class*="arkose"], [class*="funcaptcha"]')
      if (widget?.classList.contains("solved") || widget?.classList.contains("success")) return true

      // Check if challenge frame is hidden/removed (often indicates success)
      const frames = document.querySelectorAll('iframe[src*="arkoselabs"], iframe[src*="funcaptcha"]')
      for (const frame of frames) {
        const style = window.getComputedStyle(frame)
        if (style.display === "none" || style.visibility === "hidden") return true
      }

      return false
    })
    .catch(() => false)
}

async function clickWidgetToStart(page: Page, deadline: number, signal: AbortSignal): Promise<void> {
  // Find and click inside the FunCaptcha widget iframe to trigger the challenge
  for (let i = 0; i < 5 && Date.now() < deadline && !signal.aborted; i++) {
    // Find any arkoselabs frame and try to click buttons inside it
    const frames = page.frames()
    for (const frame of frames) {
      const url = frame.url()
      if (!url.includes("arkoselabs.com") && !url.includes("funcaptcha.com")) continue

      // Try to find and click the start/verify button inside the widget
      const clicked = await frame
        .evaluate(() => {
          // Common FunCaptcha start button selectors
          const selectors = [
            'button[data-theme="home"]',
            'button[type="button"]',
            ".sc-game__button",
            ".fc-button",
            'button:not([disabled])',
            '[role="button"]',
          ]
          for (const sel of selectors) {
            const btn = document.querySelector(sel)
            if (btn && (btn as HTMLElement).offsetParent !== null) {
              ;(btn as HTMLElement).click()
              return true
            }
          }
          // If no button, try clicking the body to trigger any click handler
          document.body.click()
          return true
        })
        .catch(() => false)

      if (clicked) {
        console.log("[funcaptcha] clicked inside widget frame")
        return
      }
    }

    // Also try clicking the widget iframe element from the main page
    const widgetFrame = page.locator(WIDGET_FRAME).first()
    const hasWidget = await widgetFrame.isVisible().catch(() => false)
    if (hasWidget) {
      await widgetFrame.click({ timeout: 2000 }).catch(() => {})
      console.log("[funcaptcha] clicked widget frame element")
    }

    await sleep(500, signal)
  }
}

async function clickStart(frame: Frame, deadline: number, signal: AbortSignal): Promise<void> {
  // Try multiple selectors and methods to click the start/verify button
  for (let i = 0; i < 5 && Date.now() < deadline && !signal.aborted; i++) {
    // Try clicking via locator
    const startBtn = frame.locator(START_BUTTON)
    const visible = await startBtn.isVisible().catch(() => false)
    if (visible) {
      await startBtn.click({ timeout: 2000 }).catch(() => {})
      console.log("[funcaptcha] clicked start button via locator")
      return
    }

    // Try clicking via JS evaluation
    const clicked = await frame
      .evaluate(() => {
        const buttons = document.querySelectorAll("button")
        for (const btn of buttons) {
          if (btn.offsetParent !== null && !btn.disabled) {
            btn.click()
            return true
          }
        }
        return false
      })
      .catch(() => false)

    if (clicked) {
      console.log("[funcaptcha] clicked button via JS")
      return
    }

    await sleep(500, signal)
  }
}

async function waitForChallengeContent(frame: Frame, deadline: number, signal: AbortSignal): Promise<void> {
  // Wait for the challenge to fully load (not just spinner)
  const maxWait = Math.min(10000, deadline - Date.now())
  const checkInterval = 500
  let waited = 0

  while (waited < maxWait && !signal.aborted) {
    const hasContent = await frame
      .evaluate(() => {
        // Check for actual challenge content (images, buttons, game elements)
        const hasImages = document.querySelectorAll("img").length > 0
        const hasCanvas = document.querySelector("canvas") !== null
        const hasGameElement =
          document.querySelector('[class*="game"]') !== null ||
          document.querySelector('[class*="challenge"]') !== null ||
          document.querySelector('[class*="tile"]') !== null
        const hasInstructions = document.body.innerText.length > 50

        // Check if still loading
        const hasSpinner =
          document.querySelector('[class*="loading"]') !== null ||
          document.querySelector('[class*="spinner"]') !== null ||
          document.querySelector(".sc-1t9on73-2") !== null // FunCaptcha loading class

        // Content is ready if we have game elements and no spinner
        return (hasImages || hasCanvas || hasGameElement) && hasInstructions && !hasSpinner
      })
      .catch(() => false)

    if (hasContent) {
      console.log("[funcaptcha] challenge content loaded")
      return
    }

    await sleep(checkInterval, signal)
    waited += checkInterval
  }
  console.log("[funcaptcha] waited for challenge content (may still be loading)")
}

async function clickVerify(frame: Frame, _signal: AbortSignal): Promise<void> {
  const verifyBtn = frame.locator(VERIFY_BUTTON)
  const visible = await verifyBtn.isVisible().catch(() => false)
  if (visible) {
    await verifyBtn.click({ timeout: 2000 }).catch(() => {})
  }
}

type ChallengeType = "rotation" | "tiles" | "match" | "orbit" | "audio" | "unknown"

async function detectChallengeType(frame: Frame): Promise<ChallengeType> {
  // Check for rotation dial
  const hasRotation = await frame
    .locator(ROTATION_DIAL)
    .isVisible()
    .catch(() => false)
  if (hasRotation) return "rotation"

  // Check for tile grid
  const tileCount = await frame
    .locator(TILE_BUTTONS)
    .count()
    .catch(() => 0)
  if (tileCount >= 4) return "tiles"

  // Check for audio challenge active
  const hasAudioInput = await frame
    .locator(AUDIO_INPUT)
    .isVisible()
    .catch(() => false)
  if (hasAudioInput) return "audio"

  // Check for match-game class (match challenge with navigation)
  const isMatchGame = await frame
    .locator(".match-game, .key-frame")
    .first()
    .isVisible()
    .catch(() => false)
  if (isMatchGame) return "match"

  // Check for match challenge (reference image + options)
  const images = await frame
    .locator(CHALLENGE_IMAGE)
    .count()
    .catch(() => 0)
  if (images >= 2) return "match"

  // Check for orbit/arrow navigation challenge (pure navigation without match images)
  const hasArrows = await frame
    .locator(`${ARROW_LEFT}, ${ARROW_RIGHT}`)
    .first()
    .isVisible()
    .catch(() => false)
  if (hasArrows) return "orbit"

  return "unknown"
}

async function solveRotation(page: Page, frame: Frame, deadline: number, signal: AbortSignal): Promise<boolean> {
  if (!visionConfigured()) {
    console.log("[funcaptcha] rotation: vision not configured, trying audio fallback")
    return false
  }

  // Take screenshot of the challenge
  const screenshot = await page.screenshot({ type: "png" }).catch(() => null)
  if (!screenshot) return false

  // Ask vision model for rotation answer
  const instruction = `This is a FunCaptcha rotation challenge. The image needs to be rotated to the correct orientation (usually upright).

Return the rotation needed as a click position on the dial/arrows. Use format:
{"type":"click","points":[{"x":0.5,"y":0.5}]}

Where x,y are normalized coordinates (0-1) of where to click to rotate. If multiple rotations needed, include multiple points.`

  const answer = await askVision(screenshot, "image/png", VISION_SYSTEM, instruction, signal, deadline - Date.now())
  if (!answer || answer.type !== "click" || !answer.points.length) return false

  // Click the rotation points
  const box = await frame
    .locator(ROTATION_DIAL)
    .boundingBox()
    .catch(() => null)
  if (!box) return false

  for (const point of answer.points) {
    const x = box.x + box.width * point.x
    const y = box.y + box.height * point.y
    await page.mouse.click(x, y)
    await sleep(300, signal)
  }

  return true
}

async function solveTiles(page: Page, frame: Frame, deadline: number, signal: AbortSignal): Promise<boolean> {
  if (!visionConfigured()) {
    console.log("[funcaptcha] tiles: vision not configured, trying audio fallback")
    return false
  }

  // Take screenshot of the challenge
  const screenshot = await page.screenshot({ type: "png" }).catch(() => null)
  if (!screenshot) return false

  // Ask vision model which tile to select
  const instruction = `This is a FunCaptcha tile selection challenge. You need to select the correct tile that matches the prompt/instruction shown.

The tiles are numbered 0-5 from left to right, top to bottom (like a 2x3 or 3x2 grid).

Return the tile number(s) to click. Use format:
{"type":"grid","tiles":[2]}

Where tiles is an array of tile indices (0-based) to click.`

  const answer = await askVision(screenshot, "image/png", VISION_SYSTEM, instruction, signal, deadline - Date.now())
  if (!answer || answer.type !== "grid" || !answer.tiles.length) return false

  // Click the selected tiles
  const tiles = await frame.locator(TILE_BUTTONS).all()
  for (const tileIndex of answer.tiles) {
    if (tileIndex >= 0 && tileIndex < tiles.length) {
      await tiles[tileIndex].click({ timeout: 2000 }).catch(() => {})
      await sleep(200, signal)
    }
  }

  return true
}

async function solveMatch(page: Page, frame: Frame, deadline: number, signal: AbortSignal): Promise<boolean> {
  if (!visionConfigured()) {
    console.log("[funcaptcha] match: vision not configured")
    return false
  }

  // Check if this is a navigation-based match game (has arrows)
  const hasArrows = await frame
    .locator(`${ARROW_LEFT}, ${ARROW_RIGHT}`)
    .first()
    .isVisible()
    .catch(() => false)

  if (hasArrows) {
    return solveMatchWithNavigation(page, frame, deadline, signal)
  }

  // Standard click-based match
  const screenshot = await page.screenshot({ type: "png" }).catch(() => null)
  if (!screenshot) return false

  const instruction = `FunCaptcha image matching challenge. There is a reference image and several options. Select the option that best matches or corresponds to the reference image.

The options are numbered 0, 1, 2, etc. from left to right.

Return the index of the matching image. Use format:
{"type":"grid","tiles":[1]}

Where tiles contains the index of the correct option.`

  const answer = await askVision(screenshot, "image/png", VISION_SYSTEM, instruction, signal, deadline - Date.now())
  if (!answer || answer.type !== "grid" || !answer.tiles.length) return false

  const images = await frame.locator(CHALLENGE_IMAGE).all()
  const targetIndex = answer.tiles[0]
  if (targetIndex >= 0 && targetIndex < images.length) {
    await images[targetIndex].click({ timeout: 2000 }).catch(() => {})
    return true
  }

  return false
}

async function solveMatchWithNavigation(page: Page, frame: Frame, deadline: number, signal: AbortSignal): Promise<boolean> {
  console.log("[funcaptcha] match: using navigation mode")

  // Step 1: First identify the target using raw text response
  const initialScreenshot = await page.screenshot({ type: "png" }).catch(() => null)
  if (!initialScreenshot) return false

  const targetInstruction = `Look at the SMALL BOX on the LEFT side of this puzzle.
What single number, letter, or symbol is shown inside it?

Reply with ONLY the character(s), nothing else. Example: 4 or A or 7`

  const targetResponse = await askVisionRaw(initialScreenshot, "image/png", VISION_SYSTEM, targetInstruction, signal, Math.min(15000, deadline - Date.now()))

  // Extract target from raw text response
  let target = ""
  if (targetResponse) {
    // Try to extract a 1-2 digit number first
    const numberMatch = targetResponse.match(/\b(\d{1,2})\b/)
    if (numberMatch) {
      target = numberMatch[1]
    } else {
      // Fall back to cleaning alphanumeric
      const cleaned = targetResponse.trim().replace(/[^0-9A-Za-z]/g, "")
      if (cleaned.length >= 1 && cleaned.length <= 3) {
        target = cleaned
      }
    }
  }

  console.log(`[funcaptcha] match: identified target = "${target}" (raw: ${targetResponse?.slice(0, 50)}...)`)

  if (!target) {
    console.log("[funcaptcha] match: could not identify target, using generic comparison")
  }

  const maxNavigations = 8
  for (let nav = 0; nav < maxNavigations && Date.now() < deadline && !signal.aborted; nav++) {
    console.log(`[funcaptcha] match: checking option ${nav + 1}/${maxNavigations}`)

    const screenshot = await page.screenshot({ type: "png" }).catch(() => null)
    if (!screenshot) return false

    // Ask model to identify what's shown on the right panel
    const identifyInstruction = `Matching game. Right side shows dice faces with numbers.
One dice has a colored RING around it (the selected one).
What number is shown on the dice with the ring?
Answer with ONLY the number. Example: 7`

    const rawResponse = await askVisionRaw(screenshot, "image/png", VISION_SYSTEM, identifyInstruction, signal, Math.min(10000, deadline - Date.now()))

    // Extract just the number from response (may contain extra text)
    const numberMatch = rawResponse?.match(/\b(\d{1,2})\b/)
    const rightNumber = numberMatch ? numberMatch[1] : rawResponse?.trim()
    console.log(`[funcaptcha] match: right panel shows: "${rightNumber}" (raw: ${rawResponse?.slice(0, 50)}...)`)

    // Compare with target - exact match
    const isMatch = rightNumber && target && rightNumber === target
    console.log(`[funcaptcha] match: comparing "${rightNumber}" with target "${target}" = ${isMatch ? "MATCH" : "no match"}`)

    // Create answer based on comparison
    const answer = isMatch
      ? { type: "click" as const, points: [] }
      : { type: "click" as const, points: [{ x: 0.9, y: 0.5 }] }

    if (!answer || answer.type !== "click") {
      // Navigate to next if no valid response
      const arrow = frame.locator(ARROW_RIGHT).first()
      if (await arrow.isVisible().catch(() => false)) {
        await arrow.click({ timeout: 2000 }).catch(() => {})
        await sleep(600, signal)
      }
      continue
    }

    // Empty points means match found
    if (answer.points.length === 0) {
      console.log(`[funcaptcha] match: found at option ${nav + 1}`)
      // Click submit button
      const submitBtn = frame.locator(SUBMIT_BUTTON).first()
      if (await submitBtn.isVisible().catch(() => false)) {
        await submitBtn.click({ timeout: 2000 }).catch(() => {})
      }
      await sleep(500, signal)
      return true
    }

    // Navigate to next option
    const arrow = frame.locator(ARROW_RIGHT).first()
    if (await arrow.isVisible().catch(() => false)) {
      await arrow.click({ timeout: 2000 }).catch(() => {})
      await sleep(600, signal)
    } else {
      console.log("[funcaptcha] match: no arrow found")
      break
    }
  }

  return false
}

async function solveOrbit(page: Page, frame: Frame, deadline: number, signal: AbortSignal): Promise<boolean> {
  // Orbit/arrow navigation challenge: use arrows to find the matching image
  if (!visionConfigured()) {
    console.log("[funcaptcha] orbit: vision not configured")
    return false
  }

  const maxNavigations = 10
  for (let nav = 0; nav < maxNavigations && Date.now() < deadline && !signal.aborted; nav++) {
    console.log(`[funcaptcha] orbit: navigation ${nav + 1}/${maxNavigations}`)
    // Take screenshot of current state
    const screenshot = await page.screenshot({ type: "png" }).catch(() => null)
    if (!screenshot) {
      console.log("[funcaptcha] orbit: failed to take screenshot")
      return false
    }

    // Ask vision model if current image matches the target
    // We use click format: empty points = match found (click submit), one point = click arrow
    const instruction = `FunCaptcha match challenge. Two panels side by side:

LEFT PANEL (small): Shows the TARGET - a number, letter, or symbol you need to find
RIGHT PANEL (large): Shows a rotating carousel of options

Look at the LEFT panel to identify the TARGET (e.g., number "4" or letter "A").
Then look at the RIGHT panel - is the SAME number/letter/symbol the CENTERED or MAIN element?

The right panel may show multiple items, but only ONE is the "current selection" (usually largest/centered).

RESPOND ONLY with JSON:
- If the target IS the current centered option: {"type":"click","points":[]}
- If the target is NOT the current option: {"type":"click","points":[{"x":0.9,"y":0.5}]}`

    console.log(`[funcaptcha] orbit: calling vision, timeout: ${deadline - Date.now()}ms`)
    const answer = await askVision(screenshot, "image/png", VISION_SYSTEM, instruction, signal, deadline - Date.now())
    console.log(`[funcaptcha] orbit: vision response: ${answer ? JSON.stringify(answer).slice(0, 80) : "null"}`)
    if (!answer || answer.type !== "click") continue

    // Check if vision model found a match (empty points array)
    if (answer.points.length === 0) {
      console.log(`[funcaptcha] orbit: match found at navigation ${nav + 1}`)
      // Click submit button
      const submitBtn = frame.locator(SUBMIT_BUTTON).first()
      const hasSubmit = await submitBtn.isVisible().catch(() => false)
      if (hasSubmit) {
        await submitBtn.click({ timeout: 2000 }).catch(() => {})
      }
      return true
    }

    // Click arrow to see next option
    const direction = answer.points[0].x > 0.5 ? "right" : "left"
    const arrowSelector = direction === "left" ? ARROW_LEFT : ARROW_RIGHT
    const arrow = frame.locator(arrowSelector).first()
    const hasArrow = await arrow.isVisible().catch(() => false)
    if (hasArrow) {
      await arrow.click({ timeout: 2000 }).catch(() => {})
      console.log(`[funcaptcha] orbit: clicked ${direction} arrow`)
      await sleep(800, signal)
    } else {
      // Try clicking via JS evaluation as fallback
      const clicked = await frame
        .evaluate((dir: string) => {
          const btns = document.querySelectorAll("button")
          for (const btn of btns) {
            const label = btn.getAttribute("aria-label") || btn.textContent || ""
            if (
              (dir === "right" && (label.includes("next") || label.includes("seuraava"))) ||
              (dir === "left" && (label.includes("prev") || label.includes("edellinen")))
            ) {
              btn.click()
              return true
            }
          }
          return false
        }, direction)
        .catch(() => false)

      if (clicked) {
        console.log(`[funcaptcha] orbit: clicked ${direction} arrow via JS`)
        await sleep(800, signal)
      } else {
        console.log(`[funcaptcha] orbit: no ${direction} arrow found`)
        break
      }
    }
  }

  return false
}

async function solveAudio(_frame: Frame, _deadline: number, _signal: AbortSignal): Promise<boolean> {
  // FunCaptcha audio challenges require semantic understanding (e.g., "which animal is the odd one out")
  // These cannot be solved with simple STT transcription - they need an LLM to interpret the content.
  // For now, audio challenges are not supported. Fall back to vision model for visual challenges.
  console.log("[funcaptcha] audio challenges require semantic understanding, not supported")
  return false
}

async function solveWithVision(page: Page, frame: Frame, deadline: number, signal: AbortSignal): Promise<boolean> {
  console.log("[funcaptcha] using vision fallback for unknown challenge")
  // Generic vision-based solving for unknown challenge types
  const screenshot = await page.screenshot({ type: "png" }).catch(() => null)
  if (!screenshot) {
    console.log("[funcaptcha] failed to take screenshot")
    return false
  }

  const instruction = `This is a FunCaptcha/Arkose Labs challenge. Analyze the image and determine what action is needed to solve it.

Common challenge types:
- Rotation: Click arrows or drag dial to rotate image to correct orientation
- Tile selection: Click the correct tile(s) based on the instruction
- Image matching: Select the image that matches the reference
- 3D object: Rotate 3D object to match the target view
- Dice/Cards: Match dice faces or card patterns

Return the solution in one of these formats:
- For clicks: {"type":"click","points":[{"x":0.5,"y":0.5}]}
- For tile selection: {"type":"grid","tiles":[2]}
- For drag: {"type":"drag","moves":[{"from":{"x":0.3,"y":0.5},"to":{"x":0.7,"y":0.5}}]}

Coordinates are normalized 0-1 from top-left.`

  console.log(`[funcaptcha] calling vision, screenshot size: ${screenshot.length} bytes, timeout: ${deadline - Date.now()}ms`)
  const answer = await askVision(screenshot, "image/png", VISION_SYSTEM, instruction, signal, deadline - Date.now())
  console.log(`[funcaptcha] vision response: ${answer ? JSON.stringify(answer).slice(0, 100) : "null"}`)
  if (!answer) return false

  return await executeVisionAnswer(page, frame, answer, signal)
}

async function executeVisionAnswer(
  page: Page,
  frame: Frame,
  answer: VisionAnswer,
  signal: AbortSignal,
): Promise<boolean> {
  console.log(`[funcaptcha] executing vision answer: ${answer.type}`)
  const frameBox = await frame
    .locator("body")
    .boundingBox()
    .catch(() => null)
  if (!frameBox) {
    console.log("[funcaptcha] could not get frame bounding box")
    return false
  }
  console.log(`[funcaptcha] frame box: ${JSON.stringify(frameBox)}`)

  switch (answer.type) {
    case "click":
      for (const point of answer.points) {
        const x = frameBox.x + frameBox.width * point.x
        const y = frameBox.y + frameBox.height * point.y
        console.log(`[funcaptcha] clicking at page coords (${x.toFixed(0)}, ${y.toFixed(0)})`)
        await page.mouse.click(x, y)
        await sleep(500, signal)
      }
      return answer.points.length > 0

    case "grid": {
      const tiles = await frame.locator(TILE_BUTTONS).all()
      for (const tileIndex of answer.tiles) {
        if (tileIndex >= 0 && tileIndex < tiles.length) {
          await tiles[tileIndex].click({ timeout: 2000 }).catch(() => {})
          await sleep(200, signal)
        }
      }
      return answer.tiles.length > 0
    }

    case "drag":
      for (const move of answer.moves) {
        const fromX = frameBox.x + frameBox.width * move.from.x
        const fromY = frameBox.y + frameBox.height * move.from.y
        const toX = frameBox.x + frameBox.width * move.to.x
        const toY = frameBox.y + frameBox.height * move.to.y
        await page.mouse.move(fromX, fromY)
        await page.mouse.down()
        await sleep(100, signal)
        // Smooth drag with multiple steps
        const steps = 10
        for (let i = 1; i <= steps; i++) {
          const x = fromX + ((toX - fromX) * i) / steps
          const y = fromY + ((toY - fromY) * i) / steps
          await page.mouse.move(x, y)
          await sleep(20, signal)
        }
        await page.mouse.up()
        await sleep(200, signal)
      }
      return answer.moves.length > 0

    default:
      return false
  }
}
