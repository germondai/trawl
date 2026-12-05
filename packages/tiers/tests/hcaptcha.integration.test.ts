import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import type { Page } from "patchright"
import { launchAnubisBrowser } from "../../browser/tests/helpers/anubisBrowser"
import { solveHcaptcha } from "../src/solvers/hcaptcha"

type Browser = Awaited<ReturnType<typeof launchAnubisBrowser>>
type BrowserContext = Awaited<ReturnType<Browser["newContext"]>>

const browserTests = describe.skipIf(process.env.TRAWL_HCAPTCHA_TESTS !== "1")

browserTests("hCaptcha with owned browser fixtures", () => {
  let browser: Browser
  let context: BrowserContext
  let server: ReturnType<typeof Bun.serve>
  let serveFixture: (request: Request) => Promise<Response>
  let calls = 0
  let answer: object
  let releaseTiles = () => {}
  let tilesReleased = false
  let grid = false
  let prematureCall = false
  const env = { VISION_URL: process.env.VISION_URL, VISION_MODEL: process.env.VISION_MODEL }

  beforeAll(async () => {
    browser = await launchAnubisBrowser(false)
    server = Bun.serve({
      hostname: "0.0.0.0",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        if (new URL(request.url).pathname !== "/vision") return serveFixture(request)
        const body = (await request.json()) as { messages: { content: unknown }[] }
        expect(JSON.stringify(body)).toContain("data:image/jpeg;base64,")
        calls++
        if (grid && !tilesReleased) prematureCall = true
        return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] })
      },
    })
  }, 30_000)

  afterEach(async () => {
    releaseTiles()
    await context?.close()
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  afterAll(async () => {
    server?.stop(true)
    await browser?.close()
  })

  async function fixture(
    kind: "checkbox" | "checkbox-reset" | "click" | "drag" | "grid",
    accept = true,
    tileFails = false,
    delayPaint = false,
  ) {
    calls = 0
    grid = kind === "grid"
    tilesReleased = false
    prematureCall = false
    const tilesPending = new Promise<void>((resolve) => {
      releaseTiles = () => {
        tilesReleased = true
        resolve()
      }
    })
    process.env.VISION_URL = `http://127.0.0.1:${server.port}/vision`
    process.env.VISION_MODEL = "owned-fixture"
    if (kind === "checkbox" || kind === "checkbox-reset") {
      delete process.env.VISION_URL
      delete process.env.VISION_MODEL
    }
    answer =
      kind === "drag"
        ? { type: "drag", moves: [{ from: [260, 490], to: [640, 300] }] }
        : kind === "grid"
          ? { type: "grid", tiles: [1, 3] }
          : { type: "click", points: [[460, 400]] }
    context = await browser.newContext({ viewport: { width: 900, height: 700 } })
    context.setDefaultTimeout(5000)
    serveFixture = async (request) => {
      const url = new URL(request.url)
      let body: string
      if (url.pathname === "/paint-ready") {
        await tilesPending
        return new Response("ready")
      }
      if (url.pathname === "/tile.svg") {
        if (tileFails) return new Response("Missing tile", { status: 404 })
        await tilesPending
        return new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="blue"/></svg>',
          { headers: { "content-type": "image/svg+xml" } },
        )
      }
      if (url.pathname === "/widget")
        body = `<!doctype html><button id="checkbox" aria-checked="false" style="width:40px;height:40px">Check</button><script>
        const checkbox = document.querySelector('#checkbox');
        checkbox.onclick = () => ${kind === "checkbox" ? "checkbox.setAttribute('aria-checked','true')" : kind === "checkbox-reset" ? "parent.postMessage('token-reset','*')" : "parent.postMessage('challenge','*')"};
        onmessage = event => { if (event.data === 'solved') checkbox.setAttribute('aria-checked','true') };
      </script>`
      else if (url.pathname === "/challenge")
        body = `<!doctype html><style>
        body { margin:0; } canvas { position:absolute;left:80px;top:100px;width:300px;height:200px; }
        .task-image { display:inline-block;width:90px;height:90px;margin:5px; }
        .image { width:100%;height:100%;background-image:url('/tile.svg'); }
        .draggable { position:absolute;left:120px;top:230px;width:30px;height:30px;background:red; }
        .button-submit { position:absolute;left:300px;top:400px;background:rgb(120,120,120); }
      </style><div class="prompt-text">Select the fixture target</div>
      ${delayPaint ? '<div style="position:absolute;left:80px;top:100px;width:300px;height:200px;background:linear-gradient(90deg,red,blue,green,yellow)"></div>' : ""}
      ${kind === "grid" ? `<div style="position:absolute;top:100px">${Array.from({ length: 3 }, () => '<div class="task-image"><div class="image"></div></div>').join("")}</div>` : '<canvas width="600" height="400"></canvas>'}
      ${kind === "drag" ? '<div class="draggable"></div>' : ""}
      <button class="button-submit">Skip</button><button class="refresh button">Refresh</button>
      <script>
        document.body.dataset.submissions = '0'; document.body.dataset.refreshes = '0';
        const submit = document.querySelector('.button-submit');
        function stage() { ${accept ? "submit.textContent = 'Verify'; submit.style.backgroundColor = 'rgb(20,120,220)'" : ""} }
        const canvas = document.querySelector('canvas');
        if (canvas) {
          const ctx = canvas.getContext('2d');
          const paint = () => { for (let x=0;x<600;x++) { ctx.fillStyle = 'hsl('+x+',80%,50%)'; ctx.fillRect(x,0,1,400); } };
          ${delayPaint ? "fetch('/paint-ready').then(paint)" : "paint()"};
          canvas.onclick = event => { if (Math.abs(event.offsetX-150)<10 && Math.abs(event.offsetY-100)<10) stage() };
        }
        const selected = new Set();
        document.querySelectorAll('.task-image').forEach((tile, index) => tile.onclick = () => {
          selected.add(index+1); if(selected.size === 2 && selected.has(1) && selected.has(3)) stage();
        });
        let grabbed = false;
        const piece = document.querySelector('.draggable');
        if (piece) piece.onmousedown = () => { grabbed = true };
        document.onmouseup = event => { if(grabbed && Math.abs(event.clientX-320)<10 && Math.abs(event.clientY-150)<10) stage(); grabbed = false };
        submit.onclick = () => { document.body.dataset.submissions = String(Number(document.body.dataset.submissions) + 1); if(submit.textContent === 'Verify') parent.postMessage('solved','*') };
        document.querySelector('.refresh').onclick = () => { document.body.dataset.refreshes = String(Number(document.body.dataset.refreshes) + 1) };
      </script>`
      else
        body = `<!doctype html><style>body{height:2400px}iframe{border:0}</style>
        <iframe src="http://127.0.0.2:${server.port}/widget?hcaptcha.com" style="position:absolute;left:40px;top:1300px;width:80px;height:80px"></iframe>
        <iframe id="challenge" src="http://127.0.0.2:${server.port}/challenge?hcaptcha.com&frame=challenge" style="display:none;position:absolute;left:150px;top:1400px;width:500px;height:500px"></iframe>
        <textarea name="h-captcha-response"></textarea><script>
          onmessage = event => {
            if(event.data === 'token-reset') {
              const widget = document.querySelector('iframe');
              widget.setAttribute('data-hcaptcha-response', 'owned-reset-response-token-123456');
              widget.setAttribute('data-hcaptcha-response', '');
              document.querySelector('textarea').value = '';
              document.body.dataset.issued = 'true';
            }
            if(event.data === 'challenge') document.querySelector('#challenge').style.display = 'block';
            if(event.data === 'solved') {
              document.querySelector('iframe').contentWindow.postMessage('solved','*');
              document.querySelector('textarea').value = 'owned-fixture-response-token-123456';
            }
          };
        </script>`
      return new Response(body, { headers: { "content-type": "text/html" } })
    }
    const page = await context.newPage()
    await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: "domcontentloaded" })
    await page.frameLocator('iframe[src*="/widget?"]').locator("#checkbox").waitFor({ state: "attached" })
    return page as unknown as Page
  }

  test("scrolls to an offscreen checkbox with vision disabled", async () => {
    const page = await fixture("checkbox")
    expect(await solveHcaptcha(page, 10_000)).toBeTrue()
    expect(calls).toBe(0)
  }, 15_000)

  test.each([false, true])(
    "observes a synchronously cleared token only when fresh=%s and disconnects",
    async (fresh) => {
      const page = await fixture("checkbox-reset")
      if (!fresh)
        await page
          .locator("iframe")
          .first()
          .evaluate((widget) => widget.setAttribute("data-hcaptcha-response", "owned-reset-response-token-123456"))
      await page.evaluate(() => {
        const state = window as unknown as { activeObservers: number }
        state.activeObservers = 0
        const NativeObserver = MutationObserver
        window.MutationObserver = class extends NativeObserver {
          private active = false
          observe(...args: Parameters<MutationObserver["observe"]>) {
            if (!this.active) state.activeObservers++
            this.active = true
            super.observe(...args)
          }
          disconnect() {
            if (this.active) state.activeObservers--
            this.active = false
            super.disconnect()
          }
        }
      })
      expect(await solveHcaptcha(page, 10_000)).toBe(fresh)
      expect(await page.locator("body").getAttribute("data-issued")).toBe("true")
      expect(await page.locator("iframe").first().getAttribute("data-hcaptcha-response")).toBe("")
      expect(await page.locator('textarea[name="h-captcha-response"]').inputValue()).toBe("")
      expect(await page.evaluate(() => (window as unknown as { activeObservers: number }).activeObservers)).toBe(0)
      expect(calls).toBe(0)
    },
    15_000,
  )

  for (const kind of ["click", "drag", "grid"] as const) {
    test(`registers ${kind} input before verification`, async () => {
      const page = await fixture(kind)
      const solving = solveHcaptcha(page, 25_000)
      if (kind === "grid") {
        await page
          .frameLocator('iframe[src*="frame=challenge"]')
          .locator(".task-image")
          .first()
          .waitFor({ state: "visible", timeout: 10_000 })
        await Bun.sleep(4000)
        expect(calls).toBe(0)
        releaseTiles()
      }
      expect(await solving).toBeTrue()
      expect(calls).toBe(1)
      expect(prematureCall).toBeFalse()
      const challenge = page.frameLocator('iframe[src*="frame=challenge"]')
      expect(await challenge.locator("body").getAttribute("data-submissions")).toBe("1")
    }, 30_000)
  }

  test("waits for canvas paint even with a colourful example underneath", async () => {
    const page = await fixture("click", true, false, true)
    const solving = solveHcaptcha(page, 25_000)
    await page
      .frameLocator('iframe[src*="frame=challenge"]')
      .locator("canvas")
      .waitFor({ state: "visible", timeout: 10_000 })
    await Bun.sleep(4000)
    expect(calls).toBe(0)
    releaseTiles()
    expect(await solving).toBeTrue()
    expect(calls).toBe(1)
  }, 30_000)

  test("does not submit a grid answer ignored by the widget", async () => {
    const page = await fixture("grid", false)
    releaseTiles()
    expect(await solveHcaptcha(page, 15_000)).toBeFalse()
    expect(calls).toBeGreaterThan(0)
    expect(
      await page.frameLocator('iframe[src*="frame=challenge"]').locator("body").getAttribute("data-submissions"),
    ).toBe("0")
  }, 20_000)

  test("does not send unloaded grid tiles to the model", async () => {
    const page = await fixture("grid", true, true)
    expect(await solveHcaptcha(page, 15_000)).toBeFalse()
    expect(calls).toBe(0)
  }, 20_000)
})
