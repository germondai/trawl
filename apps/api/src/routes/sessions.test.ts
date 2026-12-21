import { afterEach, expect, test } from "bun:test"
import { FINGERPRINT } from "@trawl/browser"
import { BrowserSessions, type OrchestratorDeps, type scrape } from "@trawl/tiers"
import { Elysia } from "elysia"
import { MetricsStore } from "../metrics"
import { sessionsRoute } from "./sessions"
import { v1Route } from "./v1"

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()))
})
function app(runScrape?: typeof scrape) {
  let contextCount = 0
  const actions: string[] = []
  const moves: { x: number; y: number }[] = []
  // One browser per pool: the session manager pins a session's context to the
  // browser that created it and rejects a replacement.
  const browser = {
    newContext: async () => {
      contextCount++
      const pageList: {
        closed: boolean
        evaluate(expression: string): Promise<unknown>
        isClosed(): boolean
        close(): Promise<void>
        frames(): unknown[]
      }[] = []
      return {
        addInitScript: async () => {},
        close: async () => {
          for (const page of pageList) page.closed = true
        },
        pages: () => pageList.filter((page) => !page.closed),
        newPage: async () => {
          const page = {
            closed: false,
            evaluate: async (expression: string) =>
              expression.replace(/^mw:/, "") === "window.answer" ? 42 : undefined,
            isClosed() {
              return page.closed
            },
            close: async () => {
              page.closed = true
            },
            frames: () => [],
            content: async () => "<html><body>No widget</body></html>",
            click: async (selector: string) => {
              actions.push(`click ${selector}`)
            },
            viewportSize: () => ({ width: 800, height: 600 }),
            locator: (selector: string) => ({
              click: async () => {
                actions.push(`focus ${selector}`)
              },
              fill: async (text: string) => {
                actions.push(`clear ${selector}=${text}`)
              },
              scrollIntoViewIfNeeded: async () => {},
              // #frame is an iframe at (300, 100) with a 2px border around 396x296 of content.
              boundingBox: async () =>
                selector === "#frame" || selector === "#outer"
                  ? { x: 300, y: 100, width: 400, height: 300 }
                  : { x: 100, y: 200, width: 50, height: 20 },
              evaluate: async (_fn?: unknown, pseudo?: unknown) => {
                if (pseudo === ":hover") return true
                const box =
                  selector === "#frame" || selector === "#outer"
                    ? { x: 300, y: 100, width: 400, height: 300 }
                    : { x: 100, y: 200, width: 50, height: 20 }
                return {
                  left: 2,
                  top: 2,
                  width: 396,
                  height: 296,
                  offsetWidth: 400,
                  offsetHeight: 300,
                  rect: box,
                  visible: box,
                }
              },
            }),
            frameLocator: (frame: string) => {
              const inside = (box: { x: number; y: number; width: number; height: number }) => ({
                locator: (selector: string) => ({
                  scrollIntoViewIfNeeded: async () => {},
                  boundingBox: async () => (selector === "#inner" ? { x: 480, y: 280, width: 100, height: 100 } : box),
                  evaluate: async (_fn?: unknown, pseudo?: unknown) =>
                    pseudo === ":hover"
                      ? true
                      : {
                          rect: selector === "#inner" ? { x: 480, y: 280, width: 100, height: 100 } : box,
                          visible: selector === "#inner" ? { x: 480, y: 280, width: 100, height: 100 } : box,
                        },
                }),
              })
              return {
                ...inside({ x: 320, y: 140, width: 30, height: 30 }),
                frameLocator: () => inside({ x: 500, y: 300, width: 20, height: 20 }),
                frame,
              }
            },
            keyboard: {
              type: async (character: string) => {
                actions.push(`key ${character}`)
              },
            },
            mouse: {
              click: async (x: number, y: number) => {
                actions.push(`mouse ${x},${y}`)
              },
              move: async (x: number, y: number) => {
                moves.push({ x, y })
              },
            },
          }
          pageList.push(page)
          return page
        },
        cookies: async () => [
          {
            name: "login",
            value: "yes",
            domain: ".fixture.example",
            path: "/",
            expires: -1,
            httpOnly: true,
            secure: false,
            sameSite: "Lax",
          },
        ],
        once: () => {},
      }
    },
  }
  const sessions = new BrowserSessions({
    acquireBrowser: async () => ({
      id: 0,
      lease: 1,
      headful: false,
      fingerprint: FINGERPRINT,
      context: {},
      browser,
    }),
    releaseBrowser: () => {},
    maxSessions: 2,
  })
  const metrics = new MetricsStore()
  cleanup.push(async () => {
    await sessions.shutdown()
    metrics.close()
  })
  const deps = () => ({ sessions }) as OrchestratorDeps
  const api = new Elysia()
    .use(sessionsRoute(deps, () => true))
    .use(v1Route({ poolReady: () => true, orchestratorDeps: deps, metricsStore: metrics, runScrape }))
  return {
    send: async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
      const response = await api.handle(
        new Request(`http://localhost${path}`, {
          method,
          ...(body === undefined
            ? {}
            : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        }),
      )
      return { status: response.status, body: await response.json() }
    },
    metrics,
    sessions,
    contextCount: () => contextCount,
    actions,
    moves,
  }
}

