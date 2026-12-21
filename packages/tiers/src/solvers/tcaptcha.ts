import { RequestBudget, sleep } from "../utils/deadline"
import { isTcaptchaUrl } from "../utils/detect"
import { transcribeAudioBytes } from "./stt"
import {
  cropSpriteAtlas,
  MAX_TCAPTCHA_PIXELS,
  matchTcaptchaPiece,
  type RgbaImage,
  resolveBackgroundPosition,
  resolveBackgroundSize,
} from "./tcaptchaImage"
import { askVision, MAX_VISION_IMAGE_BYTES, visionConfigured } from "./vision"

// Tencent TCaptcha solver - supports Slider, Graphic, and Audio challenges.
//
// Challenge types:
//   1. Slider: Drag puzzle piece to complete image (most common)
//   2. Graphic: Click on images matching a prompt (like hCaptcha)
//   3. Audio: Listen and transcribe audio (accessibility fallback)
//   4. One-Click: Robot checkbox that may pass on its own or open one of the above
//
// Formats:
//   1. Popup format: #tcaptcha_wrapper_transform_dy or #t_mask with the challenge in an iframe
//   2. Embedded format: .tencent-captcha-dy__content with inline widget
//
// Flow:
//   1. Detect TCaptcha widget (popup or embedded)
//   2. Detect challenge type (slider, graphic, audio) in the document that renders it
//   3. Solve using appropriate method
//   4. Report success only on a positive answer: Tencent's ticket, the popup's success text or
//      the embedded checkbox turning checked. A popup that closes is not a pass.

import type { Frame, Page, Response } from "patchright"

type Box = { x: number; y: number; width: number; height: number }
// The document a challenge renders in: the page for the embedded widget, the iframe for the popup.
type Scope = Page | Frame

const MAX_ATTEMPTS = 5
const DRAG_STEPS = 22
const OVERSHOOT_RANGE: [number, number] = [2.5, 5.5]
// The piece sprite holds the piece and the slider artwork; anything larger is not a TCaptcha atlas.
const MAX_ATLAS_PIXELS = 1_048_576
// A few seconds of speech; a larger download is not a challenge clip.
const MAX_AUDIO_BYTES = 2_000_000
const MAX_VERIFY_BYTES = 65_536

// Selectors for popup format (iframe-based)
const POPUP_WRAPPER = "#tcaptcha_wrapper_transform_dy, #t_mask"
const POPUP_SLIDE_BG = "#slideBg"
const POPUP_PIECE = ".tc-fg-item:not(.tc-slider-normal)"
const POPUP_HANDLE = ".tc-fg-item.tc-slider-normal"
// Ask for a new image. The close icon (.tc-close-icon) would dismiss the popup instead.
const POPUP_REFRESH = "#reload, .tc-action--refresh"

// Selectors for embedded format (inline widget)
const EMBEDDED_CONTENT = ".tencent-captcha-dy__content"
const EMBEDDED_SLIDER_WRAP = ".tencent-captcha-dy__slider-type-wrap"
const EMBEDDED_BG_IMG = ".tencent-captcha-dy__verify-bg-img"
const EMBEDDED_PIECE = ".tencent-captcha-dy__fg-item"
const EMBEDDED_HANDLE = ".tencent-captcha-dy__slider-block"
const EMBEDDED_CHECKBOX = "#tencent-captcha-dy__robot_checkBox_id"
const EMBEDDED_ROBOT_BOX = ".tencent-captcha-dy__robot-box"
const EMBEDDED_REFRESH = ".tencent-captcha-dy__footer-icon--refresh"

// Selectors for graphic challenge (image selection)
const GRAPHIC_WRAP = ".tencent-captcha-dy__click-type-wrap, .tc-click-wrap"
const GRAPHIC_PROMPT = ".tencent-captcha-dy__header-text, .tc-prompt-text"
const GRAPHIC_IMAGE_GRID = ".tencent-captcha-dy__image-area, .tc-image-wrap"
const GRAPHIC_IMAGE_ITEM = ".tencent-captcha-dy__image-item, .tc-image-item"
const GRAPHIC_SUBMIT = ".tencent-captcha-dy__verify-confirm-btn, .tc-verify-submit"

// Selectors for audio challenge
const AUDIO_WRAP = ".tencent-captcha-dy__voice-type-wrap, .tc-voice-wrap"
const AUDIO_PLAY_BTN = ".tencent-captcha-dy__voice-play, .tc-voice-play"
const AUDIO_INPUT = ".tencent-captcha-dy__voice-input, .tc-voice-input"
const AUDIO_SUBMIT = ".tencent-captcha-dy__voice-submit, .tc-voice-submit"
const AUDIO_SWITCH = ".tencent-captcha-dy__switch-voice, .tc-switch-voice"

type TcaptchaFormat = "popup" | "embedded" | "none"
type TcaptchaChallengeType = "slider" | "graphic" | "audio" | "one-click" | "unknown"

// Vision prompt for graphic challenges
const GRAPHIC_VISION_PROMPT = `You are solving a Tencent TCaptcha image selection challenge.
The challenge shows multiple images in a grid and asks you to click on specific ones.
Return the grid indices (1-based, left-to-right, top-to-bottom) of images matching the instruction.
Format: {"type":"grid","tiles":[1,3,5]} where numbers are the positions to click.`

