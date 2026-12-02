import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import type { Browser } from "playwright-core"
import { runTier2 } from "../../tiers/src/tiers/2"
import { runTier3 } from "../../tiers/src/tiers/3"
import { runTier4 } from "../../tiers/src/tiers/4"
import type { CaptureOptions } from "../../tiers/src/utils/capture"
import type { BrowserHandle } from "../src/index"
import { launchAnubisBrowser } from "./helpers/anubisBrowser"

const browserTests = describe.skipIf(process.env.TRAWL_READINESS_TESTS !== "1")

browserTests.each([false, true])("browser readiness with ad blocking=%s", (blockAds) => {
  let browser: Browser
  let handle: BrowserHandle
  let server: ReturnType<typeof Bun.serve>
  let proxy: ReturnType<typeof Bun.serve>
  let proxyHits = 0
  let started = 0
  const events: Array<{ ms: number; event: string }> = []
  const note = (event: string) => {
    if (events.length < 64) events.push({ ms: Math.round(performance.now() - started), event })
  }
  const details = (reason?: string) => JSON.stringify({ reason, blockAds, events })

  beforeAll(async () => {
    server = Bun.serve({
      hostname: "0.0.0.0",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname
        note(`origin ${path}`)
        if (path === "/app.js") {
          return new Response('document.querySelector("#app").innerHTML = \'<h1 id="ready">loaded</h1>\'', {
            headers: { "content-type": "application/javascript" },
          })
        }
        if (path === "/external") {
          return new Response(
            `<html><body><p>${"Application content. ".repeat(200)}</p><div id="app"></div><script src="/app.js"></script></body></html>`,
            { headers: { "content-type": "text/html", "cache-control": "no-store" } },
          )
        }
        if (path === "/pending") {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("pending"))
              },
            }),
          )
        }
        if (path === "/api/content") return Response.json({ value: "loaded" })
        if (path === "/api/slow") {
          await Bun.sleep(1600)
          return Response.json({ value: "loaded" })
        }
        // The default case checks in-flight fetches, so start its request before load.
        return new Response(
          `<html><head><title>Owned document</title></head><body>
          <p>${"Real page content. ".repeat(20)}</p>
          <script>
            window.addEventListener('error', event => console.error('[fixture-error]', event.message), true);
            window.addEventListener('unhandledrejection', event => console.error('[fixture-rejection]', String(event.reason)), true);
            console.log('[fixture-script-start]', location.pathname, typeof fetch);
            ${path === "/default" ? "" : "fetch('/pending').then(r => r.text()).catch(() => {});"}
            const loadContent = async () => {
              console.log('[fixture-fetch-start]', location.pathname);
              const response = await fetch('${path === "/default" ? "/api/slow" : "/api/content"}');
              console.log('[fixture-fetch-response]', location.pathname, response.status);
              const data = await response.json();
              const node = document.createElement('h1'); node.id = 'ready'; node.textContent = data.value;
              document.body.append(node);
            };
            ${path === "/default" ? "void loadContent();" : "setTimeout(loadContent, 200);"}
          </script></body></html>`,
          { headers: { "content-type": "text/html", "cache-control": "no-store" } },
        )
      },
    })
    proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch(request) {
        proxyHits++
        const url = new URL(request.url)
        note(`proxy request ${url.pathname}`)
        url.hostname = "127.0.0.1"
        return fetch(url, { signal: request.signal, redirect: "manual" }).then((response) => {
          note(`proxy response ${url.pathname} ${response.status}`)
          return response
        })
      },
    })
    browser = await launchAnubisBrowser(blockAds)
    browser.on("context", (context) => {
      context.on("page", (page) => {
        page.on("load", () => note("page load"))
        page.on("pageerror", (error) => note(`page error ${error.message}`))
        page.on("console", (message) => note(`console ${message.type()} ${message.text().slice(0, 300)}`))
        page.on("request", (request) => note(`request ${new URL(request.url()).pathname}`))
        page.on("response", (response) => note(`response ${new URL(response.url()).pathname} ${response.status()}`))
        page.on("requestfinished", (request) => note(`finished ${new URL(request.url()).pathname}`))
        page.on("requestfailed", (request) =>
          note(`failed ${new URL(request.url()).pathname} ${request.failure()?.errorText}`),
        )
      })
    })
    handle = {
      id: 1,
      lease: 1,
      headful: false,
      browser,
      context: await browser.newContext(),
      fingerprint: { userAgent: "fixture-agent", platform: "Linux x86_64", locale: "en-US", timezone: "UTC" },
    }
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    proxy?.stop(true)
    server?.stop(true)
  })

  async function run(tier: 2 | 3 | 4, path: string, capture: CaptureOptions = {}, timeout = 3000) {
    events.length = 0
    started = performance.now()
    const url = `http://${tier === 4 ? "trawl-fixture.test" : "127.0.0.1"}:${server.port}${path}`
    const result = await (tier === 2
      ? runTier2(
          url,
          handle,
          { cookies: [], userAgent: "fixture-agent", savedAt: 1 },
          timeout,
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          capture,
        )
      : tier === 3
        ? runTier3(url, handle, timeout, undefined, undefined, undefined, undefined, undefined, false, capture)
        : runTier4(
            url,
            handle,
            timeout,
            `http://127.0.0.1:${proxy.port}`,
            undefined,
            undefined,
            undefined,
            undefined,
            false,
            capture,
          ))
    console.log("[fixture-request-probe]", JSON.stringify({ tier, path, blockAds, status: result.status, events }))
    return result
  }

  test("diagnostic raw browser readiness", async () => {
    if (!blockAds) return
    for (let attempt = 1; attempt <= 5; attempt++) {
      events.length = 0
      started = performance.now()
      const page = await handle.context.newPage()
      try {
        await page.goto(`http://127.0.0.1:${server.port}/default`, { waitUntil: "domcontentloaded" })
        await page.waitForLoadState("networkidle", { timeout: 5000 })
        note(`raw idle ready=${await page.locator("#ready").count()}`)
        await page.waitForSelector("#ready", { timeout: 5000 })
        note("raw selector ready")
      } catch (error) {
        note(`raw error ${String(error).slice(0, 300)}`)
      } finally {
        console.log("[raw-readiness-probe]", JSON.stringify({ attempt, blockAds, events }))
        await page.close()
      }
    }
  }, 40_000)

  for (const tier of [2, 3, 4] as const) {
    test(`Tier ${tier} preserves external application scripts`, async () => {
      const result = await run(tier, "/external", { contentWaitForSelector: "#ready" }, 3000)
      expect(result.status, details(result.reason)).toBe("success")
      expect(result.html).toContain('<h1 id="ready">loaded</h1>')
    }, 10000)

    test(`Tier ${tier} captures ready content while an unrelated request remains open`, async () => {
      const result = await run(tier, "/", { contentWaitForSelector: "#ready", captureResponses: ["/api/content"] })
      expect(result.status, details(result.reason)).toBe("success")
      expect(result.html).toContain('<h1 id="ready">loaded</h1>')
      expect(result.capturedResponses?.[0]?.body).toContain('"value":"loaded"')
      if (tier === 4) expect(proxyHits).toBeGreaterThan(0)
    }, 10_000)

    test(`Tier ${tier} preserves delayed JavaScript content with default readiness`, async () => {
      const result = await run(tier, "/default", {}, 5000)
      expect(result.status, details(result.reason)).toBe("success")
      expect(result.html, details(result.reason)).toContain('<h1 id="ready">loaded</h1>')
    }, 10_000)
  }
})