test("native and FlareSolverr sessions normalize SOCKS5 hostname proxy URLs", async () => {
  const { send, sessions } = app()
  expect(await send("/sessions", { id: "socks-native", proxy: "SOCKS5H://proxy.example:1080" })).toMatchObject({
    status: 201,
  })
  expect(sessions.options("socks-native").proxy).toBe("socks5://proxy.example:1080")
  expect(
    await send("/v1", {
      cmd: "sessions.create",
      session: "socks-compat",
      proxy: { url: "socks5h://[::1]:1080", username: "fixture-user", password: "p@ss" },
    }),
  ).toMatchObject({ status: 200, body: { session: "socks-compat" } })
  expect(sessions.options("socks-compat").proxy).toBe("socks5://fixture-user:p%40ss@[::1]:1080")
})

test("native and FlareSolverr lifecycle commands share sessions without adding scrape metrics", async () => {
  const { send, metrics } = app()
  expect(await send("/sessions", { id: "native" })).toMatchObject({ status: 201, body: { id: "native", busy: false } })
  expect(await send("/v1", { cmd: "sessions.list" })).toMatchObject({ status: 200, body: { sessions: ["native"] } })
  expect(await send("/v1", { cmd: "sessions.create", session: "compat" })).toMatchObject({
    status: 200,
    body: { session: "compat" },
  })
  expect(await send("/sessions")).toMatchObject({
    status: 200,
    body: { sessions: [{ id: "native" }, { id: "compat" }] },
  })
  expect(await send("/v1", { cmd: "sessions.destroy", session: "native" })).toMatchObject({
    status: 200,
    body: { status: "ok" },
  })
  expect(await send("/sessions/compat", undefined, "DELETE")).toMatchObject({ status: 200, body: { status: "ok" } })
  expect(await send("/sessions")).toMatchObject({ body: { sessions: [] } })
  expect(metrics.snapshot().requests).toBe(0)
})

test("FlareSolverr requests create and reuse dotted sessions without aliasing underscores", async () => {
  const id = "webstreamr_vixsrc.to"
  const otherId = "webstreamr_vixsrc_to"
  const { send, contextCount } = app(async (request) => {
    expect(request.sessionId).toBe(id)
    return {
      url: request.url,
      html: "<html><body>Owned session content</body></html>",
      cookies: [],
      userAgent: "fixture-agent",
      statusCode: 200,
      tier: 3,
      sessionCached: false,
      timings: [],
      totalMs: 1,
    }
  })
  for (const cmd of ["request.get", "request.post"]) {
    expect(await send("/v1", { cmd, url: "https://fixture.example/", session: id })).toMatchObject({
      status: 200,
      body: { status: "ok", solution: { status: 200, response: "<html><body>Owned session content</body></html>" } },
    })
  }
  expect(await send("/v1", { cmd: "sessions.create", session: id })).toMatchObject({
    status: 200,
    body: { session: id },
  })
  expect(contextCount()).toBe(1)
  expect((await send(`/sessions/${id}/cookies`)).status).toBe(200)
  expect((await send("/sessions", { id: otherId })).status).toBe(201)
  expect((await send("/v1", { cmd: "sessions.list" })).body.sessions).toEqual([id, otherId])
  expect(contextCount()).toBe(2)
  expect((await send("/v1", { cmd: "sessions.destroy", session: id })).status).toBe(200)
  expect((await send("/sessions")).body.sessions.map((session: { id: string }) => session.id)).toEqual([otherId])
  expect((await send(`/sessions/${otherId}`, undefined, "DELETE")).status).toBe(200)
  expect((await send("/sessions")).body.sessions).toEqual([])
})

