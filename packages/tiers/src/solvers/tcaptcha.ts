import { sleep } from "../utils/deadline"
import { transcribeAudioBytes } from "./stt"
import { cropSpriteAtlas, matchTcaptchaPiece, type RgbaImage } from "./tcaptchaImage"
import { askVision, MAX_VISION_IMAGE_BYTES, visionConfigured } from "./vision"

// Tencent TCaptcha solver - supports Slider, Graphic, and Audio challenges.
//
// Challenge types:
//   1. Slider: Drag puzzle piece to complete image (most common)
//   2. Graphic: Click on images matching a prompt (like hCaptcha)
//   3. Audio: Listen and transcribe audio (accessibility fallback)
//   4. One-Click: Robot checkbox that may auto-pass
//
// Formats:
//   1. Popup format: #tcaptcha_wrapper_transform_dy or #t_mask with iframe
//   2. Embedded format: .tencent-captcha-dy__content with inline widget
//
// Flow:
//   1. Detect TCaptcha widget (popup or embedded)
//   2. Detect challenge type (slider, graphic, audio)
//   3. Solve using appropriate method
//   4. Verify success by checking for success state

import type { Frame, Page } from "patchright"

type Box = { x: number; y: number; width: number; height: number }

const MAX_ATTEMPTS = 5
const DRAG_STEPS = 22
const OVERSHOOT_RANGE: [number, number] = [2.5, 5.5]

// Selectors for popup format (iframe-based)
const POPUP_WRAPPER = "#tcaptcha_wrapper_transform_dy, #t_mask"
const POPUP_SLIDE_BG = "#slideBg"
const POPUP_PIECE = ".tc-fg-item:not(.tc-slider-normal)"
const POPUP_HANDLE = ".tc-fg-item.tc-slider-normal"
const POPUP_CLOSE = ".tc-close-icon"

// Selectors for embedded format (inline widget)
const EMBEDDED_CONTENT = ".tencent-captcha-dy__content"
const EMBEDDED_SLIDER_WRAP = ".tencent-captcha-dy__slider-type-wrap"
const EMBEDDED_BG_IMG = ".tencent-captcha-dy__verify-bg-img"
const EMBEDDED_PIECE = ".tencent-captcha-dy__fg-item"
const EMBEDDED_HANDLE = ".tencent-captcha-dy__slider-block"
const EMBEDDED_CHECKBOX = "#tencent-captcha-dy__robot_checkBox_id"
const EMBEDDED_ROBOT_BOX = ".tencent-captcha-dy__robot-box"

// Selectors for graphic challenge (image selection)
const GRAPHIC_WRAP = ".tencent-captcha-dy__click-type-wrap, .tc-click-wrap"
const GRAPHIC_PROMPT = ".tencent-captcha-dy__header-text, .tc-prompt-text"
const GRAPHIC_IMAGE_GRID = ".tencent-captcha-dy__image-area, .tc-image-wrap"
const GRAPHIC_IMAGE_ITEM = ".tencent-captcha-dy__image-item, .tc-image-item"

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

// Detect which TCaptcha format is present
async function detectFormat(page: Page): Promise<TcaptchaFormat> {
  return page.evaluate(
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
}

// Detect challenge type (slider, graphic, audio, one-click)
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

// Find the TCaptcha challenge iframe (popup format only)
async function findTcaptchaFrame(page: Page): Promise<Frame | undefined> {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue
    try {
      const hasSlideBg = await frame.evaluate(() => Boolean(document.querySelector("#slideBg"))).catch(() => false)
      if (hasSlideBg) return frame
    } catch {
      // Frame may be detached
    }
  }
  return undefined
}

