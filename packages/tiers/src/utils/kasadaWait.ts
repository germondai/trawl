import type { Page } from "patchright"
import { RequestBudget, sleep } from "./deadline"
import { hasKasadaChallenge } from "./detect"

/** Waits for Kasada's challenge script to reload the page into the protected document. */
export async function waitForKasadaResolution(
  page: Page,
  timeoutMs: number,
  _originalUrl?: string,
  pollMs = 300,
  signal?: AbortSignal,
): Promise<"ok" | "timeout"> {
  const budget = new RequestBudget(timeoutMs, signal)
  try {
    return await budget.run(async () => {
      while (budget.remaining() > 0) {
        budget.check()
        if (page.isClosed()) return "timeout"
        const html = await page.content().catch(() => undefined)
        budget.check()
        if (html?.trim() && !hasKasadaChallenge(html)) {
          await page.waitForLoadState("load", { timeout: Math.max(1, budget.remaining()) }).catch(() => {})
          budget.check()
          const current = await page.content().catch(() => undefined)
          budget.check()
          if (current?.trim() && !hasKasadaChallenge(current)) return "ok"
        }
        await sleep(Math.min(pollMs, budget.remaining()), budget.signal)
      }
      return "timeout"
    })
  } catch (error) {
    if (budget.signal.aborted) return "timeout"
    throw error
  } finally {
    budget.dispose()
  }
}
