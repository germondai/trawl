import { afterAll, describe, expect, test } from "bun:test"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import http from "node:http"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OrchestratorDeps } from "@trawl/tiers"
import { type MitmProxyOptions, shutdownMitmProxy, startMitmProxy } from "../server"

const caDir = mkdtempSync(join(tmpdir(), "trawl-forwarding-test-"))
afterAll(() => rmSync(caDir, { recursive: true, force: true }))

const deps: OrchestratorDeps = {
  acquireBrowser: async () => {
    throw new Error("This test must not acquire a browser")
  },
  releaseBrowser() {},
  loadSession: async () => undefined,
  saveSession: async () => {},
  invalidateSession: async () => {},
  wafDetectionEnabled: false,
}

async function withProxy<T>(run: (port: number) => Promise<T>, options: Partial<MitmProxyOptions> = {}) {
  const proxy = startMitmProxy({
    host: "127.0.0.1",
    port: 0,
    caDir,
    maxTier: 1,
    maxTimeout: 1000,
    deps,
    ...options,
  })
  try {
    if (!proxy.server.listening) await once(proxy.server, "listening")
    const address = proxy.server.address() as net.AddressInfo
    return await run(address.port)
  } finally {
    await shutdownMitmProxy(proxy, 100)
  }
}

function request(port: number, url: string, method = "GET", headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: url, method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("error", reject)
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }),
      )
    })
    req.on("error", reject)
    req.setTimeout(2000, () => req.destroy(new Error("Proxy request timed out")))
    req.end(body)
  })
}