// Tencent answers every submitted attempt from cap_union_new_verify. A pass is errorCode 0 with
// a ticket, which is what the page's own callback receives. A JSONP wrapper is tolerated.
export function isPassingVerifyBody(body: string): boolean {
  const start = body.indexOf("{")
  const end = body.lastIndexOf("}")
  if (start < 0 || end <= start) return false
  try {
    const json = JSON.parse(body.slice(start, end + 1)) as { errorCode?: unknown; ticket?: unknown }
    return String(json.errorCode) === "0" && typeof json.ticket === "string" && json.ticket.length > 0
  } catch {
    return false
  }
}

interface Verdict {
  passed(): boolean
  stop(): void
}

// Watch Tencent's verify answers for the whole solve, from any frame of the page.
function watchVerdict(page: Page): Verdict {
  // The listener sets this while the solver awaits, so it lives on an object.
  const state = { passed: false }
  let stopped = false
  const onResponse = async (response: Response) => {
    try {
      if (stopped) return
      const url = response.url()
      if (!/\/cap_union_new_verify\b/.test(url) || !isTcaptchaUrl(url)) return
      if (Number(response.headers()["content-length"]) > MAX_VERIFY_BYTES) return
      const body = await response.text()
      if (!stopped && body.length <= MAX_VERIFY_BYTES && isPassingVerifyBody(body)) state.passed = true
    } catch {}
  }
  page.on?.("response", onResponse)
  return {
    passed: () => state.passed,
    stop: () => {
      stopped = true
      page.off?.("response", onResponse)
    },
  }
}

// The popup's challenge frame: on Tencent's host, or carrying the slider background. A frame
// that is not displayed (the SDK can load one ahead of time) is not a challenge yet.
async function findChallengeFrame(page: Page, signal?: AbortSignal): Promise<Frame | undefined> {
  signal?.throwIfAborted()
  for (const frame of page.frames()) {
    signal?.throwIfAborted()
    if (frame === page.mainFrame() || frame.isDetached()) continue
    const ours =
      isTcaptchaUrl(frame.url()) ||
      (await frame.evaluate((sel) => Boolean(document.querySelector(sel)), POPUP_SLIDE_BG).catch(() => false))
    signal?.throwIfAborted()
    if (!ours) continue
    const box = await frame
      .frameElement()
      .then(async (element) => {
        try {
          signal?.throwIfAborted()
          return await element.boundingBox()
        } finally {
          await element.dispose().catch(() => {})
        }
      })
      .catch(() => null)
    signal?.throwIfAborted()
    if (box && box.width >= 20 && box.height >= 20) return frame
  }
  return undefined
}

// One detector for hasTcaptchaWidget and solveTcaptcha. A visible popup wrapper or a visible
// challenge frame is the popup; the inline widget or its robot checkbox is the embedded format.
// A navigation that destroys the context reads as no widget.
async function locateWidget(page: Page, signal?: AbortSignal): Promise<{ format: TcaptchaFormat; frame?: Frame }> {
  signal?.throwIfAborted()
  const marked = await page
    .evaluate(
      ([popupSel, embeddedSel, robotBoxSel]) => {
        const isVisible = (el: Element | null): boolean => {
          if (!el) return false
          const rect = el.getBoundingClientRect()
          if (rect.width < 20 || rect.height < 20) return false
          const style = getComputedStyle(el)
          return (
            style.display !== "none" && style.visibility !== "hidden" && Number.parseFloat(style.opacity || "1") > 0.05
          )
        }
        if (isVisible(document.querySelector(popupSel))) return "popup"
        if (isVisible(document.querySelector(embeddedSel))) return "embedded"
        // Also detect embedded format via robot checkbox (triggers slider on click)
        if (isVisible(document.querySelector(robotBoxSel))) return "embedded"
        return "none"
      },
      [POPUP_WRAPPER, EMBEDDED_CONTENT, EMBEDDED_ROBOT_BOX] as const,
    )
    .catch(() => "none" as const)
  signal?.throwIfAborted()
  if (marked === "embedded") return { format: marked }
  const frame = await findChallengeFrame(page, signal)
  if (frame) return { format: "popup", frame }
  return { format: marked }
}

// Detect challenge type (slider, graphic, audio, one-click) in the page or the challenge frame
async function detectChallengeType(page: Page, frame?: Frame): Promise<TcaptchaChallengeType> {
  const context = frame ?? page
  return context
    .evaluate(
      ([sliderSel, graphicSel, audioSel, robotBoxSel]) => {
        const hasVisible = (sel: string) => {
          const el = document.querySelector(sel)
          if (!el) return false
          const rect = el.getBoundingClientRect()
          return rect.width > 10 && rect.height > 10
        }
        // Check for specific challenge type wrappers
        if (hasVisible(sliderSel)) return "slider"
        if (hasVisible(graphicSel)) return "graphic"
        if (hasVisible(audioSel)) return "audio"
        // Check for robot checkbox (one-click)
        if (hasVisible(robotBoxSel)) return "one-click"
        // Fallback: check for slider elements
        if (document.querySelector("#slideBg, .tc-fg-item, .tencent-captcha-dy__slider-block")) return "slider"
        // Check for image grid
        if (document.querySelector(".tc-image-wrap, .tencent-captcha-dy__image-area")) return "graphic"
        return "unknown"
      },
      [EMBEDDED_SLIDER_WRAP, GRAPHIC_WRAP, AUDIO_WRAP, EMBEDDED_ROBOT_BOX] as const,
    )
    .catch(() => "unknown" as const)
}