// Check if the TCaptcha widget is visible
export async function isTcaptchaVisible(page: Page): Promise<boolean> {
  const format = await detectFormat(page).catch(() => "none" as const)
  return format !== "none"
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

// Read image from URL and return pixel data
async function fetchImagePixels(
  page: Page,
  imageUrl: string,
): Promise<{ width: number; height: number; pixels: number[] } | undefined> {
  return page
    .evaluate(async (url) => {
      return new Promise<{ width: number; height: number; pixels: number[] } | undefined>((resolve) => {
        const img = new Image()
        const timer = setTimeout(() => resolve(undefined), 10000)
        img.crossOrigin = "anonymous"
        img.onerror = () => {
          clearTimeout(timer)
          resolve(undefined)
        }
        img.onload = () => {
          clearTimeout(timer)
          try {
            const canvas = document.createElement("canvas")
            canvas.width = img.naturalWidth
            canvas.height = img.naturalHeight
            const ctx = canvas.getContext("2d")
            if (!ctx) {
              resolve(undefined)
              return
            }
            ctx.drawImage(img, 0, 0)
            const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
            resolve({
              width: canvas.width,
              height: canvas.height,
              pixels: Array.from(imageData.data),
            })
          } catch {
            resolve(undefined)
          }
        }
        img.src = url
      })
    }, imageUrl)
    .catch(() => undefined)
}

// Get challenge info for embedded format
async function getEmbeddedChallengeInfo(page: Page): Promise<
  | {
      bgUrl: string
      bgRect: Box
      pieceUrl: string
      pieceRect: Box
      pieceBgPos: { x: number; y: number }
      pieceBgSize: { w: number; h: number }
      handleRect: Box
      sliderAreaRect: Box
    }
  | undefined
> {
  return page
    .evaluate(
      ([bgSel, pieceSel, handleSel, _areaSel]) => {
        const bg = document.querySelector(bgSel)
        const piece = document.querySelector(pieceSel)
        const handle = document.querySelector(handleSel)
        const area = document.querySelector(".tencent-captcha-dy__verify-slider-area")

        if (!bg || !piece || !handle) return undefined

        const bgStyle = getComputedStyle(bg)
        const pieceStyle = getComputedStyle(piece)

        // Extract URL from background-image
        const extractUrl = (bgImage: string) => {
          const match = /url\(["']?(.*?)["']?\)/.exec(bgImage)
          return match?.[1] || ""
        }

        const bgRect = bg.getBoundingClientRect()
        const pieceRect = piece.getBoundingClientRect()
        const handleRect = handle.getBoundingClientRect()
        const areaRect = area?.getBoundingClientRect() || handleRect

        // Parse background-position
        const posParts = (pieceStyle.backgroundPosition || "0px 0px").split(/\s+/)
        const posX = Number.parseFloat(posParts[0]) || 0
        const posY = Number.parseFloat(posParts[1]) || 0

        // Parse background-size
        const sizeParts = (pieceStyle.backgroundSize || "auto").split(/\s+/)
        const sizeW = Number.parseFloat(sizeParts[0]) || pieceRect.width
        const sizeH = Number.parseFloat(sizeParts[1] || sizeParts[0]) || pieceRect.height

        return {
          bgUrl: extractUrl(bgStyle.backgroundImage),
          bgRect: { x: bgRect.x, y: bgRect.y, width: bgRect.width, height: bgRect.height },
          pieceUrl: extractUrl(pieceStyle.backgroundImage),
          pieceRect: { x: pieceRect.x, y: pieceRect.y, width: pieceRect.width, height: pieceRect.height },
          pieceBgPos: { x: posX, y: posY },
          pieceBgSize: { w: sizeW, h: sizeH },
          handleRect: { x: handleRect.x, y: handleRect.y, width: handleRect.width, height: handleRect.height },
          sliderAreaRect: { x: areaRect.x, y: areaRect.y, width: areaRect.width, height: areaRect.height },
        }
      },
      [EMBEDDED_BG_IMG, EMBEDDED_PIECE, EMBEDDED_HANDLE, ".tencent-captcha-dy__verify-slider-area"] as const,
    )
    .catch(() => undefined)
}

// Get challenge info for popup format (iframe-based)
async function getPopupChallengeInfo(frame: Frame): Promise<
  | {
      bgRect: Box
      pieceRect: Box
      pieceBgPos: { x: number; y: number }
      pieceBgSize: { w: number; h: number }
      handleRect: Box
    }
  | undefined
> {
  return frame
    .evaluate(
      ([bgSel, _pieceSel, handleSel]) => {
        const bg = document.querySelector(bgSel)
        const handle = document.querySelector(handleSel)

        // Find the puzzle piece (not the slider handle)
        let piece: Element | null = null
        for (const el of document.querySelectorAll(".tc-fg-item")) {
          const cls = el.className || ""
          if (cls.includes("tc-slider")) continue
          const rect = el.getBoundingClientRect()
          if (rect.width >= 40 && rect.width <= 90 && rect.height >= 40 && rect.height <= 90) {
            piece = el
            break
          }
        }

        if (!bg || !piece || !handle) return undefined

        const pieceStyle = getComputedStyle(piece)

        const bgRect = bg.getBoundingClientRect()
        const pieceRect = piece.getBoundingClientRect()
        const handleRect = handle.getBoundingClientRect()

        // Parse background-position
        const posParts = (pieceStyle.backgroundPosition || "0px 0px").split(/\s+/)
        const posX = Number.parseFloat(posParts[0]) || 0
        const posY = Number.parseFloat(posParts[1]) || 0

        // Parse background-size
        const sizeParts = (pieceStyle.backgroundSize || "auto").replace("/", " ").split(/\s+/)
        const sizeW = Number.parseFloat(sizeParts[0]) || pieceRect.width
        const sizeH = Number.parseFloat(sizeParts[1] || sizeParts[0]) || pieceRect.height

        return {
          bgRect: { x: bgRect.x, y: bgRect.y, width: bgRect.width, height: bgRect.height },
          pieceRect: { x: pieceRect.x, y: pieceRect.y, width: pieceRect.width, height: pieceRect.height },
          pieceBgPos: { x: posX, y: posY },
          pieceBgSize: { w: sizeW, h: sizeH },
          handleRect: { x: handleRect.x, y: handleRect.y, width: handleRect.width, height: handleRect.height },
        }
      },
      [POPUP_SLIDE_BG, POPUP_PIECE, POPUP_HANDLE] as const,
    )
    .catch(() => undefined)
}

// Calculate drag distance using image matching
async function calculateDragDistance(
  page: Page,
  bgUrl: string,
  pieceUrl: string,
  bgRect: Box,
  pieceRect: Box,
  pieceBgPos: { x: number; y: number },
  pieceBgSize: { w: number; h: number },
): Promise<number | undefined> {
  // Fetch background image
  const bgImage = await fetchImagePixels(page, bgUrl)
  if (!bgImage) {
    console.log("[tcaptcha] failed to fetch background image")
    return undefined
  }

  // Fetch piece sprite atlas
  const atlasImage = await fetchImagePixels(page, pieceUrl)
  if (!atlasImage) {
    console.log("[tcaptcha] failed to fetch piece atlas")
    return undefined
  }

  // Crop piece from atlas
  const cropped = cropSpriteAtlas(
    atlasImage.pixels,
    atlasImage.width,
    atlasImage.height,
    pieceBgPos.x,
    pieceBgPos.y,
    pieceBgSize.w,
    pieceBgSize.h,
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

// Human-like drag: smoothstep acceleration, overshoot, then correction
async function humanDrag(page: Page, handle: Box, distance: number, signal?: AbortSignal): Promise<void> {
  const startX = handle.x + handle.width / 2
  const startY = handle.y + handle.height / 2

  // Move to handle
  await page.mouse.move(startX, startY, { steps: 5 })
  await sleep(80 + Math.random() * 100, signal)

  await page.mouse.down()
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
  await page.mouse.up()
}

// Check for success in embedded format
async function checkEmbeddedSuccess(page: Page): Promise<boolean> {
  return page
    .evaluate((checkboxSel) => {
      const checkbox = document.querySelector(checkboxSel)
      if (checkbox?.getAttribute("aria-checked") === "true") return true
      // Also check for success text
      const content = document.querySelector(".tencent-captcha-dy__content")
      const text = content?.textContent || ""
      return text.includes("验证成功") || text.includes("Verification successful") || text.includes("success")
    }, EMBEDDED_CHECKBOX)
    .catch(() => false)
}

// Check for success in popup format
async function checkPopupSuccess(frame: Frame): Promise<boolean> {
  return frame
    .evaluate(() => {
      const text = document.body?.innerText || ""
      return text.includes("验证成功") || text.includes("Verification successful")
    })
    .catch(() => false)
}

// Click the embedded checkbox to trigger slider challenge
async function triggerEmbeddedSlider(page: Page, signal?: AbortSignal): Promise<boolean> {
  const checkbox = await page
    .evaluate((sel) => {
      const el = document.querySelector(sel)
      if (!el) return undefined
      const rect = el.getBoundingClientRect()
      return rect.width > 0 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : undefined
    }, EMBEDDED_ROBOT_BOX)
    .catch(() => undefined)

  if (!checkbox) return false

  // Click the checkbox
  await page.mouse.click(checkbox.x + checkbox.width / 2, checkbox.y + checkbox.height / 2)
  await sleep(1500, signal)

  // Check if slider appeared
  return hasEmbeddedSlider(page)
}

// Solve embedded format
async function solveEmbedded(page: Page, deadline: number, signal?: AbortSignal): Promise<boolean> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && Date.now() < deadline && !signal?.aborted; attempt++) {
    // Check if already solved
    if (await checkEmbeddedSuccess(page)) {
      console.log("[tcaptcha] embedded: already solved ✓")
      return true
    }

    // Check if slider challenge is active
    if (!(await hasEmbeddedSlider(page))) {
      // Try to trigger the slider by clicking checkbox
      const triggered = await triggerEmbeddedSlider(page, signal)
      if (!triggered) {
        console.log("[tcaptcha] embedded: could not trigger slider challenge")
        return await checkEmbeddedSuccess(page)
      }
      await sleep(1000, signal)
    }

    // Get challenge info
    const info = await getEmbeddedChallengeInfo(page)
    if (!info) {
      console.log("[tcaptcha] embedded: could not get challenge info")
      await sleep(1000, signal)
      continue
    }

    // Calculate drag distance
    const distance = await calculateDragDistance(
      page,
      info.bgUrl,
      info.pieceUrl,
      info.bgRect,
      info.pieceRect,
      info.pieceBgPos,
      info.pieceBgSize,
    )

    if (!distance || distance <= 3) {
      console.log(`[tcaptcha] embedded: invalid distance ${distance?.toFixed(1)}, retrying`)
      await sleep(1000, signal)
      continue
    }

    console.log(`[tcaptcha] embedded: attempt ${attempt}, dragging ${distance.toFixed(1)}px`)

    // Perform drag
    await humanDrag(page, info.handleRect, distance, signal)
    await sleep(1000, signal)

    // Check result
    for (let i = 0; i < 10 && !signal?.aborted; i++) {
      if (await checkEmbeddedSuccess(page)) {
        console.log(`[tcaptcha] embedded: ✓ solved on attempt ${attempt}`)
        return true
      }
      await sleep(300, signal)
    }

    console.log(`[tcaptcha] embedded: attempt ${attempt} failed`)
    await sleep(500, signal)
  }

  return false
}

// Solve popup format (iframe-based)
async function solvePopup(page: Page, deadline: number, signal?: AbortSignal): Promise<boolean> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && Date.now() < deadline && !signal?.aborted; attempt++) {
    const format = await detectFormat(page)
    if (format !== "popup") {
      console.log("[tcaptcha] popup: widget no longer visible")
      return true
    }

    const frame = await findTcaptchaFrame(page)
    if (!frame) {
      console.log("[tcaptcha] popup: no challenge frame found")
      return true
    }

    // Check if already solved
    if (await checkPopupSuccess(frame)) {
      console.log("[tcaptcha] popup: already solved ✓")
      return true
    }

    // Get challenge info
    const info = await getPopupChallengeInfo(frame)
    if (!info) {
      console.log("[tcaptcha] popup: could not get challenge info, resetting")
      await frame.click(POPUP_CLOSE, { timeout: 3000 }).catch(() => {})
      await sleep(1500, signal)
      continue
    }

    // Get image URLs from frame
    const urls = await frame
      .evaluate(
        ([bgSel, pieceSel]) => {
          const bg = document.querySelector(bgSel)
          const piece = document.querySelector(pieceSel)
          const getUrl = (el: Element | null) => {
            if (!el) return ""
            const style = getComputedStyle(el)
            const match = /url\(["']?(.*?)["']?\)/.exec(style.backgroundImage)
            return match?.[1] || ""
          }
          return { bgUrl: getUrl(bg), pieceUrl: getUrl(piece) }
        },
        [POPUP_SLIDE_BG, ".tc-fg-item:not(.tc-slider-normal)"] as const,
      )
      .catch(() => ({ bgUrl: "", pieceUrl: "" }))

    if (!urls.bgUrl || !urls.pieceUrl) {
      console.log("[tcaptcha] popup: could not get image URLs")
      await sleep(1000, signal)
      continue
    }

    // Calculate drag distance
    const distance = await calculateDragDistance(
      page,
      urls.bgUrl,
      urls.pieceUrl,
      info.bgRect,
      info.pieceRect,
      info.pieceBgPos,
      info.pieceBgSize,
    )

    if (!distance || distance <= 3) {
      console.log(`[tcaptcha] popup: invalid distance ${distance?.toFixed(1)}, resetting`)
      await frame.click(POPUP_CLOSE, { timeout: 3000 }).catch(() => {})
      await sleep(1500, signal)
      continue
    }

    console.log(`[tcaptcha] popup: attempt ${attempt}, dragging ${distance.toFixed(1)}px`)

    // Perform drag
    await humanDrag(page, info.handleRect, distance, signal)
    await sleep(1000, signal)

    // Check result
    for (let i = 0; i < 16 && !signal?.aborted; i++) {
      const currentFrame = await findTcaptchaFrame(page)
      if (!currentFrame) {
        console.log(`[tcaptcha] popup: ✓ solved on attempt ${attempt}`)
        return true
      }

      if (await checkPopupSuccess(currentFrame)) {
        console.log(`[tcaptcha] popup: ✓ solved on attempt ${attempt}`)
        // Wait for popup to close
        for (let j = 0; j < 20 && !signal?.aborted; j++) {
          if ((await detectFormat(page)) !== "popup") break
          await sleep(400, signal)
        }
        return true
      }

      const text = await currentFrame.evaluate(() => document.body?.innerText || "").catch(() => "")
      if (text.includes("验证失败") || text.includes("点击刷新") || text.includes("try again")) {
        console.log(`[tcaptcha] popup: attempt ${attempt} failed`)
        break
      }

      await sleep(500, signal)
    }

    await sleep(800, signal)
  }

  return false
}

// Solve graphic challenge using vision model (like hCaptcha image selection)
async function solveGraphic(page: Page, deadline: number, signal?: AbortSignal): Promise<boolean> {
  if (!visionConfigured()) {
    console.log("[tcaptcha] graphic: vision model not configured")
    return false
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS && Date.now() < deadline && !signal?.aborted; attempt++) {
    // Get the instruction text
    const instruction = await page
      .evaluate((sel) => document.querySelector(sel)?.textContent?.trim() || "", GRAPHIC_PROMPT)
      .catch(() => "")

    if (!instruction) {
      console.log("[tcaptcha] graphic: no instruction found")
      return false
    }

    // Find the image grid container
    const gridBox = await page
      .evaluate((sel) => {
        const grid = document.querySelector(sel)
        if (!grid) return null
        const rect = grid.getBoundingClientRect()
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      }, GRAPHIC_IMAGE_GRID)
      .catch(() => null)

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

    if (!answer || answer.type !== "grid" || !answer.tiles?.length) {
      console.log("[tcaptcha] graphic: vision model did not return grid tiles")
      await sleep(1000, signal)
      continue
    }

    console.log(`[tcaptcha] graphic: vision selected tiles ${answer.tiles.join(",")}`)

    // Get image items and click on selected ones
    const items = await page
      .evaluate((sel) => {
        const elements = document.querySelectorAll(sel)
        return Array.from(elements).map((el) => {
          const rect = el.getBoundingClientRect()
          return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
        })
      }, GRAPHIC_IMAGE_ITEM)
      .catch(() => [] as { x: number; y: number }[])

    // Click on each selected tile (1-indexed to 0-indexed)
    for (const tileIndex of answer.tiles) {
      const idx = tileIndex - 1
      if (idx >= 0 && idx < items.length) {
        const item = items[idx]
        await page.mouse.move(item.x, item.y, { steps: 8 })
        await sleep(100 + Math.random() * 100, signal)
        await page.mouse.click(item.x, item.y)
        await sleep(200 + Math.random() * 200, signal)
      }
    }

    // Look for and click submit button
    const submitBtn = await page.$(".tencent-captcha-dy__verify-confirm-btn, .tc-verify-submit")
    if (submitBtn) {
      await submitBtn.click()
    }

    await sleep(1500, signal)

    // Check if solved
    if ((await detectFormat(page)) === "none") {
      console.log(`[tcaptcha] graphic: ✓ solved on attempt ${attempt}`)
      return true
    }

    console.log(`[tcaptcha] graphic: attempt ${attempt} failed`)
    await sleep(500, signal)
  }

  return false
}

// Solve audio challenge using speech-to-text
async function solveAudio(page: Page, deadline: number, signal?: AbortSignal): Promise<boolean> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && Date.now() < deadline && !signal?.aborted; attempt++) {
    // Find audio play button and get audio URL
    const audioData = await page
      .evaluate(
        ([playSel, inputSel]) => {
          const playBtn = document.querySelector(playSel)
          const input = document.querySelector(inputSel) as HTMLInputElement | null
          // Look for audio element or data attribute with audio URL
          const audioEl = document.querySelector("audio")
          const audioUrl = audioEl?.src || playBtn?.getAttribute("data-audio") || ""
          return {
            hasPlayBtn: !!playBtn,
            hasInput: !!input,
            audioUrl,
          }
        },
        [AUDIO_PLAY_BTN, AUDIO_INPUT] as const,
      )
      .catch(() => ({ hasPlayBtn: false, hasInput: false, audioUrl: "" }))

    if (!audioData.hasPlayBtn || !audioData.hasInput) {
      // Try to switch to audio mode
      const switched = await page
        .click(AUDIO_SWITCH, { timeout: 2000 })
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
      // Fetch audio bytes
      const audioBytes = await page
        .evaluate(async (url) => {
          const response = await fetch(url)
          const buffer = await response.arrayBuffer()
          return Array.from(new Uint8Array(buffer))
        }, audioData.audioUrl)
        .catch(() => null)

      if (!audioBytes) {
        console.log("[tcaptcha] audio: could not fetch audio")
        await sleep(1000, signal)
        continue
      }

      // Transcribe
      const transcript = await transcribeAudioBytes(
        new Uint8Array(audioBytes),
        signal,
        "audio.mp3",
        "zh", // TCaptcha audio is usually in Chinese
      )

      if (!transcript) {
        console.log("[tcaptcha] audio: transcription failed")
        await sleep(1000, signal)
        continue
      }

      console.log(`[tcaptcha] audio: transcribed "${transcript}"`)

      // Type the answer
      await page.fill(AUDIO_INPUT, transcript)
      await sleep(500, signal)

      // Submit
      const submitted = await page
        .click(AUDIO_SUBMIT, { timeout: 2000 })
        .then(() => true)
        .catch(() => false)

      if (!submitted) {
        // Try pressing Enter
        await page.press(AUDIO_INPUT, "Enter")
      }

      await sleep(1500, signal)

      // Check if solved
      if ((await detectFormat(page)) === "none") {
        console.log(`[tcaptcha] audio: ✓ solved on attempt ${attempt}`)
        return true
      }
    } else {
      console.log("[tcaptcha] audio: no audio URL found, clicking play")
      // Click play and wait for audio
      await page.click(AUDIO_PLAY_BTN, { timeout: 2000 }).catch(() => {})
      await sleep(2000, signal)
    }

    console.log(`[tcaptcha] audio: attempt ${attempt} failed`)
    await sleep(500, signal)
  }

  return false
}

export async function solveTcaptcha(page: Page, timeoutMs = 30_000, signal?: AbortSignal): Promise<boolean> {
  if (timeoutMs <= 0 || signal?.aborted) return false

  signal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, timeoutMs))])
    : AbortSignal.timeout(Math.max(1, timeoutMs))

  const deadline = Date.now() + timeoutMs

  try {
    const format = await detectFormat(page)
    console.log(`[tcaptcha] detected format: ${format}`)

    if (format === "none") {
      console.log("[tcaptcha] no widget detected")
      return false
    }

    // Detect challenge type
    const challengeType = await detectChallengeType(page)
    console.log(`[tcaptcha] detected challenge type: ${challengeType}`)

    // Handle different challenge types
    switch (challengeType) {
      case "graphic":
        // Try vision model for graphic challenges
        if (visionConfigured()) {
          const solved = await solveGraphic(page, deadline, signal)
          if (solved) return true
        }
        // Fall back to audio if available
        console.log("[tcaptcha] graphic failed or no vision, trying audio fallback")
        return await solveAudio(page, deadline, signal)

      case "audio":
        return await solveAudio(page, deadline, signal)

      case "one-click": {
        // One-click challenges may auto-pass, check success
        await sleep(500, signal)
        if ((await detectFormat(page)) === "none") {
          console.log("[tcaptcha] one-click: auto-passed ✓")
          return true
        }
        // If not auto-passed, it may show a slider or graphic challenge
        const nextType = await detectChallengeType(page)
        if (nextType === "slider") {
          return format === "embedded"
            ? await solveEmbedded(page, deadline, signal)
            : await solvePopup(page, deadline, signal)
        }
        if (nextType === "graphic") {
          return await solveGraphic(page, deadline, signal)
        }
        return false
      }

      default:
        // Default to slider solver
        if (format === "embedded") {
          return await solveEmbedded(page, deadline, signal)
        }
        return await solvePopup(page, deadline, signal)
    }
  } catch (err) {
    console.log("[tcaptcha] error:", err instanceof Error ? err.message : err)
    return false
  }
}

export async function hasTcaptchaWidget(page: Page, timeout = 2000): Promise<boolean> {
  const deadline = Date.now() + timeout
  const POLL_INTERVAL = 200

  while (Date.now() < deadline) {
    const format = await detectFormat(page).catch(() => "none" as const)
    if (format !== "none") return true

    // Also check for iframe with #slideBg
    const hasFrame = await findTcaptchaFrame(page)
    if (hasFrame) return true

    await sleep(POLL_INTERVAL)
  }

  return false
}
