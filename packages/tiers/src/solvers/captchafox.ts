/**
 * CaptchaFox solver
 *
 * CaptchaFox is a behavior-based CAPTCHA that evaluates real-time interaction
 * patterns like mouse movements, click timing, and motion fluidity. Unlike
 * hCaptcha or reCAPTCHA, it does NOT use image puzzles or text entry.
 *
 * Flow:
 * 1. Widget renders with a checkbox ("I am human")
 * 2. User clicks the checkbox
 * 3. CaptchaFox runs behavioral analysis + PoW challenge
 * 4. If behavior is human-like → token issued
 * 5. If suspicious → may request additional verification (rare)
 *
 * The solver clicks the checkbox with human-like behavior and waits for
 * verification to complete.
 */

import type { Frame, Page } from "patchright"
import { sleep } from "../utils/deadline"

const MAX_VERIFY_WAIT_MS = 15000
const POLL_INTERVAL_MS = 500

export async function hasCaptchaFoxWidget(page: Page, timeout = 2000): Promise<boolean> {
  const deadline = Date.now() + timeout
  const POLL_INTERVAL = 200

  while (Date.now() < deadline) {
    const hasWidget = await page
      .evaluate(() => {
        // Check for widget container
        if (document.querySelector(".captchafox, [data-sitekey]")) return true
        // Check for captchafox global
        if ("captchafox" in window) return true
        // Check for CaptchaFox classes
        if (document.querySelector('[class*="cf-button"], [class*="cf-checkbox"]')) return true
        // Check for iframe
        if (document.querySelector('iframe[src*="captchafox.com"]')) return true
        return false
      })
      .catch(() => false)

    if (hasWidget) return true
    await sleep(POLL_INTERVAL)
  }

  return false
}

async function getToken(context: Page | Frame): Promise<string | null> {
  return context
    .evaluate(() => {
      if (typeof (window as any).captchafox?.getResponse === "function") {
        const token = (window as any).captchafox.getResponse()
        if (typeof token === "string" && token.length > 10) return token
      }
      return null
    })
    .catch(() => null)
}

async function isVerified(context: Page | Frame): Promise<boolean> {
  const verified = await context
    .evaluate(() => {
      // Check for success class
      if (document.querySelector(".cf-success, [class*='cf-'][class*='success']")) return true
      // Check for checkmark icon
      if (document.querySelector(".cf-checkbox-icon, [class*='checkbox-icon']")) return true
      return false
    })
    .catch(() => false)

  if (verified) return true

  // Also check for token
  const token = await getToken(context)
  return token !== null
}

async function clickCheckbox(page: Page, context: Page | Frame): Promise<boolean> {
  // Try to find and click the checkbox
  const checkboxSelector = ".cf-checkbox, [class*='cf-checkbox'], [role='checkbox'][class*='cf-']"

  const checkboxInfo = await context
    .evaluate((sel) => {
      const checkbox = document.querySelector(sel) as HTMLElement | null
      if (!checkbox) return null
      const rect = checkbox.getBoundingClientRect()
      return {
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        visible: rect.width > 0 && rect.height > 0,
      }
    }, checkboxSelector)
    .catch(() => null)

  if (!checkboxInfo) {
    console.log("[captchafox] Checkbox not found")
    return false
  }

  if (!checkboxInfo.visible) {
    console.log("[captchafox] Checkbox not visible")
    return false
  }

  // Human-like click with slight randomness
  const offsetX = (Math.random() - 0.5) * 10
  const offsetY = (Math.random() - 0.5) * 10

  await page.mouse.click(checkboxInfo.x + offsetX, checkboxInfo.y + offsetY)
  return true
}

export async function solveCaptchaFox(page: Page, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  console.log(`[captchafox] Starting solve with ${timeoutMs}ms timeout`)

  // Find the challenge context (main page or iframe)
  let context: Page | Frame = page

  const iframeHandle = await page.$('iframe[src*="captchafox.com"]').catch(() => null)
  if (iframeHandle) {
    const frame = await iframeHandle.contentFrame()
    if (frame) context = frame
  }

  // Wait a moment for widget to fully initialize
  await sleep(300, signal)

  // Check if already solved (token present)
  const existingToken = await getToken(context)
  if (existingToken) {
    console.log("[captchafox] Already solved (token present)")
    return true
  }

  // Check if already verified visually
  if (await isVerified(context)) {
    console.log("[captchafox] Already verified")
    return true
  }

  // Click the checkbox to start verification
  const clicked = await clickCheckbox(page, context)
  if (!clicked) {
    // Widget might be in a different state, try programmatic execution
    await context
      .evaluate(() => {
        if (typeof (window as any).captchafox?.execute === "function") {
          ;(window as any).captchafox.execute()
        }
      })
      .catch(() => {})
  }

  // Wait for verification to complete
  const verifyDeadline = Math.min(deadline, Date.now() + MAX_VERIFY_WAIT_MS)
  console.log("[captchafox] Waiting for verification...")

  while (Date.now() < verifyDeadline && !signal?.aborted) {
    // Check for token
    const token = await getToken(context)
    if (token) {
      console.log(`[captchafox] Solved - token length: ${token.length}`)
      return true
    }

    // Check for visual verification
    if (await isVerified(context)) {
      // Double-check with token
      const finalToken = await getToken(context)
      if (finalToken) {
        console.log(`[captchafox] Verified - token length: ${finalToken.length}`)
        return true
      }
      // Visual verified but no token yet, keep waiting
    }

    await sleep(POLL_INTERVAL_MS, signal)
  }

  // Final check
  const finalToken = await getToken(context)
  if (finalToken) {
    console.log(`[captchafox] Solved (final) - token length: ${finalToken.length}`)
    return true
  }

  console.log("[captchafox] Verification timed out")
  return false
}
