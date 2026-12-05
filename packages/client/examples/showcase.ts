import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Trawl, TrawlError } from "../dist/index.js"

const httpOnly = process.argv.includes("--http-only")
const client = new Trawl({
  baseURL: process.env.TRAWL_SERVER || "http://localhost:8191",
  apiKey: process.env.TRAWL_API_KEY || undefined,
  timeoutMs: 15_000,
})
const baseDirectory = process.env.TRAWL_DEMO_OUTPUT_DIR || tmpdir()
await mkdir(baseDirectory, { recursive: true })
const directory = await mkdtemp(join(baseDirectory, "trawl-sdk-showcase-"))
const article = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Owned SDK article</title>
<style>body{font:18px system-ui;max-width:760px;margin:48px auto;padding:24px;color:#242424}h1{font-size:38px}article.product{padding:16px;border:1px solid #ccc;margin:12px 0}</style></head>
<body><main><article><h1>Owned SDK article</h1><p>${"This deterministic local article demonstrates the TRAWL SDK without contacting external websites. ".repeat(8)}</p>
<h2>Local records</h2><p>UTF-8 stays intact: příliš žluťoučký kůň.</p></article>
<article class="product" data-id="a"><h2>Notebook</h2><span class="price">249 Kč</span><span class="stock">In stock</span><a href="/products/a">Details</a></article>
<article class="product" data-id="b"><h2>Pencil</h2><span class="price">19 Kč</span><a href="/products/b">Details</a></article>
<label for="query">Demo input</label><input id="query"><button id="save" type="button">Save</button><output id="saved"></output></main></body></html>`

const fixture = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/fixture/echo" && request.method === "POST")
      return Response.json({ received: await request.json(), contentType: request.headers.get("content-type") })
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 })
    if (path === "/fixture/data") return Response.json({ records: [{ id: "a", name: "Notebook" }] })
    if (path === "/fixture/slow") await Bun.sleep(700)
    const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
    if (path === "/fixture/session") headers["set-cookie"] = "demo_session=owned; Path=/; HttpOnly; SameSite=Lax"
    if (path === "/fixture/missing") return new Response("<h1>Owned missing page</h1>", { status: 404, headers })
    if (!["/fixture/article", "/fixture/interactive", "/fixture/session", "/fixture/slow"].includes(path))
      return new Response("Not found", { status: 404 })
    const script =
      path === "/fixture/interactive" || path === "/fixture/session"
        ? `<script>window.sdkDemoValue=42; console.info('Owned SDK fixture');
          document.querySelector('#save').addEventListener('click',()=>{
            document.querySelector('#saved').textContent=document.querySelector('#query').value;
          });
          fetch('/fixture/data').then(r=>r.json()).then(data=>{
            document.body.dataset.records=String(data.records.length);
            document.body.dataset.ready='true';
          });</script>`
        : ""
    return new Response(article.replace("</body>", `${script}</body>`), { headers })
  },
})
const target = (path: string) => new URL(`/fixture/${path}`, fixture.url).href
const request = { url: target("article"), maxTimeout: 10_000, detectWaf: false }
type Entry = { id: string; title: string; code: string; status: "passed" | "failed" | "skipped"; value: unknown }
const entries: Entry[] = []
const errorValue = (error: unknown) =>
  error instanceof TrawlError
    ? {
        name: error.name,
        kind: error.kind,
        status: error.status ?? null,
        message: error.message,
        requestId: error.requestId ?? null,
        retryAfter: error.retryAfter ?? null,
        data: error.data,
      }
    : {
        name: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error),
      }
type Capture = <T>(value: T) => T
async function record(
  id: string,
  title: string,
  code: string,
  run: (capture: Capture) => Promise<unknown>,
  browser = false,
) {
  if (browser && httpOnly) {
    entries.push({ id, title, code, status: "skipped", value: { reason: "--http-only" } })
    return
  }
  let response: unknown
  const capture: Capture = (value) => {
    response = value
    return value
  }
  try {
    const value = await run(capture)
    entries.push({ id, title, code, status: "passed", value })
    console.log(`PASS ${id}`)
  } catch (error) {
    entries.push({ id, title, code, status: "failed", value: { error: errorValue(error), response } })
    console.error(`FAIL ${id}: ${error instanceof TrawlError ? error.kind : "assertion or unexpected error"}`)
  }
  await writeFile(join(directory, `${id}.json`), `${JSON.stringify(entries.at(-1)?.value, null, 2)}\n`, { mode: 0o600 })
}
async function expectedError(run: () => Promise<unknown>, capture: Capture, kind: string, status?: number) {
  try {
    capture(await run())
  } catch (error) {
    const value = capture(
      error instanceof TrawlError
        ? { ...errorValue(error), data: error.data, timings: error.timings }
        : errorValue(error),
    )
    assert.ok(error instanceof TrawlError)
    assert.equal(error.kind, kind)
    if (status !== undefined) assert.equal(error.status, status)
    return value
  }
  throw new Error("Expected the SDK to throw TrawlError")
}

try {
  await record("connection", "Instance info a health", "await client.info()\nawait client.health()", async () => ({
    info: await client.info(),
    health: await client.health(),
  }))
  if (entries[0]?.status !== "passed")
    throw new Error("Start a local TRAWL v2 instance, then set TRAWL_SERVER to its API URL")
  await record("scrape", "HTML a metadata", "await client.scrape({ url, maxTier: 1 })", async (capture) => {
    const result = capture(await client.scrape({ ...request, maxTier: 1 }))
    assert.equal(result.statusCode, 200)
    assert.ok(result.html.includes("příliš žluťoučký kůň"))
    assert.ok(Array.isArray(result.timings))
    return result
  })
  await record("read", "Markdown", 'await client.read({ url, format: "markdown", maxTier: 1 })', async (capture) => {
    const result = capture(await client.read({ ...request, maxTier: 1, format: "markdown", maxCharacters: 4000 }))
    assert.ok(result.text.includes("deterministic local article"))
    return result
  })
  await record(
    "extract",
    "Strukturované záznamy",
    `await client.extract({
  url, maxTier: 1, itemSelector: "article.product",
  fields: {
    title: { selector: "h2" },
    price: { selector: ".price" },
    link: { selector: "a", attribute: "href" },
    stock: { selector: ".stock" }
  }
})`,
    async (capture) => {
      const result = capture(
        await client.extract({
          ...request,
          maxTier: 1,
          itemSelector: "article.product",
          fields: {
            title: { selector: "h2" },
            price: { selector: ".price" },
            link: { selector: "a", attribute: "href" },
            stock: { selector: ".stock" },
          },
        }),
      )
      assert.equal(result.items.length, 2)
      assert.deepEqual(result.items[0], { title: "Notebook", price: "249 Kč", link: "/products/a", stock: "In stock" })
      assert.equal(result.items[1]?.stock, null)
      return result
    },
  )
  await record(
    "post",
    "JSON POST na cílový server",
    'await client.scrape({ url, method: "POST", body: { query: "demo", page: 1 }, maxTier: 1 })',
    async (capture) => {
      const result = capture(
        await client.scrape({
          ...request,
          url: target("echo"),
          method: "POST",
          body: { query: "demo", page: 1 },
          maxTier: 1,
        }),
      )
      const echoed = JSON.parse(result.html)
      assert.deepEqual(echoed.received, { query: "demo", page: 1 })
      assert.ok(echoed.contentType.startsWith("application/json"))
      return result
    },
  )
  await record(
    "target-404",
    "Cílové HTTP 404 je návratová hodnota",
    "await client.scrape({ url: missingUrl, maxTier: 1 })",
    async (capture) => {
      const result = capture(await client.scrape({ ...request, url: target("missing"), maxTier: 1 }))
      assert.equal(result.statusCode, 404)
      return result
    },
  )
  await record(
    "api-error",
    "Chyba API vyhodí TrawlError",
    'await client.scrape({ url, contentWaitForSelector: "" }) // catch TrawlError',
    (capture) => expectedError(() => client.scrape({ ...request, contentWaitForSelector: "" }), capture, "api", 400),
  )
  await record(
    "invalid-url",
    "Neplatná URL: aktuální odpověď serveru",
    'await client.scrape({ url: "not-a-url" }) // inspect TrawlError.status',
    (capture) => expectedError(() => client.scrape({ url: "not-a-url" }), capture, "api", 400),
  )
  await record(
    "screenshot",
    "Screenshot je base64 JPEG",
    "await client.screenshot({ url })",
    async (capture) => {
      const result = capture(await client.screenshot(request))
      const bytes = Buffer.from(result.screenshot, "base64")
      assert.equal(bytes.subarray(0, 3).toString("hex"), "ffd8ff")
      await writeFile(join(directory, "screenshot.jpg"), bytes, { mode: 0o600 })
      return result
    },
    true,
  )
  await record(
    "inspect",
    "Browser diagnostika",
    'await client.inspect({ url, contentWaitForSelector: "[data-ready=true]" })',
    async (capture) => {
      const result = capture(
        await client.inspect({
          ...request,
          url: target("interactive"),
          contentWaitForSelector: "[data-ready=true]",
        }),
      )
      assert.ok(result.html.includes('data-ready="true"'))
      assert.ok(result.consoleLogs.some((entry) => entry.message === "Owned SDK fixture"))
      assert.ok(result.networkLogs.some((entry) => entry.name === target("data")))
      return result
    },
    true,
  )
  await record(
    "capture",
    "Zachycená JSON odpověď stránky",
    'await client.scrape({ url, skipHttp: true, captureResponses: ["/fixture/data"], contentWaitForSelector: "[data-ready=true]" })',
    async (capture) => {
      const result = capture(
        await client.scrape({
          ...request,
          url: target("interactive"),
          skipHttp: true,
          captureResponses: ["/fixture/data"],
          contentWaitForSelector: "[data-ready=true]",
        }),
      )
      const captured = result.capturedResponses?.find(
        (entry) => entry.url.includes("/fixture/data") && !entry.error && !entry.truncated,
      )
      assert.ok(captured?.body && !captured.base64Encoded)
      assert.deepEqual(JSON.parse(captured.body), { records: [{ id: "a", name: "Notebook" }] })
      return result
    },
    true,
  )
  await record(
    "session",
    "Session, interakce a úklid",
    `const session = await client.sessions.create({ keepPage: true })
try {
  const page = await session.scrape({ url })
  const value = await session.eval("window.sdkDemoValue")
  await session.type({ selector: "#query", text: "owned SDK input" })
  await session.click({ text: "Save" })
  const saved = await session.eval("document.querySelector('#saved').textContent")
  const captchaResult = await session.solveCaptchas() // owned fixture without a widget
  const cookies = await session.cookies()
} finally {
  await session.close() // Promise<void>
}`,
    async (capture) => {
      const session = await client.sessions.create({ keepPage: true })
      let result: unknown
      try {
        const page = capture(
          await session.scrape({
            ...request,
            url: target("session"),
            contentWaitForSelector: "[data-ready=true]",
          }),
        )
        const value = await session.eval("window.sdkDemoValue")
        const cookies = await session.cookies()
        await session.type({ selector: "#query", text: "owned SDK input" })
        await session.click({ text: "Save" })
        const saved = await session.eval("document.querySelector('#saved').textContent")
        const captchaResult = await session.solveCaptchas({ maxTimeout: 10_000 })
        result = capture({ created: session.details, page, value, saved, captchaResult, cookies })
        assert.equal(value, 42)
        assert.equal(saved, "owned SDK input")
        assert.deepEqual(captchaResult, { attempted: [], solved: [] })
        assert.ok(
          cookies.some((cookie) => cookie.name === "demo_session" && cookie.value === "owned" && cookie.httpOnly),
        )
      } finally {
        await session.close()
      }
      assert.ok(!(await client.sessions.list()).some((entry) => entry.id === session.id))
      return result
    },
    true,
  )
  await record(
    "client-timeout",
    "Klientský timeout",
    "await client.scrape({ url, maxTier: 1 }, { timeoutMs: 100 }) // catch TrawlError",
    (capture) =>
      expectedError(
        () => client.scrape({ ...request, url: target("slow"), maxTier: 1 }, { timeoutMs: 100 }),
        capture,
        "timeout",
      ),
  )
} catch (error) {
  console.error(error instanceof Error ? error.message : "Demo failed")
  process.exitCode = 1
} finally {
  fixture.stop(true)
  const report = {
    sdk: "@trawltools/client",
    version: JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version,
    generatedAt: new Date().toISOString(),
    platform: `${process.platform}/${process.arch}`,
    entries,
  }
  await writeFile(join(directory, "results.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
  const template = await readFile(new URL("./showcase.html", import.meta.url), "utf8")
  assert.ok(template.includes("/* SDK_RESULTS */ null"))
  await writeFile(
    join(directory, "report.html"),
    template.replace("/* SDK_RESULTS */ null", () => JSON.stringify(report).replaceAll("<", "\\u003c")),
    { mode: 0o600 },
  )
  const failed = entries.filter((entry) => entry.status === "failed").length
  console.log(
    `${entries.filter((entry) => entry.status === "passed").length} passed; ${failed} failed; ${entries.filter((entry) => entry.status === "skipped").length} skipped`,
  )
  console.log(`Report: ${join(directory, "report.html")}`)
  if (failed) process.exitCode = 1
}
