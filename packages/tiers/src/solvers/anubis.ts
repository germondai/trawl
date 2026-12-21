import { createHash } from "node:crypto"
import type { Page } from "patchright"
import { detectAnubisPage } from "../utils/anubis"
import { sleep } from "../utils/deadline"

// Anubis proof-of-work solver. The site's own JS runs the same sha256 loop in a worker; this
// solves it in the request process instead, so a kept page does not wait on a worker that a
// memory limit can kill. The oracle accepts hex(sha256(randomData + nonce)) with `difficulty`
// leading hex zeros, posted to the pass-challenge endpoint as query parameters.

// Six hex zeros is ~16.7M sha256 trials, seconds at this process's throughput; above it the
// site's own worker is cheaper than fighting a 64-bit wall.
const MAX_DIFFICULTY = 6
const VERIFY_PATH = "/.within.website/x/cmd/anubis/api/pass-challenge"

export interface AnubisChallenge {
  id: string
  randomData: string
  difficulty: number
}

// Reads the challenge metadata the page embeds as JSON. Returns undefined when the page is no
// longer showing a challenge.
export async function readAnubisChallenge(page: Page): Promise<AnubisChallenge | undefined> {
  return page
    .evaluate(() => {
      const script = document.getElementById("anubis_challenge")
      if (!script?.textContent) return undefined
      try {
        const data = JSON.parse(script.textContent) as {
          challenge?: { id?: unknown; randomData?: unknown; difficulty?: unknown }
        }
        const challenge = data.challenge
        if (typeof challenge?.id !== "string" || typeof challenge.randomData !== "string") return undefined
        const difficulty = typeof challenge.difficulty === "number" ? challenge.difficulty : undefined
        if (difficulty === undefined) return undefined
        return { id: challenge.id, randomData: challenge.randomData, difficulty }
      } catch {
        return undefined
      }
    })
    .catch(() => undefined)
}

// Brute-forces the nonce whose digest carries `difficulty` leading hex zeros.
export function anubisProof(randomData: string, difficulty: number): { nonce: number; response: string } | undefined {
  if (difficulty < 1 || difficulty > MAX_DIFFICULTY) return undefined
  const prefix = "0".repeat(difficulty)
  // The search space is 16^difficulty; stop a little past it instead of at a fixed count that
  // would bail out on difficulty 5 and 6 before their space is exhausted.
  const limit = 16 ** difficulty * 4
  for (let nonce = 0; nonce < limit; nonce++) {
    const response = createHash("sha256").update(randomData).update(String(nonce)).digest("hex")
    if (response.startsWith(prefix)) return { nonce, response }
  }
  return undefined
}

// Posts the answer and proves it: the next fetch of the same URL must no longer carry a
// challenge. The request client shares the context's cookie jar, so the pass cookie sticks.
export async function solveAnubis(page: Page, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  if (timeoutMs <= 0 || page.isClosed() || signal?.aborted) return false
  const started = Date.now()
  const challenge = await readAnubisChallenge(page)
  if (!challenge) {
    console.log("[anubis] no embedded challenge on the page")
    return false
  }
  const proof = anubisProof(challenge.randomData, challenge.difficulty)
  if (!proof) {
    console.log(`[anubis] difficulty ${challenge.difficulty} is above the brute-force cap`)
    return false
  }
  const url = new URL(page.url())
  const answer = new URL(`${url.origin}${VERIFY_PATH}`)
  answer.searchParams.set("id", challenge.id)
  answer.searchParams.set("response", proof.response)
  answer.searchParams.set("nonce", String(proof.nonce))
  answer.searchParams.set("redir", url.pathname + url.search)
  answer.searchParams.set("elapsedTime", String(Date.now() - started))
  const pass = await page.request.get(answer.toString(), { timeout: Math.max(1, timeoutMs) }).catch(() => undefined)
  if (!pass?.ok()) {
    console.log(`[anubis] pass-challenge did not accept the answer (${pass?.status() ?? "no response"})`)
    return false
  }
  const deadline = Date.now() + Math.max(0, timeoutMs - (Date.now() - started))
  while (Date.now() < deadline && !signal?.aborted) {
    const body = await page.request
      .get(page.url(), { timeout: Math.max(1, deadline - Date.now()) })
      .catch(() => undefined)
    const html = body?.ok() ? await body.text().catch(() => "") : ""
    if (html && !detectAnubisPage(html)) {
      console.log("[anubis] solved, the challenge is gone")
      return true
    }
    await sleep(Math.min(300, Math.max(1, deadline - Date.now())), signal)
  }
  console.log("[anubis] the challenge survived the verification window")
  return false
}
