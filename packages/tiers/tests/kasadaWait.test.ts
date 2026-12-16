import { describe, expect, test } from "bun:test"
import type { Page } from "patchright"
import { waitForKasadaResolution } from "../src/utils/kasadaWait"
import { KASADA_INTERSTITIAL, KASADA_PROTECTED_PAGE } from "./fixtures/kasada"

function pageMock(content: () => Promise<string>) {
  return { content, waitForLoadState: async () => {} } as unknown as Page
}

describe("Kasada waiter", () => {
  test("returns ok once the challenge script has reloaded the page", async () => {
    let reads = 0
    const page = pageMock(async () => (++reads < 3 ? KASADA_INTERSTITIAL : KASADA_PROTECTED_PAGE))
    expect(await waitForKasadaResolution(page, 200, undefined, 2)).toBe("ok")
    expect(reads).toBe(3)
  })

  test("times out while the challenge page stays", async () => {
    expect(
      await waitForKasadaResolution(
        pageMock(async () => KASADA_INTERSTITIAL),
        20,
        undefined,
        2,
      ),
    ).toBe("timeout")
  })

  test("never treats empty or stuck content as solved and stays within budget", async () => {
    for (const content of [async () => "", () => new Promise<string>(() => {})]) {
      const start = Date.now()
      expect(await waitForKasadaResolution(pageMock(content), 25, undefined, 2)).toBe("timeout")
      expect(Date.now() - start).toBeLessThan(75)
    }
  })

  test("waits on a thrown read like on an unreadable document", async () => {
    let reads = 0
    const page = pageMock(async () => {
      if (++reads === 1) throw new Error("Execution context was destroyed")
      return KASADA_PROTECTED_PAGE
    })
    expect(await waitForKasadaResolution(page, 200, undefined, 2)).toBe("ok")
  })
})