// Check if embedded slider challenge is active (not just the checkbox)
async function hasEmbeddedSlider(page: Page): Promise<boolean> {
  return page
    .evaluate((sel) => {
      const el = document.querySelector(sel)
      if (!el) return false
      const rect = el.getBoundingClientRect()
      return rect.width > 50 && rect.height > 50
    }, EMBEDDED_SLIDER_WRAP)
    .catch(() => false)
}

// Read an image's pixels in the document that shows it: the popup's frame shares the images'
// origin, so its canvas is not tainted. The size is checked before anything is drawn; an image
// over `maxPixels` comes back without pixels.
async function fetchImagePixels(
  scope: Scope,
  imageUrl: string,
  maxPixels: number,
  deadline: number,
  signal: AbortSignal,
): Promise<{ width: number; height: number; pixels?: number[] } | undefined> {
  signal.throwIfAborted()
  const timeoutMs = Math.max(0, Math.min(10_000, deadline - Date.now()))
  if (!timeoutMs) return undefined
  return scope
    .evaluate(
      async ({ url, maxPixels, timeoutMs }) => {
        return new Promise<{ width: number; height: number; pixels?: number[] } | undefined>((resolve) => {
          const img = new Image()
          const finish = (value?: { width: number; height: number; pixels?: number[] }) => {
            clearTimeout(timer)
            img.onload = null
            img.onerror = null
            img.src = ""
            resolve(value)
          }
          const timer = setTimeout(() => finish(), timeoutMs)
          img.crossOrigin = "anonymous"
          img.onerror = () => finish()
          img.onload = () => {
            const width = img.naturalWidth
            const height = img.naturalHeight
            if (!width || !height || width * height > maxPixels) {
              finish({ width, height })
              return
            }
            try {
              const canvas = document.createElement("canvas")
              canvas.width = width
              canvas.height = height
              const ctx = canvas.getContext("2d")
              if (!ctx) {
                finish()
                return
              }
              ctx.drawImage(img, 0, 0)
              finish({ width, height, pixels: Array.from(ctx.getImageData(0, 0, width, height).data) })
            } catch {
              finish()
            }
          }
          img.src = url
        })
      },
      { url: imageUrl, maxPixels, timeoutMs },
    )
    .catch(() => undefined)
}

interface SliderInfo {
  bgUrl: string
  bgRect: Box
  pieceUrl: string
  pieceRect: Box
  // The piece's computed CSS sprite geometry; absent when the piece is an <img> of its own.
  pieceSprite?: { size: string; position: string }
}

