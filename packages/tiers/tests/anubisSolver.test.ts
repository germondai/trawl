import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import type { Page } from "patchright"
import { solveAnubis } from "../src/solvers/anubis"

const wall = (algorithm: string, difficulty: number, prefix = "") =>
  `<html><body><script id="anubis_version" type="application/json">"v1"</script><script id="anubis_base_prefix" type="application/json">${JSON.stringify(prefix)}</script><script id="anubis_challenge" type="application/json">{"rules":{"algorithm":"${algorithm}","difficulty":${difficulty}},"challenge":{"id":"abc","randomData":"ff00"}}</script></body></html>`

function fakePage(html: string, ok = true) {
  const requests: URL[] = []
  let reloads = 0
  let disposed = 0
  const page = {
    isClosed: () => false,
    url: () => "https://example.test/app/page?q=1",
    content: async () => html,
    reload: async () => {
      reloads++
    },
    request: {
      get: async (url: string) => {
        requests.push(new URL(url))
        return {
          ok: () => ok,
          dispose: async () => {
            disposed++
          },
        }
      },
    },
  }
  return { page: page as unknown as Page, requests, reloads: () => reloads, disposed: () => disposed }
}

describe("solveAnubis", () => {
  test.each(["accepted", "rejected", "reload error"])("disposes the HTTP response after %s", async (outcome) => {
    const { page, disposed } = fakePage(wall("preact", 1), outcome !== "rejected")
    if (outcome === "reload error")
      page.reload = async () => {
        throw new Error("Fixture reload failure")
      }
    expect(await solveAnubis(page, 10_000)).toBe(outcome === "accepted")
    expect(disposed()).toBe(1)
  })

  test("submits a proof under the site's base prefix and reloads", async () => {
    const { page, requests, reloads } = fakePage(wall("fast", 2, "/app"))

    expect(await solveAnubis(page, 10_000)).toBe(true)
    const [pass] = requests
    expect(pass!.pathname).toBe("/app/.within.website/x/cmd/anubis/api/pass-challenge")
    const hash = createHash("sha256")
      .update(`ff00${pass!.searchParams.get("nonce")}`)
      .digest("hex")
    expect(pass!.searchParams.get("response")).toBe(hash)
    expect(hash.startsWith("00")).toBe(true)
    expect(reloads()).toBe(1)
  })

  test("answers preact with the digest the server expects", async () => {
    const { page, requests } = fakePage(wall("preact", 1))

    expect(await solveAnubis(page, 10_000)).toBe(true)
    expect(requests[0]!.searchParams.get("result")).toBe(createHash("sha256").update("ff00").digest("hex"))
  })

  test("gives up after one request when the answer is refused", async () => {
    const { page, requests, reloads } = fakePage(wall("fast", 1), false)

    expect(await solveAnubis(page, 10_000)).toBe(false)
    expect(requests).toHaveLength(1)
    expect(reloads()).toBe(0)
  })

  test("leaves metarefresh, unknown algorithms, short budgets and plain pages to the browser", async () => {
    for (const [html, budget] of [
      [wall("other", 1), 10_000],
      [wall("metarefresh", 1), 10_000],
      [wall("preact", 50), 1000],
      ["<html><body>ok</body></html>", 10_000],
    ] as const) {
      const { page, requests } = fakePage(html)
      expect(await solveAnubis(page, budget)).toBe(false)
      expect(requests).toHaveLength(0)
    }
  })
})