test.each([".leading", "trailing.", "foo..bar", "a".repeat(128)])(
  "native session lifecycle preserves ID %s",
  async (id) => {
    const { send } = app()
    expect(await send("/sessions", { id })).toMatchObject({ status: 201, body: { id } })
    expect((await send("/v1", { cmd: "sessions.list" })).body.sessions).toEqual([id])
    expect((await send(`/sessions/${id}/cookies`)).status).toBe(200)
    expect((await send(`/sessions/${id}`, undefined, "DELETE")).status).toBe(200)
  },
)

test("invalid session input, duplicates, missing IDs and capacity return actionable errors", async () => {
  const { send } = app()
  for (const body of [
    [],
    null,
    { id: "" },
    { id: "." },
    { id: ".." },
    { id: "../private" },
    { id: "a/b" },
    { id: "a\\b" },
    { id: "a\n" },
    { id: "a\0b" },
    { id: "a b" },
    { id: "a".repeat(129) },
    { headful: "yes" },
    { ignoreCertificateErrors: 1 },
    { proxy: {} },
    { proxy: "" },
    { proxy: "file:///tmp/local" },
  ]) {
    expect((await send("/sessions", body)).status).toBe(400)
    if (body && "id" in body) {
      for (const cmd of ["request.get", "sessions.create", "sessions.destroy"]) {
        expect((await send("/v1", { cmd, url: "https://fixture.example/", session: body.id })).status).toBe(400)
      }
    }
  }
  expect((await send("/v1", { cmd: "sessions.destroy" })).status).toBe(400)
  expect((await send("/sessions/absent", undefined, "DELETE")).status).toBe(404)
  await send("/sessions", { id: "a" })
  expect((await send("/sessions", { id: "a" })).status).toBe(409)
  await send("/sessions", { id: "b" })
  expect((await send("/sessions", { id: "c" })).status).toBe(429)
})

test("session management errors do not pollute scrape request history", async () => {
  const { send, metrics } = app()
  await send("/v1", { cmd: "sessions.create", session: "a" })
  expect((await send("/v1", { cmd: "sessions.create", session: "a" })).status).toBe(200)
  expect((await send("/v1", { cmd: "sessions.destroy", session: "missing" })).status).toBe(404)
  expect((await send("/v1", { cmd: "sessions.destroy" })).status).toBe(400)
  expect(metrics.snapshot().requests).toBe(0)
})

test("kept-page sessions evaluate expressions and read context cookies", async () => {
  const { send } = app()
  expect(await send("/sessions", { id: "web", keepPage: true })).toMatchObject({
    status: 201,
    body: { id: "web", keepPage: true, busy: false },
  })
  expect((await send("/sessions")).body.sessions[0]).toMatchObject({ id: "web", keepPage: true })
  expect(await send("/sessions/web/eval", { expression: "window.answer" })).toMatchObject({
    status: 200,
    body: { value: 42 },
  })
  const cookies = await send("/sessions/web/cookies")
  expect(cookies.status).toBe(200)
  expect(cookies.body.cookies).toEqual([
    {
      name: "login",
      value: "yes",
      domain: ".fixture.example",
      path: "/",
      expires: -1,
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    },
  ])
  expect((await send("/sessions/web", undefined, "DELETE")).status).toBe(200)
  expect((await send("/sessions/web/eval", { expression: "1" })).status).toBe(404)
  expect((await send("/sessions/web/cookies")).status).toBe(404)
})

