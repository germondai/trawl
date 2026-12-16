import type { Page } from "patchright"
import { hasKasadaChallenge } from "./detect"

async function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  if (timeoutMs <= 0) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Waits for Kasada's challenge script to reload the page into the protected document. */
export async function waitForKasadaResolution(
  page: Page,
  timeoutMs: number,
  _originalUrl?: string,
  pollMs = 300,
): Promise<"ok" | "timeout"> {
  const deadline = Date.now() + Math.max(timeoutMs, 0)
  const remaining = () => Math.max(0, deadline - Date.now())
  while (remaining() > 0) {
    const html = await within(page.content(), remaining())
    if (html && !hasKasadaChallenge(html)) {
      await within(page.waitForLoadState("load", { timeout: Math.max(1, remaining()) }), remaining())
      return "ok"
    }
    const delay = Math.min(pollMs, remaining())
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
  }
  return "timeout"
}
