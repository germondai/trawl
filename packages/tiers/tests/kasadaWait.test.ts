import { describe, expect, test } from "bun:test"
import type { Page } from "patchright"
import { waitForKasadaResolution } from "../src/utils/kasadaWait"
import { KASADA_INTERSTITIAL, KASADA_PROTECTED_PAGE } from "./fixtures/kasada"

function pageMock(content: () => Promise<string>) {
  return { content, isClosed: () => false, waitForLoadState: async () => {} } as unknown as Page
}

describe("Kasada waiter", () => {
  test("returns ok once the challenge script has reloaded the page", async () => {
    let reads = 0
    const page = pageMock(async () => (++reads < 3 ? KASADA_INTERSTITIAL : KASADA_PROTECTED_PAGE))
    expect(await waitForKasadaResolution(page, 200, undefined, 2)).toBe("ok")
    expect(reads).toBe(4)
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

  test("does not read after an already cancelled request", async () => {
    const controller = new AbortController()
    controller.abort()
    let reads = 0
    const page = pageMock(async () => {
      reads++
      return KASADA_PROTECTED_PAGE
    })
    expect(await waitForKasadaResolution(page, 200, undefined, 2, controller.signal)).toBe("timeout")
    expect(reads).toBe(0)
  })

  test("stops a pending read when the request is cancelled", async () => {
    const controller = new AbortController()
    let readStarted = () => {}
    const started = new Promise<void>((resolve) => {
      readStarted = resolve
    })
    let reads = 0
    let settled = false
    const page = pageMock(() => {
      reads++
      readStarted()
      return new Promise<string>(() => {})
    })
    const result = waitForKasadaResolution(page, 200, undefined, 2, controller.signal).then((value) => {
      settled = true
      return value
    })
    await started
    controller.abort()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(true)
    expect(await result).toBe("timeout")
    expect(reads).toBe(1)
  })

  test("does not report success when load exceeds the deadline", async () => {
    const page = pageMock(async () => KASADA_PROTECTED_PAGE)
    page.waitForLoadState = () => new Promise<void>(() => {})
    expect(await waitForKasadaResolution(page, 20, undefined, 2)).toBe("timeout")
  })

  test("rechecks the document after load before reporting completion", async () => {
    let reads = 0
    const page = pageMock(async () => (++reads === 1 ? KASADA_PROTECTED_PAGE : KASADA_INTERSTITIAL))
    expect(await waitForKasadaResolution(page, 20, undefined, 2)).toBe("timeout")
  })

  test("does not start another browser operation after a late read", async () => {
    let finishRead = (_html: string) => {}
    let loads = 0
    const page = pageMock(
      () =>
        new Promise<string>((resolve) => {
          finishRead = resolve
        }),
    )
    page.waitForLoadState = async () => {
      loads++
    }
    expect(await waitForKasadaResolution(page, 20, undefined, 2)).toBe("timeout")
    finishRead(KASADA_PROTECTED_PAGE)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(loads).toBe(0)
  })

  test("does not report whitespace as a completed document", async () => {
    expect(
      await waitForKasadaResolution(
        pageMock(async () => "  \n  "),
        20,
        undefined,
        2,
      ),
    ).toBe("timeout")
  })
})