test("eval and cookies validate input and reject sessions without a kept page", async () => {
  const { send } = app()
  expect((await send("/sessions", { keepPage: "yes" })).status).toBe(400)
  await send("/sessions", { id: "plain" })
  for (const body of [
    [],
    null,
    {},
    { expression: "" },
    { expression: "   " },
    { expression: 42 },
    { expression: "1", maxTimeout: 0 },
    { expression: "1", maxTimeout: -5 },
    { expression: "1", maxTimeout: "1000" },
  ]) {
    expect((await send("/sessions/plain/eval", body)).status).toBe(400)
  }
  expect((await send("/sessions/plain/eval", { expression: "1" })).status).toBe(400)
  expect((await send("/sessions/missing/eval", { expression: "1" })).status).toBe(404)
  expect((await send("/sessions/missing/cookies")).status).toBe(404)
  expect((await send("/sessions/plain/cookies")).status).toBe(200)
})

test("kept-page sessions click, type and solve captchas", async () => {
  const { send, actions } = app()
  await send("/sessions", { id: "web", keepPage: true })
  expect(await send("/sessions/web/click", { selector: "#send" })).toMatchObject({
    status: 200,
    body: { status: "ok" },
  })
  expect((await send("/sessions/web/click", { x: 10, y: 20 })).status).toBe(200)
  expect((await send("/sessions/web/type", { selector: "#phone", text: "a1" })).status).toBe(200)
  expect(actions).toEqual(["click #send", "mouse 10,20", "focus #phone", "clear #phone=", "key a", "key 1"])
  expect(await send("/sessions/web/solveCaptchas", {})).toMatchObject({
    status: 200,
    body: { attempted: [], solved: [] },
  })
})

test("kept-page sessions move the real mouse along human paths and hover elements", async () => {
  const { send, moves } = app()
  await send("/sessions", { id: "web", keepPage: true })
  expect(await send("/sessions/web/mouse", { x: 400, y: 300, maxTimeout: 400 })).toMatchObject({
    status: 200,
    body: { status: "ok", x: 400, y: 300 },
  })
  // Many small trusted moves inside the window, finishing exactly on the target.
  expect(moves.length).toBeGreaterThan(5)
  expect(moves.at(-1)).toEqual({ x: 400, y: 300 })
  expect(moves.every(({ x, y }) => x >= 0 && x < 800 && y >= 0 && y < 600)).toBe(true)

  moves.length = 0
  const hovered = await send("/sessions/web/hover", { selector: "#box", maxTimeout: 400 })
  expect(hovered.status).toBe(200)
  // Rests inside the element, off its edges.
  expect(hovered.body.x).toBeGreaterThanOrEqual(115)
  expect(hovered.body.x).toBeLessThanOrEqual(135)
  expect(hovered.body.y).toBeGreaterThanOrEqual(206)
  expect(hovered.body.y).toBeLessThanOrEqual(214)
  expect(moves.at(-1)).toEqual({ x: hovered.body.x, y: hovered.body.y })
  // The path continues from where the previous move left the pointer instead of jumping.
  const reach = Math.hypot(hovered.body.x - 400, hovered.body.y - 300)
  expect(Math.hypot(moves[0].x - 400, moves[0].y - 300)).toBeLessThan(reach * 0.75)

  moves.length = 0
  expect((await send("/sessions/web/mouse", { x: 10, y: 20, steps: 1 })).status).toBe(200)
  expect(moves).toEqual([{ x: 10, y: 20 }])
  moves.length = 0
  expect((await send("/sessions/web/mouse", { x: 600, y: 500, steps: 8, maxTimeout: 400 })).status).toBe(200)
  expect(moves.length).toBeLessThanOrEqual(8)
  expect(moves.at(-1)).toEqual({ x: 600, y: 500 })
})