// Read the slider's images and geometry. Both image URLs come from the very elements the
// geometry is read from. Rects are relative to the scope's viewport, so only their differences
// are used; the handle is located separately in page coordinates.
async function readSlider(
  scope: Scope,
  selectors: { bg: string; piece: string; handle: string; sizedPiece: boolean },
): Promise<SliderInfo | undefined> {
  return scope
    .evaluate((sel) => {
      const bg = document.querySelector(sel.bg)
      const handle = document.querySelector(sel.handle)
      let piece: Element | null = null
      for (const el of document.querySelectorAll(sel.piece)) {
        if (!sel.sizedPiece) {
          piece = el
          break
        }
        // The popup's piece shares .tc-fg-item with the slider artwork; pick the piece-sized one.
        if (String(el.className).includes("tc-slider")) continue
        const rect = el.getBoundingClientRect()
        if (rect.width >= 40 && rect.width <= 90 && rect.height >= 40 && rect.height <= 90) {
          piece = el
          break
        }
      }
      if (!bg || !piece || !handle) return undefined

      // A CSS sprite carries its image in background-image; an <img> carries it in src.
      const source = (el: Element) => {
        if (el instanceof HTMLImageElement) return { url: el.currentSrc || el.src }
        const style = getComputedStyle(el)
        return {
          url: /url\(["']?(.*?)["']?\)/.exec(style.backgroundImage)?.[1] ?? "",
          sprite: { size: style.backgroundSize, position: style.backgroundPosition },
        }
      }
      const box = (el: Element) => {
        const rect = el.getBoundingClientRect()
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      }
      const pieceSource = source(piece)
      return {
        bgUrl: source(bg).url,
        bgRect: box(bg),
        pieceUrl: pieceSource.url,
        pieceRect: box(piece),
        pieceSprite: pieceSource.sprite,
      }
    }, selectors)
    .catch(() => undefined)
}

// Calculate drag distance using image matching
async function calculateDragDistance(
  scope: Scope,
  info: SliderInfo,
  deadline: number,
  signal: AbortSignal,
): Promise<number | undefined> {
  signal.throwIfAborted()
  const { bgRect, pieceRect } = info
  if (!info.bgUrl || !info.pieceUrl) {
    console.log(
      `[tcaptcha] slider image URL missing (background ${Boolean(info.bgUrl)}, piece ${Boolean(info.pieceUrl)})`,
    )
    return undefined
  }

  // Fetch background image
  const bgImage = await fetchImagePixels(scope, info.bgUrl, MAX_TCAPTCHA_PIXELS, deadline, signal)
  signal.throwIfAborted()
  if (!bgImage?.pixels) {
    console.log(
      bgImage
        ? `[tcaptcha] background ${bgImage.width}x${bgImage.height} exceeds the pixel limit`
        : "[tcaptcha] failed to fetch background image",
    )
    return undefined
  }

  // Fetch piece sprite atlas
  const atlasImage = await fetchImagePixels(scope, info.pieceUrl, MAX_ATLAS_PIXELS, deadline, signal)
  signal.throwIfAborted()
  if (!atlasImage?.pixels) {
    console.log(
      atlasImage
        ? `[tcaptcha] piece atlas ${atlasImage.width}x${atlasImage.height} exceeds the pixel limit`
        : "[tcaptcha] failed to fetch piece atlas",
    )
    return undefined
  }

  // Locate the piece in the atlas. An <img> piece shows its whole image at the element's size.
  const natural = { width: atlasImage.width, height: atlasImage.height }
  const size = info.pieceSprite
    ? resolveBackgroundSize(info.pieceSprite.size, pieceRect, natural)
    : { width: pieceRect.width, height: pieceRect.height }
  const position =
    size && (info.pieceSprite ? resolveBackgroundPosition(info.pieceSprite.position, pieceRect, size) : { x: 0, y: 0 })
  if (!size || !position) {
    console.log(`[tcaptcha] unsupported piece sprite geometry ${JSON.stringify(info.pieceSprite)}`)
    return undefined
  }

  // Crop piece from atlas
  const cropped = cropSpriteAtlas(
    atlasImage.pixels,
    atlasImage.width,
    atlasImage.height,
    position.x,
    position.y,
    size.width,
    size.height,
    pieceRect.width,
    pieceRect.height,
  )

  if (!cropped) {
    console.log("[tcaptcha] failed to crop piece from atlas")
    return undefined
  }

  // Scale factor between display and natural image dimensions
  const displayScale = bgImage.width / bgRect.width

  // Calculate piece top position relative to background
  const pieceTop = Math.round((pieceRect.y - bgRect.y) * displayScale)

  // Resize piece to match background scale
  const scaledPieceW = Math.round(pieceRect.width * displayScale)
  const scaledPieceH = Math.round(pieceRect.height * displayScale)
  const pieceScaled: RgbaImage = {
    width: scaledPieceW,
    height: scaledPieceH,
    pixels: resizeImage(cropped.pixels, cropped.width, cropped.height, scaledPieceW, scaledPieceH),
  }

  const bgRgba: RgbaImage = {
    width: bgImage.width,
    height: bgImage.height,
    pixels: bgImage.pixels,
  }

  // Match piece against background
  const gapX = matchTcaptchaPiece(bgRgba, pieceScaled, pieceTop)
  if (gapX === undefined) {
    console.log("[tcaptcha] gap matching failed")
    return undefined
  }

  // Calculate drag distance in display pixels
  const displayGapX = gapX / displayScale
  const pieceDisplayX = pieceRect.x - bgRect.x
  const distance = displayGapX - pieceDisplayX

  console.log(
    `[tcaptcha] gap_x=${displayGapX.toFixed(1)} piece_x=${pieceDisplayX.toFixed(1)} dist=${distance.toFixed(1)}`,
  )

  return distance
}

// Simple bilinear resize for RGBA image
function resizeImage(
  pixels: Uint8ClampedArray | ArrayLike<number>,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8ClampedArray {
  const result = new Uint8ClampedArray(dstW * dstH * 4)
  const xRatio = srcW / dstW
  const yRatio = srcH / dstH

  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      const srcX = Math.floor(x * xRatio)
      const srcY = Math.floor(y * yRatio)
      const srcIdx = (srcY * srcW + srcX) * 4
      const dstIdx = (y * dstW + x) * 4
      result[dstIdx] = pixels[srcIdx]
      result[dstIdx + 1] = pixels[srcIdx + 1]
      result[dstIdx + 2] = pixels[srcIdx + 2]
      result[dstIdx + 3] = pixels[srcIdx + 3]
    }
  }

  return result
}

// Human-like drag: smoothstep acceleration, overshoot, then correction. `handle` is in page
// coordinates, which is what page.mouse takes.
async function humanDrag(page: Page, handle: Box, distance: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const startX = handle.x + handle.width / 2
  const startY = handle.y + handle.height / 2

  // Move to handle
  await page.mouse.move(startX, startY, { steps: 5 })
  await sleep(80 + Math.random() * 100, signal)

  await page.mouse.down()
  try {
    await sleep(60 + Math.random() * 80, signal)

    const total = distance + (Math.random() - 0.5) * 3
    const overshoot = total + OVERSHOOT_RANGE[0] + Math.random() * (OVERSHOOT_RANGE[1] - OVERSHOOT_RANGE[0])

    let pos = 0

    // Phase 1: Accelerate to 92% of overshoot with smoothstep
    for (let i = 0; i < DRAG_STEPS; i++) {
      const t = (i + 1) / DRAG_STEPS
      // Smoothstep: 3t² - 2t³
      const target = overshoot * 0.92 * (t * t * (3 - 2 * t))
      await page.mouse.move(startX + target, startY + (Math.random() - 0.5) * 3.2)
      await sleep(14 + Math.random() * 20, signal)
      pos = target
    }

    await sleep(50 + Math.random() * 70, signal)

    // Phase 2: Slow approach to overshoot
    for (let i = 0; i < 8; i++) {
      const target = pos + ((overshoot - pos) * (i + 1)) / 8
      await page.mouse.move(startX + target, startY + (Math.random() - 0.5) * 2.4)
      await sleep(20 + Math.random() * 25, signal)
      pos = target
    }

    await sleep(80 + Math.random() * 80, signal)

    // Phase 3: Correct back to target
    for (let i = 0; i < 7; i++) {
      const target = pos + ((total - pos) * (i + 1)) / 7
      await page.mouse.move(startX + target, startY + (Math.random() - 0.5) * 1.6)
      await sleep(22 + Math.random() * 28, signal)
      pos = target
    }

    await sleep(60 + Math.random() * 80, signal)
  } finally {
    // Never leave the button held: an abort mid-drag would otherwise swallow later clicks.
    await page.mouse.up().catch(() => {})
  }
}

// Check for success in embedded format. The widget keeps hidden success and error templates
// in its markup, so text is not a signal; the checkbox state is.
async function checkEmbeddedSuccess(page: Page): Promise<boolean> {
  return page
    .evaluate(
      (checkboxSel) => document.querySelector(checkboxSel)?.getAttribute("aria-checked") === "true",
      EMBEDDED_CHECKBOX,
    )
    .catch(() => false)
}

// Only rendered text counts; the frame keeps hidden result templates.
async function renderedText(frame: Frame): Promise<string> {
  // biome-ignore lint/performance/useDomNodeTextContent: textContent would include hidden result templates.
  return frame.evaluate(() => document.body?.innerText || "").catch(() => "")
}

// Check for success in popup format
async function checkPopupSuccess(frame: Frame): Promise<boolean> {
  const text = await renderedText(frame)
  return text.includes("验证成功") || text.includes("Verification successful")
}

// Wait for a positive answer: Tencent's ticket, the popup's success text or the checked box.
async function waitForPass(
  page: Page,
  frame: Frame | undefined,
  verdict: Verdict,
  ms: number,
  signal: AbortSignal,
): Promise<boolean> {
  const until = Date.now() + ms
  while (!signal.aborted) {
    if (verdict.passed()) return true
    if (frame ? await checkPopupSuccess(frame) : await checkEmbeddedSuccess(page)) return true
    if (Date.now() >= until) break
    await sleep(Math.min(300, until - Date.now()), signal)
  }
  return verdict.passed()
}

// Ask for a new challenge so the next attempt does not repeat the same image.
async function refreshChallenge(page: Page, frame: Frame | undefined, signal: AbortSignal): Promise<void> {
  const control = (frame ?? page).locator(frame ? POPUP_REFRESH : EMBEDDED_REFRESH).first()
  signal.throwIfAborted()
  const present = await control.count().catch(() => 0)
  signal.throwIfAborted()
  if (present) await control.click({ timeout: 2000 }).catch(() => {})
  await sleep(1500, signal)
}

// Click the embedded robot checkbox. Returns whether there was one to click.
async function clickRobotCheckbox(page: Page, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  const checkbox = await page
    .evaluate((sel) => {
      const el = document.querySelector(sel)
      if (!el) return undefined
      const rect = el.getBoundingClientRect()
      return rect.width > 0 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : undefined
    }, EMBEDDED_ROBOT_BOX)
    .catch(() => undefined)

  signal.throwIfAborted()
  if (!checkbox) return false
  await page.mouse.click(checkbox.x + checkbox.width / 2, checkbox.y + checkbox.height / 2)
  return true
}

// Wait for the embedded widget to open a challenge or pass, after clicking its checkbox when
// `click` is set. The checkbox is clicked once per solve: clicking it again is not a retry.
async function openEmbedded(
  page: Page,
  click: boolean,
  verdict: Verdict,
  signal: AbortSignal,
): Promise<TcaptchaChallengeType | "passed"> {
  signal.throwIfAborted()
  if (click && !(await clickRobotCheckbox(page, signal))) return "unknown"
  const until = Date.now() + 3000
  while (!signal.aborted) {
    if (verdict.passed() || (await checkEmbeddedSuccess(page))) return "passed"
    signal.throwIfAborted()
    if (await hasEmbeddedSlider(page)) return "slider"
    signal.throwIfAborted()
    const type = await detectChallengeType(page)
    if (type === "graphic" || type === "audio") return type
    // Slider markup that never became visible is not an open challenge.
    if (Date.now() >= until) return type === "slider" ? "unknown" : type
    await sleep(300, signal)
  }
  return "unknown"
}

// Solve embedded format
async function solveEmbedded(page: Page, deadline: number, signal: AbortSignal, verdict: Verdict): Promise<boolean> {
  let clicked = false
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && Date.now() < deadline && !signal.aborted; attempt++) {
    // Check if already solved
    if (verdict.passed() || (await checkEmbeddedSuccess(page))) {
      console.log("[tcaptcha] embedded: verified ✓")
      return true
    }

    // The robot checkbox comes first; it passes or opens a slider, graphic or audio challenge.
    signal.throwIfAborted()
    if (!(await hasEmbeddedSlider(page))) {
      signal.throwIfAborted()
      let state: TcaptchaChallengeType | "passed" = await detectChallengeType(page)
      signal.throwIfAborted()
      if (state !== "graphic" && state !== "audio") {
        const click: boolean = !clicked && state === "one-click"
        clicked ||= click
        state = await openEmbedded(page, click, verdict, signal)
      }
      if (state === "passed") {
        console.log("[tcaptcha] embedded: passed on checkbox ✓")
        return true
      }
      if (state === "graphic" || state === "audio")
        return solvePictureOrAudio(page, undefined, state, deadline, signal, verdict)
      if (state !== "slider") {
        console.log(`[tcaptcha] embedded: no challenge opened (${state})`)
        return false
      }
    }

    // Get challenge info
    const info = await readSlider(page, {
      bg: EMBEDDED_BG_IMG,
      piece: EMBEDDED_PIECE,
      handle: EMBEDDED_HANDLE,
      sizedPiece: false,
    })
    signal.throwIfAborted()
    if (!info) {
      console.log("[tcaptcha] embedded: could not get challenge info, refreshing")
      await refreshChallenge(page, undefined, signal)
      continue
    }

    // Calculate drag distance
    const distance = await calculateDragDistance(page, info, deadline, signal)
    if (distance === undefined || distance <= 3) {
      console.log(`[tcaptcha] embedded: invalid distance ${distance?.toFixed(1)}, refreshing`)
      await refreshChallenge(page, undefined, signal)
      continue
    }

    const handle = await page
      .locator(EMBEDDED_HANDLE)
      .first()
      .boundingBox({ timeout: 2000 })
      .catch(() => null)
    if (!handle) {
      console.log("[tcaptcha] embedded: slider handle not visible")
      continue
    }

    console.log(`[tcaptcha] embedded: attempt ${attempt}, dragging ${distance.toFixed(1)}px`)

    // Perform drag
    await humanDrag(page, handle, distance, signal)
    await sleep(1000, signal)

    // Check result
    if (await waitForPass(page, undefined, verdict, 3000, signal)) {
      console.log(`[tcaptcha] embedded: ✓ solved on attempt ${attempt}`)
      return true
    }

    console.log(`[tcaptcha] embedded: attempt ${attempt} failed`)
    await sleep(500, signal)
  }

  return verdict.passed()
}