describe("proxy request lifecycle", () => {
  test("isolates challenge routing between proxy instances without resetting the first instance", async () => {
    const reads = [0, 0]
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        return new URL(req.url).pathname === "/challenge"
          ? new Response("<html><title>Just a moment...</title><script>window._cf_chl_opt={}</script></html>", {
              status: 403,
              headers: { "content-type": "text/html" },
            })
          : new Response("Owned ordinary response", { headers: { "content-type": "text/plain" } })
      },
    })
    const options = (index: number): Partial<MitmProxyOptions> => ({
      deps: {
        ...deps,
        loadSession: async () => {
          reads[index]++
          return undefined
        },
      },
    })
    try {
      await withProxy(async (first) => {
        expect((await request(first, `${origin.url}challenge`)).status).toBe(502)
        expect(reads[0]).toBe(1)
        await withProxy(async (second) => {
          expect((await request(second, origin.url.href)).status).toBe(200)
          expect(reads[1]).toBe(0)
          expect((await request(first, origin.url.href)).status).toBe(200)
          expect(reads[0]).toBe(2)
        }, options(1))
      }, options(0))
    } finally {
      origin.stop(true)
    }
  })

  test("keeps credentialed requests separate from shared challenge routing", async () => {
    let cacheReads = 0
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === "/challenge") {
          return new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } })
        }
        const cookie = req.headers.get("cookie")
        const account = cookie ?? req.headers.get("authorization") ?? "anonymous"
        return new Response(account, { headers: { "content-type": "text/plain" } })
      },
    })
    try {
      await withProxy(
        async (port) => {
          const challenge = new URL("/challenge", origin.url).href
          expect((await request(port, challenge, "GET", { Cookie: "session=first" })).status).toBe(502)
          expect((await request(port, origin.url.href)).body).toBe("anonymous")
          expect(cacheReads).toBe(0)

          expect((await request(port, challenge)).status).toBe(502)
          expect(cacheReads).toBe(1)
          expect((await request(port, origin.url.href, "GET", { Cookie: "session=first" })).body).toBe("session=first")
          expect((await request(port, origin.url.href, "GET", { Cookie: "session=second" })).body).toBe(
            "session=second",
          )
          expect((await request(port, origin.url.href, "GET", { Authorization: "Bearer fixture" })).body).toBe(
            "Bearer fixture",
          )
          expect(cacheReads).toBe(1)

          expect((await request(port, origin.url.href)).body).toBe("anonymous")
          expect(cacheReads).toBe(2)
        },
        {
          deps: {
            ...deps,
            loadSession: async () => {
              cacheReads++
              return undefined
            },
          },
        },
      )
    } finally {
      origin.stop(true)
    }
  })

  test.each([
    ["GET", false, true],
    ["HEAD", false, true],
    ["POST", false, true],
    ["GET", true, true],
    ["HEAD", true, true],
    ["POST", true, true],
    ["GET", false, false],
  ] as const)(
    "lets the client follow %s redirects with alwaysScrape=%s and cookie=%s",
    async (method, alwaysScrape, withCookie) => {
      const seen: string[] = []
      const origin = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const path = new URL(req.url).pathname
          if (path === "/challenge") {
            return new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } })
          }
          seen.push(`${req.method} ${path} ${await req.text()}`.trimEnd())
          if (path === "/start") {
            return new Response(null, {
              status: 303,
              headers: [
                ["location", "/result"],
                ["set-cookie", "session=rotated; Path=/; HttpOnly"],
                ["set-cookie", "layout=compact; Path=/"],
              ],
            })
          }
          return req.headers.get("cookie") === "session=rotated"
            ? new Response("result", { headers: { "content-type": "text/plain" } })
            : new Response("stale cookie", { status: 401 })
        },
      })
      try {
        await withProxy(
          async (port) => {
            expect((await request(port, new URL("/challenge", origin.url).href)).status).toBe(502)
            const headers: Record<string, string> = withCookie ? { Cookie: "session=fixture" } : {}
            if (method === "POST") {
              headers["content-type"] = "text/plain"
              headers["content-length"] = "1"
            }
            const reply = await request(
              port,
              new URL("/start", origin.url).href,
              method,
              headers,
              method === "POST" ? "x" : undefined,
            )
            expect(reply.status).toBe(303)
            expect(reply.headers.location).toBe("/result")
            expect(reply.headers["set-cookie"]).toEqual(["session=rotated; Path=/; HttpOnly", "layout=compact; Path=/"])
            expect(reply.body).toBe("")
            expect(seen).toEqual([method === "POST" ? "POST /start x" : `${method} /start`])

            const nextMethod = method === "HEAD" ? "HEAD" : "GET"
            const location = reply.headers.location
            const cookie = reply.headers["set-cookie"]?.[0]?.split(";", 1)[0]
            if (!location || !cookie) throw new Error("Expected redirect location and updated cookie")
            const response = await request(port, new URL(location, origin.url).href, nextMethod, { Cookie: cookie })
            expect(response.status).toBe(200)
            expect(response.body).toBe(nextMethod === "HEAD" ? "" : "result")
            expect(seen).toEqual([method === "POST" ? "POST /start x" : `${method} /start`, `${nextMethod} /result`])
          },
          { alwaysScrape },
        )
      } finally {
        origin.stop(true)
      }
    },
  )

  test.each([
    [403, false],
    [429, false],
    [403, true],
    [429, true],
  ] as const)(
    "relays a POST response with status %i exactly once with alwaysScrape=%s",
    async (status, alwaysScrape) => {
      const bodies: string[] = []
      let browserAcquires = 0
      const origin = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          bodies.push(await req.text())
          return new Response("origin response", {
            status,
            headers: {
              "content-type": "text/plain",
              ...(status === 403 ? { "cf-mitigated": "challenge" } : { "retry-after": "60" }),
            },
          })
        },
      })
      try {
        await withProxy(
          async (port) => {
            const reply = await request(
              port,
              origin.url.href,
              "POST",
              { "content-type": "text/plain", "content-length": "1" },
              "x",
            )
            expect(reply.status).toBe(status)
            expect(reply.body).toBe("origin response")
            expect(bodies).toEqual(["x"])
            expect(browserAcquires).toBe(0)
          },
          {
            alwaysScrape,
            escalate429: true,
            maxTier: 3,
            deps: {
              ...deps,
              acquireBrowser: async () => {
                browserAcquires++
                throw new Error("POST must not enter the browser")
              },
            },
          },
        )
      } finally {
        origin.stop(true)
      }
    },
  )

  test("relays only redirect cookies issued without the shared HTTP session", async () => {
    const observed: (string | null)[] = []
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const cookie = req.headers.get("cookie")
        observed.push(cookie)
        return new Response(null, {
          status: 307,
          headers: { location: "/result", "set-cookie": `layout=${cookie ? "cached" : "client"}; Path=/` },
        })
      },
    })
    try {
      await withProxy(
        async (port) => {
          const reply = await request(port, origin.url.href)
          expect(reply.status).toBe(307)
          expect(reply.headers.location).toBe("/result")
          expect(reply.headers["set-cookie"]).toEqual(["layout=client; Path=/"])
          expect(observed).toEqual(["layout=fixture", null])
        },
        {
          alwaysScrape: true,
          deps: {
            ...deps,
            loadSession: async () => ({
              userAgent: "fixture-agent",
              savedAt: Date.now(),
              httpOrigin: origin.url.origin,
              httpReplay: { url: origin.url.href, contentHash: "a".repeat(64) },
              cookies: [
                {
                  name: "layout",
                  value: "fixture",
                  domain: origin.url.hostname,
                  path: "/",
                  expires: -1,
                  httpOnly: false,
                  secure: false,
                },
              ],
            }),
          },
        },
      )
    } finally {
      origin.stop(true)
    }
  })

  test("honors a forced browser tier floor without forwarding a POST directly", async () => {
    let submissions = 0
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        submissions++
        return new Response("unexpected")
      },
    })
    try {
      await withProxy(
        async (port) => {
          const reply = await request(port, origin.url.href, "POST")
          expect(reply.status).toBe(502)
          expect(reply.body).toContain("Minimum tier 2 exceeds max tier 1")
          expect(submissions).toBe(0)
        },
        { alwaysScrape: true, maxTier: 3, deps: { ...deps, minTier: 2 } },
      )
    } finally {
      origin.stop(true)
    }
  })

  test("does not replay a POST after the origin accepted it but returned an invalid response", async () => {
    let commits = 0
    const origin = net.createServer((socket) => {
      let input = ""
      socket.on("data", (data) => {
        input += data.toString()
        if (!input.endsWith("\r\n\r\nx")) return
        commits++
        socket.end(
          commits === 1 ? "INVALID\r\n\r\n" : "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK",
        )
      })
    })
    origin.listen(0, "127.0.0.1")
    await once(origin, "listening")
    try {
      await withProxy(async (port) => {
        const reply = await request(
          port,
          `http://127.0.0.1:${(origin.address() as net.AddressInfo).port}/commit`,
          "POST",
          { "content-type": "text/plain", "content-length": "1" },
          "x",
        )
        expect(commits).toBe(1)
        expect(reply.status).toBe(502)
        expect(reply.headers["proxy-status"]).toContain("error=http_protocol_error")
      })
    } finally {
      await new Promise<void>((resolve) => origin.close(() => resolve()))
    }
  })

  test("keeps caller cookies separate from shared HTTP clearance", async () => {
    let cookie: string | null = null
    let cacheReads = 0
    const origin = Bun.serve({
      port: 0,
      fetch(req) {
        cookie = req.headers.get("cookie")
        return new Response("authenticated content", { headers: { "content-type": "text/plain" } })
      },
    })
    try {
      await withProxy(
        async (port) => {
          const reply = await request(port, origin.url.href, "GET", {
            cookie: "session=fixture",
            "user-agent": "fixture-agent",
          })
          expect(reply.status).toBe(200)
          expect(cookie).toContain("session=fixture")
          expect(cookie).not.toContain("cf_clearance=cached")
          expect(cacheReads).toBe(0)
        },
        {
          alwaysScrape: true,
          deps: {
            ...deps,
            loadSession: async () => {
              cacheReads++
              return {
                userAgent: "fixture-agent",
                savedAt: Date.now(),
                httpOrigin: origin.url.origin,
                cookies: [
                  {
                    name: "cf_clearance",
                    value: "cached",
                    domain: origin.url.hostname,
                    path: "/",
                    expires: -1,
                    secure: false,
                    httpOnly: true,
                  },
                ],
              }
            },
          },
        },
      )
    } finally {
      origin.stop(true)
    }
  })

  test("does not forward Authorization through browser redirect header overrides", async () => {
    let acquired = 0
    const origin = Bun.serve({
      port: 0,
      fetch: () => new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } }),
    })
    try {
      await withProxy(
        async (port) => {
          const reply = await request(port, origin.url.href, "GET", { authorization: "Bearer fixture" })
          expect(reply.status).toBe(502)
          expect(reply.body).toContain("Authorization")
          expect(acquired).toBe(0)
        },
        {
          alwaysScrape: true,
          maxTier: 3,
          deps: {
            ...deps,
            acquireBrowser: async () => {
              acquired++
              throw new Error("Browser must not receive Authorization")
            },
          },
        },
      )
    } finally {
      origin.stop(true)
    }
  })

  test("preserves HEAD representation metadata without reading or sending a body", async () => {
    const origin = Bun.serve({ port: 0, fetch: () => new Response("twelve bytes", { headers: { etag: '"head"' } }) })
    try {
      await withProxy(async (port) => {
        const reply = await request(port, origin.url.href, "HEAD")
        expect(reply.status).toBe(200)
        expect(reply.headers["content-length"]).toBe("12")
        expect(reply.headers.etag).toBe('"head"')
        expect(reply.body).toBe("")
      })
    } finally {
      origin.stop(true)
    }
  })

  test("preserves a cross-origin redirect without forwarding credentials to its destination", async () => {
    const received: { path: string; auth: string | null; cookie: string | null; ua: string | null }[] = []
    const target = Bun.serve({
      port: 0,
      fetch(req) {
        received.push({
          path: "target",
          auth: req.headers.get("authorization"),
          cookie: req.headers.get("cookie"),
          ua: req.headers.get("user-agent"),
        })
        return new Response("target")
      },
    })
    const origin = Bun.serve({
      port: 0,
      fetch(req) {
        received.push({
          path: "origin",
          auth: req.headers.get("authorization"),
          cookie: req.headers.get("cookie"),
          ua: req.headers.get("user-agent"),
        })
        return new Response(null, { status: 302, headers: { location: target.url.href } })
      },
    })
    try {
      await withProxy(
        async (port) => {
          const reply = await request(port, origin.url.href, "GET", {
            authorization: "Bearer fixture",
            cookie: "session=fixture",
            "user-agent": "fixture-agent",
          })
          expect(reply.status).toBe(302)
          expect(reply.headers.location).toBe(target.url.href)
          expect(received).toEqual([
            { path: "origin", auth: "Bearer fixture", cookie: "session=fixture", ua: "fixture-agent" },
          ])
        },
        { alwaysScrape: true },
      )
    } finally {
      origin.stop(true)
      target.stop(true)
    }
  })

  test("accepts a CONNECT request split inside its method", async () => {
    await withProxy(async (port) => {
      const client = net.connect(port, "127.0.0.1")
      client.on("error", () => {})
      try {
        await once(client, "connect")
        const response = new Promise<string>((resolve, reject) => {
          client.once("data", (data) => resolve(data.toString()))
          client.once("close", () => reject(new Error("CONNECT closed without a response")))
          client.setTimeout(1000, () => reject(new Error("CONNECT timed out")))
        })
        client.write("CON")
        await Bun.sleep(10)
        client.write("NECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n")
        expect(await response).toStartWith("HTTP/1.1 200 Connection Established")
      } finally {
        client.destroy()
      }
    })
  })

  test.each([
    [false, "GET"],
    [true, "GET"],
    [true, "POST"],
  ] as const)(
    "closes a buffered origin response on disconnect, alwaysScrape=%s method=%s",
    async (alwaysScrape, method) => {
      const sockets = new Set<net.Socket>()
      let requests = 0
      let upstreamClosed!: () => void
      const closed = new Promise<void>((resolve) => {
        upstreamClosed = resolve
      })
      let ready!: () => void
      const started = new Promise<void>((resolve) => {
        ready = resolve
      })
      const origin = net.createServer((socket) => {
        sockets.add(socket)
        socket.once("close", () => {
          sockets.delete(socket)
          upstreamClosed()
        })
        socket.once("data", () => {
          requests++
          socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n")
          ready()
        })
      })
      origin.listen(0, "127.0.0.1")
      await once(origin, "listening")
      try {
        await withProxy(
          async (port) => {
            const client = net.connect(port, "127.0.0.1")
            client.on("error", () => {})
            try {
              await once(client, "connect")
              const originPort = (origin.address() as net.AddressInfo).port
              const body = method === "POST" ? "x" : ""
              client.write(
                `${method} http://127.0.0.1:${originPort}/ HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\n${body ? "Content-Type: text/plain\r\nContent-Length: 1\r\n" : ""}\r\n${body}`,
              )
              await started
              client.destroy()
              await Promise.race([closed, Bun.sleep(500)])
              expect(sockets.size).toBe(0)
              expect(requests).toBe(1)
            } finally {
              client.destroy()
            }
          },
          { alwaysScrape, maxTimeout: 10000 },
        )
      } finally {
        for (const socket of sockets) socket.destroy()
        await new Promise<void>((resolve) => origin.close(() => resolve()))
      }
    },
  )
})
