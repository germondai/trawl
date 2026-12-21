import { describe, expect, test } from "bun:test"
import { parseHTML } from "linkedom"
import type { Page } from "patchright"
import { solvePageCaptchas } from "../src/solvers"
import { hasCaptchaFoxWidget, solveCaptchaFox } from "../src/solvers/captchafox"
import { runTier1 } from "../src/tiers/1"
import { detectChallengeType, hasCaptchaFox, needsJs } from "../src/utils/detect"
import { notePointer, pointerAt } from "../src/utils/pointer"
import { withFetch } from "./helpers/fetch"

// The embed from the CaptchaFox getting-started guide.
const DOCUMENTED = `<script src="https://cdn.captchafox.com/api.js" async defer></script>
<form action="" method="POST">
  <div class="captchafox" data-sitekey="sk_11111111000000001111111100000000"></div>
</form>`

// What api.js renders into a widget container, as seen on captchafox.com.
const rendered = (id: string) =>
  `<div id="cf-widget-${id}"><div class="cf-button"><div class="cf-button__icon" id="cf-pulse">` +
  `<div class="cf-checkbox cf-2em0gs cf-checkbox-box" id="checkbox-${id}" tabindex="0" role="checkbox" aria-checked="false"></div>` +
  `</div></div><textarea aria-hidden="true" name="cf-captcha-response" id="cf-response-${id}"></textarea></div>`

describe("CaptchaFox detection", () => {
  test("detects the documented embed", () => {
    expect(hasCaptchaFox(DOCUMENTED)).toBe(true)
    // Either half alone is enough: the container whatever its sitekey, or the loader script.
    expect(hasCaptchaFox('<div class="captchafox" data-sitekey="sk_11111111000000001111111100000000"></div>')).toBe(
      true,
    )
    expect(hasCaptchaFox('<script src="https://cdn.captchafox.com/api.js" async defer></script>')).toBe(true)
    expect(hasCaptchaFox('<form><div class="form-row captchafox"></div></form>')).toBe(true)
  })

  test("detects an explicit render and the CaptchaFox frame", () => {
    expect(hasCaptchaFox('<script src="//cdn.captchafox.com/api.js?render=explicit&onload=ready"></script>')).toBe(true)
    expect(hasCaptchaFox("<script>captchafox.render('#cf', { sitekey: 'sk_x' })</script>")).toBe(true)
    expect(hasCaptchaFox('<iframe src="https://api.captchafox.com/widget/frame"></iframe>')).toBe(true)
  })

  test.each([
    '<div class="h-captcha" data-sitekey="10000000-ffff-ffff-ffff-000000000001"></div>',
    '<div class="cf-turnstile" data-sitekey="1x00000000000000000000AA"></div>',
    '<div class="cf-checkbox" role="checkbox"></div>',
    "<p>We compared CaptchaFox with hCaptcha.</p>",
    '<template><div class="captchafox" data-sitekey="sk_x"></div></template>',
    '<script type="text/plain" src="https://cdn.captchafox.com/api.js"></script>',
    '<script src="https://notcaptchafox.com/api.js"></script>',
    '<script src="https://example.com/captchafox.com/api.js"></script>',
    '<iframe src="https://notcaptchafox.com/frame"></iframe>',
    '<iframe src="https://captchafox.com.example.test/frame"></iframe>',
    '<iframe src="https://example.test/captchafox.com/frame"></iframe>',
    '<iframe src="https://example.test/?next=https://captchafox.com/frame"></iframe>',
    '<iframe src="https://captchafox.com@example.test/frame"></iframe>',
    '<iframe src="javascript:captchafox.com"></iframe>',
  ])("ignores other widgets, lookalikes and inert mentions: %s", (html) => {
    expect(hasCaptchaFox(html)).toBe(false)
  })
})

describe("CaptchaFox routing", () => {
  test("routes the documented embed to the browser with its provider type", () => {
    expect(needsJs(DOCUMENTED, {})).toBe(true)
    expect(detectChallengeType(DOCUMENTED)).toBe("captchafox")
  })

  test("does not return a CaptchaFox shell as a completed HTTP scrape", async () => {
    await withFetch(new Response(DOCUMENTED, { headers: { "content-type": "text/html" } }), async () => {
      const result = await runTier1("https://example.com/signup")
      expect(result.status).toBe("needs-js")
      expect(result.reason).toBe("captchafox-shell")
      expect(result.challenge).toBe("captchafox")
    })
  })
})

type Box = { x: number; y: number; width: number; height: number }

interface FakeOptions {
  // Element id -> rendered box in page coordinates; an element without one is not rendered.
  boxes?: Record<string, Box>
  // Replaces the .captchafox container's contents after this many ms, as api.js does on load.
  render?: { afterMs: number; html: string }
  // Whether a press on a widget checkbox issues a token.
  issueToken?: boolean
  // Result of an mw: evaluation.
  pageRealm?: unknown
}