// The popup's frame loads late on open and reloads after a rejected drag, so give it a moment.
// A popup with neither wrapper nor frame for a second is closed.
async function waitForChallengeFrame(page: Page, ms: number, signal: AbortSignal): Promise<Frame | undefined> {
  const until = Date.now() + ms
  let closedSince: number | undefined
  while (!signal.aborted) {
    const widget = await locateWidget(page, signal)
    if (widget.frame) return widget.frame
    if (widget.format === "none") closedSince ??= Date.now()
    else closedSince = undefined
    if (Date.now() >= until || (closedSince !== undefined && Date.now() - closedSince >= 1000)) return undefined
    await sleep(Math.min(250, until - Date.now()), signal)
  }
  return undefined
}

// The pass is already certain; give the popup a moment to close. A navigation that destroys
// the context, or the solve budget running out, ends the wait without undoing the pass.
async function waitForPopupClose(page: Page, signal: AbortSignal): Promise<void> {
  for (let j = 0; j < 20 && !signal.aborted; j++) {
    if ((await locateWidget(page, signal)).format !== "popup") return
    await sleep(400, signal).catch(() => {})
  }
}

// Solve popup format (iframe-based)
async function solvePopup(page: Page, deadline: number, signal: AbortSignal, verdict: Verdict): Promise<boolean> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && Date.now() < deadline && !signal.aborted; attempt++) {
    if (verdict.passed()) return true

    const frame = await waitForChallengeFrame(page, Math.min(5000, deadline - Date.now()), signal)
    if (!frame) {
      // Only Tencent's answer counts; a popup that closed or never loaded is not a pass.
      console.log("[tcaptcha] popup: no challenge frame and no pass")
      return verdict.passed()
    }

    // Check if already solved
    if (await checkPopupSuccess(frame)) {
      console.log("[tcaptcha] popup: already solved ✓")
      return true
    }

    const type = await detectChallengeType(page, frame)
    signal.throwIfAborted()
    if (type === "graphic" || type === "audio") return solvePictureOrAudio(page, frame, type, deadline, signal, verdict)

    // Get challenge info
    const info = await readSlider(frame, {
      bg: POPUP_SLIDE_BG,
      piece: POPUP_PIECE,
      handle: POPUP_HANDLE,
      sizedPiece: true,
    })
    signal.throwIfAborted()
    if (!info) {
      console.log("[tcaptcha] popup: could not get challenge info, refreshing")
      await refreshChallenge(page, frame, signal)
      continue
    }

    // Calculate drag distance
    const distance = await calculateDragDistance(frame, info, deadline, signal)
    if (distance === undefined || distance <= 3) {
      console.log(`[tcaptcha] popup: invalid distance ${distance?.toFixed(1)}, refreshing`)
      await refreshChallenge(page, frame, signal)
      continue
    }

    // page.mouse takes page coordinates; a frame locator's box already includes the iframe offset.
    const handle = await frame
      .locator(POPUP_HANDLE)
      .first()
      .boundingBox({ timeout: 2000 })
      .catch(() => null)
    if (!handle) {
      console.log("[tcaptcha] popup: slider handle not visible")
      continue
    }

    console.log(`[tcaptcha] popup: attempt ${attempt}, dragging ${distance.toFixed(1)}px`)

    // Perform drag
    await humanDrag(page, handle, distance, signal)
    await sleep(1000, signal)

    // Check result
    for (let i = 0; i < 16 && !signal.aborted; i++) {
      const current = await findChallengeFrame(page, signal)
      if (verdict.passed() || (current && (await checkPopupSuccess(current)))) {
        console.log(`[tcaptcha] popup: ✓ solved on attempt ${attempt}`)
        await waitForPopupClose(page, signal)
        return true
      }

      // A rejected drag reloads the frame for a moment; a missing frame is not a pass.
      if (current) {
        const text = await renderedText(current)
        if (text.includes("验证失败") || text.includes("点击刷新") || text.includes("try again")) {
          console.log(`[tcaptcha] popup: attempt ${attempt} failed`)
          break
        }
      }

      await sleep(500, signal)
    }

    await sleep(800, signal)
  }

  return verdict.passed()
}

