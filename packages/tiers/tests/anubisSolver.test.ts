import { describe, expect, test } from "bun:test"
import { parseHTML } from "linkedom"
import type { Page } from "patchright"
import { anubisProof, readAnubisChallenge, solveAnubis } from "../src/solvers/anubis"
import { detectAnubisPage } from "../src/utils/anubis"

describe("anubisProof", () => {
  test("returns a nonce whose digest carries the leading zeros", () => {
    const proof = anubisProof("deadbeef", 2)
    expect(proof).toBeDefined()
    expect(proof!.response.startsWith("00")).toBe(true)
  })

  test("refuses difficulties it cannot brute force", () => {
    expect(anubisProof("x", 0)).toBeUndefined()
    expect(anubisProof("x", 7)).toBeUndefined()
  })

  test("still finds a proof at the difficulties the cap allows", () => {
    // 16^4 and 16^5 trials stay inside the search-space bound.
    for (const difficulty of [4, 5]) {
      const proof = anubisProof("anubis", difficulty)
      expect(proof).toBeDefined()
      expect(proof!.response.startsWith("0".repeat(difficulty))).toBe(true)
    }
  }, 20_000)
})

// A Page stand-in whose request client talks to the local Anubis demo with a challenged UA.
// The challenge response sets the verification cookie the pass-challenge endpoint requires.
function demoPage(url: string, challengeHtml: string, initialCookie = "") {
  const { document } = parseHTML(challengeHtml)
  const cookies = new Map<string, string>()
  for (const pair of initialCookie.split("; ").filter(Boolean)) {
    const [name, ...rest] = pair.split("=")
    cookies.set(name, rest.join("="))
  }
  const request = {
    get: async (target: string) => {
      let url = target
      let response = await fetch(url, {
        redirect: "manual",
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)",
          cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
        },
      })
      const absorb = (res: Response) => {
        for (const entry of res.headers.getSetCookie?.() ?? []) {
          const [pair] = entry.split(";")
          const eq = pair.indexOf("=")
          cookies.set(pair.slice(0, eq), pair.slice(eq + 1))
        }
      }
      absorb(response)
      // fetch drops the cookie header across redirects; walk them by hand like a jar does.
      for (let hop = 0; hop < 5 && response.status >= 300 && response.status < 400; hop++) {
        const location = response.headers.get("location")
        if (!location) break
        url = new URL(location, url).toString()
        response = await fetch(url, {
          redirect: "manual",
          headers: {
            "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)",
            cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
          },
        })
        absorb(response)
      }
      return {
        ok: () => response.ok,
        text: () => response.text(),
      }
    },
  }
  return {
    page: {
      isClosed: () => false,
      url: () => url,
      evaluate: (fn: (arg?: unknown) => unknown) => {
        const previous = (globalThis as { document?: unknown }).document
        ;(globalThis as { document?: unknown }).document = document
        try {
          return Promise.resolve(fn(undefined))
        } finally {
          ;(globalThis as { document?: unknown }).document = previous
        }
      },
      request,
    } as unknown as Page,
    document,
  }
}

const E2E = process.env.ANUBIS_E2E_URL

describe("solveAnubis", () => {
  test("reads the embedded challenge metadata", async () => {
    const html =
      '<script id="anubis_challenge" type="application/json">{"rules":{"algorithm":"fast","difficulty":2},"challenge":{"id":"abc","randomData":"ff","difficulty":2}}</script>'
    const { page } = demoPage("https://example.test/", html)
    expect(await readAnubisChallenge(page)).toEqual({ id: "abc", randomData: "ff", difficulty: 2 })
  })

  test("detects a real site and refuses a difficulty it cannot brute force", async () => {
    const url = process.env.ANUBIS_REAL_URL
    if (!url) return
    const response = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" } })
    const html = await response.text()
    expect(detectAnubisPage(html)).toBe("challenge")
    const { page } = demoPage(url, html)
    // techaro.lol asks difficulty 16; the solver must bail out, not hang.
    expect(await solveAnubis(page, 5_000)).toBe(false)
  }, 15_000)

  test("solves the local demo end to end", async () => {
    if (!E2E) return
    const first = await fetch(E2E, { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" } })
    const html = await first.text()
    const cookie = (first.headers.getSetCookie() ?? []).map((value) => value.split(";")[0]).join("; ")
    const { page } = demoPage(E2E, html, cookie)
    expect(await solveAnubis(page, 10_000)).toBe(true)
  }, 20_000)
})
