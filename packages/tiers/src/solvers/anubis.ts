import type { Page } from "patchright"
import { sleep } from "../utils/deadline"
import { planPowWall } from "../utils/nativePow"

const REQUEST_TIMEOUT_MS = 5000

// Passes an Anubis wall with the same plan Tier 1 uses, through the page's cookie jar, then
// reloads. The proof runs in the PoW child process; a failure returns false to the calling tier.
export async function solveAnubis(page: Page, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  if (timeoutMs <= 0 || page.isClosed() || signal?.aborted) return false
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(1, deadline - Date.now())
  try {
    const plan = planPowWall(await page.content(), page.url())
    // metarefresh needs no script: the browser follows it, and a second submit would spend the challenge.
    if (!plan?.kind.startsWith("anubis-") || plan.kind.startsWith("anubis-metarefresh")) return false
    if (plan.waitMs >= remaining()) return false
    if (plan.waitMs) await sleep(plan.waitMs, signal)
    const request = await plan.submit(remaining(), signal)
    if (!request || signal?.aborted) return false
    const pass = await page.request.get(request.url, { timeout: Math.min(remaining(), REQUEST_TIMEOUT_MS) })
    try {
      if (!pass.ok()) return false
    } finally {
      await pass.dispose()
    }
    await page.reload({ waitUntil: "domcontentloaded", timeout: remaining() })
    return true
  } catch {
    return false
  }
}