// Graphic and audio challenges, in the popup's frame or in the embedded widget. A graphic
// challenge falls back to audio when vision is unavailable or fails.
async function solvePictureOrAudio(
  page: Page,
  frame: Frame | undefined,
  type: "graphic" | "audio",
  deadline: number,
  signal: AbortSignal,
  verdict: Verdict,
): Promise<boolean> {
  if (type === "graphic") {
    if (await solveGraphic(page, frame, deadline, signal, verdict)) return true
    console.log("[tcaptcha] graphic failed or no vision, trying audio fallback")
  }
  return solveAudio(page, frame, deadline, signal, verdict)
}

// Solve graphic challenge using vision model (like hCaptcha image selection)
async function solveGraphic(
  page: Page,
  frame: Frame | undefined,
  deadline: number,
  signal: AbortSignal,
  verdict: Verdict,
): Promise<boolean> {
  if (!visionConfigured()) {
    console.log("[tcaptcha] graphic: vision model not configured")
    return false
  }
  const scope: Scope = frame ?? page

  for (let attempt = 1; attempt <= MAX_ATTEMPTS && Date.now() < deadline && !signal.aborted; attempt++) {
    // Get the instruction text
    const instruction = await scope
      .evaluate((sel) => document.querySelector(sel)?.textContent?.trim() || "", GRAPHIC_PROMPT)
      .catch(() => "")

    signal.throwIfAborted()
    if (!instruction) {
      console.log("[tcaptcha] graphic: no instruction found")
      return false
    }

    // Locator boxes are page coordinates, inside the challenge frame too.
    const gridBox = await scope
      .locator(GRAPHIC_IMAGE_GRID)
      .first()
      .boundingBox({ timeout: 2000 })
      .catch(() => null)

    signal.throwIfAborted()
    if (!gridBox || gridBox.width < 50 || gridBox.height < 50) {
      console.log("[tcaptcha] graphic: image grid not found")
      return false
    }

    // Take screenshot of the challenge
    const screenshot = await page
      .screenshot({
        clip: gridBox,
        type: "jpeg",
        quality: 85,
        scale: "css",
        timeout: 5000,
      })
      .catch(() => null)

    signal.throwIfAborted()
    if (!screenshot || screenshot.byteLength > MAX_VISION_IMAGE_BYTES) {
      console.log("[tcaptcha] graphic: could not capture screenshot")
      return false
    }

    // Ask vision model
    const answer = await askVision(
      screenshot,
      "image/jpeg",
      GRAPHIC_VISION_PROMPT,
      `Instruction: "${instruction}". Which images match? Return grid indices.`,
      signal,
      Math.max(1, deadline - Date.now()),
    )

    signal.throwIfAborted()
    if (answer?.type !== "grid" || !answer.tiles.length) {
      console.log("[tcaptcha] graphic: vision model did not return grid tiles")
      await sleep(1000, signal)
      continue
    }

    console.log(`[tcaptcha] graphic: vision selected tiles ${answer.tiles.join(",")}`)

    // Click on each selected tile (1-indexed)
    const items = scope.locator(GRAPHIC_IMAGE_ITEM)
    const count = await items.count().catch(() => 0)
    for (const tile of answer.tiles) {
      if (tile < 1 || tile > count) continue
      const box = await items
        .nth(tile - 1)
        .boundingBox({ timeout: 1000 })
        .catch(() => null)
      signal.throwIfAborted()
      if (!box) continue
      const x = box.x + box.width / 2
      const y = box.y + box.height / 2
      await page.mouse.move(x, y, { steps: 8 })
      await sleep(100 + Math.random() * 100, signal)
      await page.mouse.click(x, y)
      await sleep(200 + Math.random() * 200, signal)
    }

    // Look for and click submit button
    const submit = scope.locator(GRAPHIC_SUBMIT).first()
    const present = await submit.count().catch(() => 0)
    signal.throwIfAborted()
    if (present) await submit.click({ timeout: 2000 }).catch(() => {})

    // Check if solved
    if (await waitForPass(page, frame, verdict, 4000, signal)) {
      console.log(`[tcaptcha] graphic: ✓ solved on attempt ${attempt}`)
      return true
    }

    console.log(`[tcaptcha] graphic: attempt ${attempt} failed`)
    await refreshChallenge(page, frame, signal)
  }

  return false
}

