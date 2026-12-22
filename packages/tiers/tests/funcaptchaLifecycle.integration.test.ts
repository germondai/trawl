import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import type { Frame, Page } from "patchright"
import { launchPublicEgressBrowser } from "../../browser/tests/helpers/publicEgressBrowser"
import { hasFunCaptchaWidget, solveFunCaptcha } from "../src/solvers/funcaptcha"

const HOST = "https://funcaptcha-fixture.example.test"
const PROVIDER = "https://client-api.arkoselabs.com"
const COMPLETED = JSON.stringify({ eventId: "challenge-complete", payload: { sessionToken: "owned-fixture" } })

// Every URL is fulfilled locally; these messages exercise the boundary, not a provider challenge.
describe.skipIf(process.env.TRAWL_FUNCAPTCHA_LIFECYCLE_TESTS !== "1")("FunCaptcha browser lifecycle", () => {
  let browser: Awaited<ReturnType<typeof launchPublicEgressBrowser>>
  let context: Awaited<ReturnType<typeof browser.newContext>>
  let page: Page
  let releasePending: (() => Promise<void>) | undefined
  const saved = { url: process.env.VISION_URL, model: process.env.VISION_MODEL }
  beforeAll(async () => {
    browser = await launchPublicEgressBrowser()
    console.info(`[fixture] browser ${browser.version()}`)
  }, 30_000)
  afterAll(async () => {
    await browser?.close()
  })
  beforeEach(async () => {
    process.env.VISION_URL = "http://127.0.0.1:9/unused"
    process.env.VISION_MODEL = "unused-fixture"
    releasePending = undefined
    context = await browser.newContext({ serviceWorkers: "block" })
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== HOST && url.origin !== PROVIDER) return route.abort()
      if (url.pathname === "/pending-image") {
        releasePending = () => route.abort()
        return
      }
      return route.fulfill({
        status: 200,
        contentType: "text/html",
        body:
          url.origin === HOST
            ? `<body data-messages="0" data-loads="0">
<script>addEventListener('message', () => document.body.dataset.messages = String(Number(document.body.dataset.messages) + 1))</script>
<iframe id="widget" name="widget" src="${PROVIDER}/owned-widget" width="300" height="300"></iframe>
<iframe name="other" src="${PROVIDER}/owned-other" hidden></iframe>
<script>document.getElementById('widget').addEventListener('load', () => document.body.dataset.loads = String(Number(document.body.dataset.loads) + 1))</script>
</body>`
            : url.pathname === "/owned-delayed-document"
              ? `<p>Owned new document.</p><img src="${PROVIDER}/pending-image">`
              : "<p>Owned message fixture, no challenge or model request.</p>",
      })
    })
    // The adapter uses the shared Page API of Camoufox/Playwright and Patchright.
    page = (await context.newPage()) as unknown as Page
    await page.goto(HOST, { waitUntil: "load", timeout: 10_000 })
    expect(await hasFunCaptchaWidget(page, 1000)).toBe(true)
  })
  afterEach(async () => {
    await releasePending?.()
    await context?.close()
    for (const [key, value] of [
      ["VISION_URL", saved.url],
      ["VISION_MODEL", saved.model],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const post = async (frame: Frame) => {
    const count = await page.evaluate(() => Number(document.body.dataset.messages))
    await frame.evaluate((data) => parent.postMessage(data, "*"), COMPLETED)
    await page.waitForFunction((previous) => Number(document.body.dataset.messages) > previous, count, {
      timeout: 1000,
    })
  }

  test("consumes a completion from the current frame once", async () => {
    await post(page.frame({ name: "widget" })!)
    expect(await solveFunCaptcha(page, 300)).toBe(true)
    expect(await solveFunCaptcha(page, 100)).toBe(false)
  })

  test("ignores completion from a different frame on the same origin", async () => {
    await post(page.frame({ name: "other" })!)
    expect(await solveFunCaptcha(page, 100)).toBe(false)
  })

  test("does not credit a replacement frame with an earlier completion", async () => {
    await post(page.frame({ name: "widget" })!)
    await page.locator("#widget").evaluate((old, src) => {
      const next = document.createElement("iframe")
      next.id = next.name = "widget"
      next.width = next.height = "300"
      next.src = src
      old.replaceWith(next)
    }, `${PROVIDER}/owned-replacement`)
    await page.frameLocator("#widget").locator("p").waitFor({ timeout: 1000 })
    expect(await solveFunCaptcha(page, 100)).toBe(false)
  })

  test("discards a completion when the same iframe loads a new document", async () => {
    const frame = page.frame({ name: "widget" })!
    await post(frame)
    const loads = await page.evaluate(() => Number(document.body.dataset.loads))
    await frame.goto(`${PROVIDER}/owned-next-document`, { waitUntil: "load", timeout: 1000 })
    await page.waitForFunction((previous) => Number(document.body.dataset.loads) > previous, loads, { timeout: 1000 })
    expect(await solveFunCaptcha(page, 100)).toBe(false)
  })

  test("discards completion at navigation commit before iframe load", async () => {
    const frame = page.frame({ name: "widget" })!
    await post(frame)
    const loads = await page.evaluate(() => Number(document.body.dataset.loads))
    await frame.goto(`${PROVIDER}/owned-delayed-document`, { waitUntil: "domcontentloaded", timeout: 1000 })
    expect(await page.evaluate(() => Number(document.body.dataset.loads))).toBe(loads)
    expect(await solveFunCaptcha(page, 100)).toBe(false)
  })
})