test("hover and mouse reach into iframes", async () => {
  const { send, moves } = app()
  await send("/sessions", { id: "web", keepPage: true })
  const checkbox = await send("/sessions/web/hover", { selector: "#checkbox", frame: "#frame", maxTimeout: 400 })
  expect(checkbox.status).toBe(200)
  expect(checkbox.body.x).toBeGreaterThanOrEqual(329)
  expect(checkbox.body.x).toBeLessThanOrEqual(341)
  expect(checkbox.body.y).toBeGreaterThanOrEqual(149)
  expect(checkbox.body.y).toBeLessThanOrEqual(161)
  const nested = await send("/sessions/web/hover", { selector: "#a", frame: ["#outer", "#inner"], maxTimeout: 400 })
  expect(nested.body.x).toBeGreaterThanOrEqual(506)
  expect(nested.body.x).toBeLessThanOrEqual(514)

  // Frame coordinates count from the content edge, inside the border.
  expect(await send("/sessions/web/mouse", { x: 10, y: 20, frame: "#frame", maxTimeout: 400 })).toMatchObject({
    status: 200,
    body: { status: "ok", x: 312, y: 122 },
  })
  expect(moves.at(-1)).toEqual({ x: 312, y: 122 })
  expect((await send("/sessions/web/mouse", { x: 396, y: 10, frame: "#frame" })).status).toBe(400)
  expect((await send("/sessions/web/mouse", { x: 10, y: 296, frame: "#frame" })).status).toBe(400)
  for (const frame of ["", [], [""], [1], Array.from({ length: 9 }, () => "iframe")]) {
    expect((await send("/sessions/web/hover", { selector: "#a", frame })).status).toBe(400)
    expect((await send("/sessions/web/mouse", { x: 1, y: 1, frame })).status).toBe(400)
  }
})

test("click, type and solveCaptchas validate input and reject sessions without a kept page", async () => {
  const { send, actions } = app()
  await send("/sessions", { id: "web", keepPage: true })
  for (const body of [
    [],
    null,
    {},
    { x: 10 },
    { selector: "" },
    { selector: 42 },
    { text: {} },
    { x: "10", y: 20 },
    { x: 10, y: -1 },
    { selector: "#a", maxTimeout: 0 },
  ]) {
    expect((await send("/sessions/web/click", body)).status).toBe(400)
  }
  for (const body of [[], {}, { selector: "#a" }, { selector: "", text: "a" }, { selector: "#a", text: 1 }]) {
    expect((await send("/sessions/web/type", body)).status).toBe(400)
  }
  for (const body of [
    [],
    {},
    { selector: "" },
    { text: 1 },
    { selector: "#a", steps: 0 },
    { selector: "#a", steps: 1.5 },
    { selector: "#a", steps: 501 },
    { selector: "#a", maxTimeout: 0 },
  ]) {
    expect((await send("/sessions/web/hover", body)).status).toBe(400)
  }
  for (const body of [
    [],
    {},
    { x: 10 },
    { x: -1, y: 10 },
    { x: "10", y: 10 },
    { x: 10, y: 10, steps: "5" },
    // Outside the 800x600 window.
    { x: 800, y: 10 },
    { x: 10, y: 600 },
  ]) {
    expect((await send("/sessions/web/mouse", body)).status).toBe(400)
  }
  for (const body of [
    [],
    { awaitTypes: "hcaptcha" },
    { awaitTypes: ["unknown"] },
    { awaitTypes: [1] },
    { maxTimeout: "1000" },
  ]) {
    expect((await send("/sessions/web/solveCaptchas", body)).status).toBe(400)
  }
  expect(actions).toEqual([])
  await send("/sessions", { id: "plain" })
  expect((await send("/sessions/plain/click", { selector: "#a" })).status).toBe(400)
  expect((await send("/sessions/plain/type", { selector: "#a", text: "a" })).status).toBe(400)
  expect((await send("/sessions/plain/hover", { selector: "#a" })).status).toBe(400)
  expect((await send("/sessions/plain/mouse", { x: 1, y: 1 })).status).toBe(400)
  expect((await send("/sessions/plain/solveCaptchas", {})).status).toBe(400)
  expect((await send("/sessions/missing/click", { selector: "#a" })).status).toBe(404)
  expect((await send("/sessions/missing/mouse", { x: 1, y: 1 })).status).toBe(404)
})