// Read decoded audio incrementally in its document so proxy, cookies and browser access
// rules still apply. The request client buffers whole responses before exposing them.
async function downloadAudio(
  scope: Scope,
  url: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Uint8Array | undefined> {
  signal.throwIfAborted()
  if (!/^https?:\/\//i.test(url) || timeoutMs <= 0) return undefined
  const bytes = await scope
    .evaluate(
      async ({ url, maxBytes, timeoutMs }) => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
        try {
          const response = await fetch(url, { credentials: "include", signal: controller.signal })
          if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes) return
          reader = response.body.getReader()
          const chunks: Uint8Array[] = []
          let size = 0
          while (true) {
            const next = await reader.read()
            if (next.done) break
            size += next.value.byteLength
            if (size > maxBytes) return
            chunks.push(next.value)
          }
          if (!size) return
          const bytes = new Uint8Array(size)
          let offset = 0
          for (const chunk of chunks) {
            bytes.set(chunk, offset)
            offset += chunk.byteLength
          }
          return Array.from(bytes)
        } catch {
          return
        } finally {
          controller.abort()
          clearTimeout(timer)
          await reader?.cancel().catch(() => {})
          reader?.releaseLock()
        }
      },
      { url, maxBytes: MAX_AUDIO_BYTES, timeoutMs },
    )
    .catch(() => undefined)
  signal.throwIfAborted()
  return bytes ? new Uint8Array(bytes) : undefined
}