// A Page stand-in backed by linkedom. Function evaluations run against the fake document,
// as Camoufox's isolated world would: they see the DOM but no page globals.
function fakePage(html: string, options: FakeOptions = {}) {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`)
  const events: string[] = []
  const pageRealm: string[] = []
  const holds: number[] = []
  let pointer = { x: -1, y: -1 }
  let pressedAt = 0
  const boxOf = (element: Element | undefined) => (element?.id ? (options.boxes?.[element.id] ?? null) : null)
  const inside = (box: Box) =>
    pointer.x >= box.x && pointer.x <= box.x + box.width && pointer.y >= box.y && pointer.y <= box.y + box.height
  if (options.render) {
    const { afterMs, html: widget } = options.render
    setTimeout(() => {
      const container = document.querySelector(".captchafox")
      if (container) container.innerHTML = widget
    }, afterMs)
  }
  const global = globalThis as { document?: unknown }
  const page = {
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (typeof fn === "string") {
        pageRealm.push(fn)
        return options.pageRealm
      }
      if (String(fn).includes("performance.now")) return 60_000
      const previous = global.document
      global.document = document
      try {
        return (fn as (value: unknown) => unknown)(arg)
      } finally {
        global.document = previous
      }
    },
    locator: (selector: string) => {
      const first = () => document.querySelectorAll(selector)[0] as Element | undefined
      return {
        count: async () => document.querySelectorAll(selector).length,
        first: () => ({
          isVisible: async () => Boolean(boxOf(first())),
          scrollIntoViewIfNeeded: async () => void events.push(`scroll ${first()?.id}`),
          boundingBox: async () => {
            events.push(`box ${first()?.id}`)
            return boxOf(first())
          },
        }),
      }
    },
    mouse: {
      move: async (x: number, y: number) => {
        pointer = { x, y }
      },
      down: async () => {
        pressedAt = Date.now()
        events.push("down")
      },
      up: async () => {
        holds.push(Date.now() - pressedAt)
        events.push("up")
        const target = [...document.querySelectorAll("[role=checkbox]")].find((el) => {
          const box = boxOf(el)
          return box && inside(box)
        })
        if (!target) return
        events.push(`pressed ${target.id}`)
        const response = target.closest('[id^="cf-widget-"]')?.querySelector<HTMLTextAreaElement>("textarea")
        if (response && options.issueToken !== false) response.value = "t".repeat(64)
      },
    },
  }
  return { page: page as unknown as Page, events, pageRealm, holds }
}

const CHECKBOX_BOX = { x: 700, y: 360, width: 24, height: 24 }

describe("hasCaptchaFoxWidget", () => {
  test("finds the documented container and an explicitly rendered widget", async () => {
    expect(await hasCaptchaFoxWidget(fakePage(DOCUMENTED).page, 200)).toBe(true)
    expect(await hasCaptchaFoxWidget(fakePage(`<div id="host">${rendered("a1")}</div>`).page, 200)).toBe(true)
  })

  test.each([
    '<div class="h-captcha" data-sitekey="10000000-ffff-ffff-ffff-000000000001"></div>',
    '<div class="g-recaptcha" data-sitekey="6Lc"></div>',
    '<div class="cf-turnstile" data-sitekey="1x00000000000000000000AA"></div>',
    '<div class="cf-checkbox" role="checkbox"></div><button class="cf-button">Go</button>',
  ])("ignores other providers and stray cf- classes: %s", async (html) => {
    expect(await hasCaptchaFoxWidget(fakePage(html).page, 200)).toBe(false)
  })

  test("does not probe after cancellation or without a time budget", async () => {
    let probes = 0
    const page = {
      locator: () => {
        probes++
        return { count: async () => 1 }
      },
    } as unknown as Page
    const controller = new AbortController()
    controller.abort()
    expect(await hasCaptchaFoxWidget(page, 1000, controller.signal)).toBe(false)
    expect(await hasCaptchaFoxWidget(page, 0)).toBe(false)
    expect(probes).toBe(0)
  })

  test("cancellation stops a pending probe and ignores its late result", async () => {
    const controller = new AbortController()
    let finish!: () => void
    let probes = 0
    const page = {
      locator: () => ({
        count: () => {
          probes++
          return new Promise<number>((resolve) => {
            finish = () => resolve(1)
            controller.abort()
          })
        },
      }),
    } as unknown as Page
    const result = await Promise.race([
      hasCaptchaFoxWidget(page, 5000, controller.signal),
      Bun.sleep(200).then(() => "still-running"),
    ])
    finish()
    expect(result).toBe(false)
    expect(probes).toBe(1)
  })
})

describe("solveCaptchaFox", () => {
  test("the dispatcher invalidates cached pointer state for its adapter", async () => {
    const fake = fakePage(
      `<div class="captchafox" data-sitekey="first">${rendered("a1").replace("></textarea>", `>${"t".repeat(64)}</textarea>`)}</div>`,
    )
    fake.page.frames = () => []
    notePointer(fake.page, { x: 10, y: 20 })
    const result = await solvePageCaptchas(fake.page, 1000, undefined, undefined, undefined, 0, ["captchafox"])
    expect(result.attempted).toEqual(["captchafox"])
    expect(pointerAt(fake.page)).toBeUndefined()
  })

  test("does not report success from another widget or an unrelated response field", async () => {
    const complete = rendered("complete").replace("></textarea>", `>${"t".repeat(64)}</textarea>`)
    for (const html of [
      `<div class="captchafox" data-sitekey="first">${complete}</div><div class="captchafox" data-sitekey="second">${rendered("pending")}</div>`,
      `<textarea name="cf-captcha-response">${"t".repeat(64)}</textarea><div class="captchafox" data-sitekey="pending"></div>`,
    ]) {
      const fake = fakePage(html)
      expect(await solveCaptchaFox(fake.page, 30)).toBe(false)
      expect(fake.events).not.toContain("down")
    }
  })

  test("does not report a response read that completes after cancellation", async () => {
    const fake = fakePage(
      `<div class="captchafox" data-sitekey="first">${rendered("a1").replace("></textarea>", `>${"t".repeat(64)}</textarea>`)}</div>`,
    )
    const controller = new AbortController()
    const evaluate = fake.page.evaluate.bind(fake.page)
    fake.page.evaluate = (async (...args: Parameters<Page["evaluate"]>) => {
      const result = await evaluate(...args)
      controller.abort()
      await Bun.sleep(20)
      return result
    }) as Page["evaluate"]
    expect(await solveCaptchaFox(fake.page, 1000, controller.signal)).toBe(false)
    expect(fake.events).not.toContain("down")
  })

  test("does not start another page action after its local budget expires", async () => {
    const fake = fakePage(DOCUMENTED)
    expect(await solveCaptchaFox(fake.page, 30)).toBe(false)
    expect(fake.pageRealm).toEqual([])
    expect(fake.events).not.toContain("down")
  })

  test("presses the widget's own checkbox, scrolled into view first, with a human hold", async () => {
    // A stray cf-checkbox elsewhere on the page comes first in document order.
    const fake = fakePage(
      `<div class="cf-checkbox" role="checkbox" id="stray"></div>` +
        `<div class="captchafox" data-sitekey="sk_x">${rendered("a1")}</div>`,
      { boxes: { stray: { x: 10, y: 10, width: 24, height: 24 }, "checkbox-a1": CHECKBOX_BOX } },
    )
    expect(await solveCaptchaFox(fake.page, 4000)).toBe(true)
    expect(fake.events).toContain("pressed checkbox-a1")
    expect(fake.events).not.toContain("pressed stray")
    expect(fake.events.indexOf("scroll checkbox-a1")).toBeLessThan(fake.events.indexOf("box checkbox-a1"))
    expect(fake.events.indexOf("box checkbox-a1")).toBeLessThan(fake.events.indexOf("down"))
    expect(fake.holds).toHaveLength(1)
    expect(fake.holds[0]).toBeGreaterThanOrEqual(55)
    expect(fake.pageRealm).toEqual([])
  })

  test("waits for api.js to render the checkbox into the container", async () => {
    const fake = fakePage(DOCUMENTED, {
      boxes: { "checkbox-b2": CHECKBOX_BOX },
      render: { afterMs: 700, html: rendered("b2") },
    })
    expect(await solveCaptchaFox(fake.page, 5000)).toBe(true)
    expect(fake.events).toContain("pressed checkbox-b2")
  })

  test("does not count a checkmark without a token as solved", async () => {
    const fake = fakePage(
      `<span class="cf-checkbox-icon"></span><div class="captchafox" data-sitekey="sk_x">${rendered("c3")}</div>`,
      { boxes: { "checkbox-c3": CHECKBOX_BOX }, issueToken: false },
    )
    expect(await solveCaptchaFox(fake.page, 2500)).toBe(false)
    expect(fake.events).toContain("pressed checkbox-c3")
  })

  test("reads an existing token from the response field without pressing", async () => {
    const fake = fakePage(
      `<div class="captchafox" data-sitekey="sk_x">${rendered("d4").replace("></textarea>", `>${"t".repeat(64)}</textarea>`)}</div>`,
    )
    expect(await solveCaptchaFox(fake.page, 2000)).toBe(true)
    expect(fake.events).not.toContain("down")
  })

  test("starts a hidden widget through the page realm", async () => {
    const fake = fakePage('<div class="captchafox" data-sitekey="sk_x" data-mode="hidden"></div>', {
      pageRealm: false,
    })
    expect(await solveCaptchaFox(fake.page, 2000)).toBe(false)
    expect(fake.events).not.toContain("down")
    expect(fake.pageRealm).toHaveLength(1)
    expect(fake.pageRealm[0]?.startsWith("mw:")).toBe(true)
    expect(fake.pageRealm[0]).toContain("captchafox")
  })
})
