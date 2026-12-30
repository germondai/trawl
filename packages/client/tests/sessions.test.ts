import { expect, test } from "bun:test"
import { type SessionClickRequest, type SessionHoverRequest, type SessionMouseRequest, Trawl } from "../src/index"

test("session actions use the same authenticated transport through handles and saved IDs", async () => {
  const calls: Request[] = []
  const client = new Trawl({
    baseURL: "https://owned.test/prefix",
    apiKey: "owned-gateway-key",
    fetch: async (url, init) => {
      const request = new Request(url, init)
      calls.push(request)
      if (request.url.endsWith("/sessions"))
        return Response.json({ id: "owned", createdAt: 1, expiresAt: 2, keepPage: true, busy: false })
      return Response.json(request.url.endsWith("/solveCaptchas") ? { attempted: [], solved: [] } : { status: "ok" })
    },
  })
  const session = await client.sessions.create({ keepPage: true })
  for (const target of [{ selector: "#submit" }, { text: "Submit" }, { x: 0, y: 20 }] satisfies SessionClickRequest[]) {
    expect(await session.click({ ...target, maxTimeout: 2000 }, { timeoutMs: 3000 })).toBeUndefined()
    expect(await calls.at(-1)?.json()).toEqual({ ...target, maxTimeout: 2000 })
  }
  expect(await session.type({ selector: "#query", text: "žluťoučký" })).toBeUndefined()
  expect(await calls.at(-1)?.json()).toEqual({ selector: "#query", text: "žluťoučký" })
  expect(await session.solveCaptchas()).toEqual({ attempted: [], solved: [] })
  expect(await calls.at(-1)?.json()).toEqual({})
  await client.sessions.click("owned", { selector: "#submit" })
  await client.sessions.type("owned", { selector: "#query", text: "" })
  await client.sessions.solveCaptchas("owned", { maxTimeout: 1000 })
  expect(await calls.at(-1)?.json()).toEqual({ maxTimeout: 1000 })
  expect(calls.slice(1).map((request) => new URL(request.url).pathname)).toEqual([
    "/prefix/sessions/owned/click",
    "/prefix/sessions/owned/click",
    "/prefix/sessions/owned/click",
    "/prefix/sessions/owned/type",
    "/prefix/sessions/owned/solveCaptchas",
    "/prefix/sessions/owned/click",
    "/prefix/sessions/owned/type",
    "/prefix/sessions/owned/solveCaptchas",
  ])
  expect(
    calls.every(
      (request) => request.method === "POST" && request.headers.get("authorization") === "Bearer owned-gateway-key",
    ),
  ).toBe(true)
})

test("hover and mouse send their target and return where the pointer rests", async () => {
  const calls: Request[] = []
  const client = new Trawl({
    fetch: async (url, init) => {
      const request = new Request(url, init)
      calls.push(request)
      if (request.url.endsWith("/sessions"))
        return Response.json({ id: "owned", createdAt: 1, expiresAt: 2, keepPage: true, busy: false })
      return Response.json({ status: "ok", x: 12, y: 34 })
    },
  })
  const session = await client.sessions.create({ keepPage: true })
  const hover = {
    selector: "#checkbox",
    frame: 'iframe[src*="frame=checkbox"]',
    maxTimeout: 8000,
  } satisfies SessionHoverRequest
  expect(await session.hover(hover)).toEqual({ status: "ok", x: 12, y: 34 })
  expect(await calls.at(-1)?.json()).toEqual(hover)
  const mouse = { x: 10, y: 20, frame: ["#outer", "#inner"], steps: 30 } satisfies SessionMouseRequest
  expect(await client.sessions.mouse("owned", mouse)).toEqual({ status: "ok", x: 12, y: 34 })
  expect(await calls.at(-1)?.json()).toEqual(mouse)
  expect(calls.slice(1).map((request) => new URL(request.url).pathname)).toEqual([
    "/sessions/owned/hover",
    "/sessions/owned/mouse",
  ])
  expect(calls.slice(1).every((request) => request.method === "POST")).toBe(true)
})

test("session actions preserve busy/API errors without retrying mutations", async () => {
  let calls = 0
  const client = new Trawl({
    fetch: async () => {
      calls++
      return Response.json({ error: "Session is busy" }, { status: 409 })
    },
  })
  const actions = [
    () => client.sessions.click("owned", { selector: "#submit" }),
    () => client.sessions.type("owned", { selector: "#query", text: "owned" }),
    () => client.sessions.solveCaptchas("owned"),
    () => client.sessions.hover("owned", { selector: "#checkbox" }),
    () => client.sessions.mouse("owned", { x: 1, y: 2 }),
  ]
  for (const action of actions)
    await expect(action()).rejects.toMatchObject({ kind: "api", status: 409, data: { error: "Session is busy" } })
  expect(calls).toBe(5)
})

test("session actions reject malformed responses and path traversal", async () => {
  const client = new Trawl({ fetch: async () => Response.json({ status: "unknown", attempted: [null], solved: [] }) })
  await expect(client.sessions.click("owned", { selector: "#submit" })).rejects.toMatchObject({ kind: "protocol" })
  await expect(client.sessions.type("owned", { selector: "#query", text: "" })).rejects.toMatchObject({
    kind: "protocol",
  })
  await expect(client.sessions.solveCaptchas("owned")).rejects.toMatchObject({ kind: "protocol" })
  await expect(client.sessions.hover("owned", { selector: "#checkbox" })).rejects.toMatchObject({ kind: "protocol" })
  const pointless = new Trawl({ fetch: async () => Response.json({ status: "ok", x: "12" }) })
  await expect(pointless.sessions.mouse("owned", { x: 1, y: 2 })).rejects.toMatchObject({ kind: "protocol" })
  let calls = 0
  const never = new Trawl({
    fetch: async () => {
      calls++
      return Response.json({ status: "ok" })
    },
  })
  await expect(never.sessions.click("../settings", { selector: "#submit" })).rejects.toThrow(TypeError)
  await expect(never.sessions.type("../settings", { selector: "#query", text: "" })).rejects.toThrow(TypeError)
  await expect(never.sessions.solveCaptchas("../settings")).rejects.toThrow(TypeError)
  await expect(never.sessions.hover("../settings", { text: "Submit" })).rejects.toThrow(TypeError)
  await expect(never.sessions.mouse("../settings", { x: 1, y: 2 })).rejects.toThrow(TypeError)
  expect(calls).toBe(0)
})