// Solve audio challenge using speech-to-text
async function solveAudio(
  page: Page,
  frame: Frame | undefined,
  deadline: number,
  signal: AbortSignal,
  verdict: Verdict,
): Promise<boolean> {
  const scope: Scope = frame ?? page
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && Date.now() < deadline && !signal.aborted; attempt++) {
    // Find audio play button and get audio URL
    const audioData = await scope
      .evaluate(
        ([playSel, inputSel]) => {
          const playBtn = document.querySelector(playSel)
          const input = document.querySelector(inputSel) as HTMLInputElement | null
          // Look for audio element or data attribute with audio URL
          const audioEl = document.querySelector("audio")
          const attribute = playBtn?.getAttribute("data-audio")
          const audioUrl =
            audioEl?.currentSrc || audioEl?.src || (attribute ? new URL(attribute, document.baseURI).href : "")
          return {
            hasPlayBtn: !!playBtn,
            hasInput: !!input,
            audioUrl,
          }
        },
        [AUDIO_PLAY_BTN, AUDIO_INPUT] as const,
      )
      .catch(() => ({ hasPlayBtn: false, hasInput: false, audioUrl: "" }))

    signal.throwIfAborted()
    if (!audioData.hasPlayBtn || !audioData.hasInput) {
      // Try to switch to audio mode
      const switched = await scope
        .locator(AUDIO_SWITCH)
        .first()
        .click({ timeout: 2000 })
        .then(() => true)
        .catch(() => false)

      if (!switched) {
        console.log("[tcaptcha] audio: could not find or switch to audio mode")
        return false
      }

      await sleep(1500, signal)
      continue
    }

    // If we have an audio URL, transcribe it
    if (audioData.audioUrl) {
      const audioBytes = await downloadAudio(scope, audioData.audioUrl, Math.min(10_000, deadline - Date.now()), signal)

      if (!audioBytes) {
        console.log("[tcaptcha] audio: could not fetch audio")
        await sleep(1000, signal)
        continue
      }

      // Transcribe
      const transcript = await transcribeAudioBytes(
        audioBytes,
        signal,
        "audio.mp3",
        "zh", // TCaptcha audio is usually in Chinese
      )

      signal.throwIfAborted()
      if (!transcript) {
        console.log("[tcaptcha] audio: transcription failed")
        await sleep(1000, signal)
        continue
      }

      console.log(`[tcaptcha] audio: transcribed "${transcript}"`)

      // Type the answer
      const input = scope.locator(AUDIO_INPUT).first()
      await input.fill(transcript, { timeout: 2000 }).catch(() => {})
      await sleep(500, signal)

      // Submit
      const submitted = await scope
        .locator(AUDIO_SUBMIT)
        .first()
        .click({ timeout: 2000 })
        .then(() => true)
        .catch(() => false)

      signal.throwIfAborted()
      if (!submitted) {
        // Try pressing Enter
        await input.press("Enter", { timeout: 2000 }).catch(() => {})
      }

      // Check if solved
      if (await waitForPass(page, frame, verdict, 4000, signal)) {
        console.log(`[tcaptcha] audio: ✓ solved on attempt ${attempt}`)
        return true
      }
    } else {
      console.log("[tcaptcha] audio: no audio URL found, clicking play")
      // Click play and wait for audio
      await scope
        .locator(AUDIO_PLAY_BTN)
        .first()
        .click({ timeout: 2000 })
        .catch(() => {})
      await sleep(2000, signal)
    }

    console.log(`[tcaptcha] audio: attempt ${attempt} failed`)
    await sleep(500, signal)
  }

  return false
}

export async function solveTcaptcha(page: Page, timeoutMs = 30_000, signal?: AbortSignal): Promise<boolean> {
  if (timeoutMs <= 0 || signal?.aborted) return false
  const budget = new RequestBudget(timeoutMs, signal)
  const abort = budget.signal
  const verdict = watchVerdict(page)
  try {
    return await budget.run(async () => {
      budget.check()
      const widget = await locateWidget(page, abort)
      budget.check()
      console.log(`[tcaptcha] detected format: ${widget.format}`)
      if (widget.format === "none") return false
      return widget.format === "embedded"
        ? await solveEmbedded(page, budget.deadline, abort, verdict)
        : await solvePopup(page, budget.deadline, abort, verdict)
    })
  } catch (err) {
    // A confirmed pass can survive navigation, but not request cancellation or expiry.
    if (!abort.aborted && budget.remaining() > 0 && verdict.passed()) return true
    if (!abort.aborted) console.log("[tcaptcha] error:", err instanceof Error ? err.message : err)
    return false
  } finally {
    verdict.stop()
    budget.dispose()
  }
}

export async function hasTcaptchaWidget(page: Page, timeout = 2000, signal?: AbortSignal): Promise<boolean> {
  if (timeout <= 0 || signal?.aborted) return false
  const budget = new RequestBudget(timeout, signal)
  try {
    return await budget.run(async () => {
      budget.check()
      while (budget.remaining() > 0) {
        const widget = await locateWidget(page, budget.signal)
        budget.check()
        if (widget.format !== "none") return true
        await sleep(Math.min(200, budget.remaining()), budget.signal)
      }
      return false
    })
  } catch {
    return false
  } finally {
    budget.dispose()
  }
}
