import { describe, expect, test } from "bun:test"
import { runTier1 } from "../src/tiers/1"
import { detectChallengeType, hasRecaptcha } from "../src/utils/detect"
import { installFetchMock } from "./helpers/fetch"

const V3_RENDER_SCRIPT = "https://www.google.com/recaptcha/api.js?render=6Leez8oZAAAAABJqF0uuw35s7N50I1pZkIJBO1QT"
const SITE_RECAPTCHA_SCRIPT = "https://www.google.com/recaptcha/api.js?ver=1.2.5"
const GUARDOSERIE_CONTENT = `<h1>Breaking Bad</h1><p>${"Trama completa della serie con episodi e personaggi. ".repeat(10)}</p><iframe src="https://mloadm.cam/?v=test"></iframe>`
const htmlResponse = (html: string) =>
  new Response(html, {
    status: 200,
    headers: { "content-type": "text/html" },
  })

describe("reCAPTCHA shell detection", () => {
  test("ignores invisible v3 render scripts on ordinary pages", () => {
    // Regression for missav.ws: its real page loads reCAPTCHA v3 for site forms.
    const html = `<html><body>${"content ".repeat(1000)}<script>script.src = '${V3_RENDER_SCRIPT}'</script>${"content ".repeat(500)}</body></html>`
    expect(hasRecaptcha(html)).toBe(false)
    expect(detectChallengeType(html)).toBe("none")
  })

  test("ignores tiny pages that only reference the v3 render API", () => {
    expect(hasRecaptcha(`<html><body><script src="${V3_RENDER_SCRIPT}"></script></body></html>`)).toBe(false)
  })

  test("detects a visible v2 checkbox shell", () => {
    expect(hasRecaptcha('<html><body><div class="g-recaptcha" data-sitekey="owned"></div></body></html>')).toBe(true)
  })

  test("detects a v2 API shell without the widget markup", () => {
    expect(
      hasRecaptcha('<html><body><script src="https://www.google.com/recaptcha/api.js"></script></body></html>'),
    ).toBe(true)
  })

  test("detects the v2 anchor iframe", () => {
    expect(
      hasRecaptcha(
        '<html><body><iframe src="https://www.recaptcha.net/recaptcha/api2/anchor?k=owned"></iframe></body></html>',
      ),
    ).toBe(true)
  })

  test("preserves v2 widget detection on large documents", () => {
    const html = `<html><body><div class="g-recaptcha" data-sitekey="owned"></div>${"content ".repeat(3000)}</body></html>`
    expect(html.length).toBeGreaterThan(20_000)
    expect(hasRecaptcha(html)).toBe(true)
  })

  test("recognizes explicit v2 rendering without static widget markup", () => {
    const html =
      '<html><script src="https://www.google.com/recaptcha/api.js?onload=ready&render=explicit"></script></html>'
    expect(hasRecaptcha(html)).toBe(true)
  })

  test("keeps v2 detection when a page also loads v3", () => {
    const html = `<script src="${V3_RENDER_SCRIPT}"></script><script src="https://www.google.com/recaptcha/api.js"></script>`
    expect(hasRecaptcha(html)).toBe(true)
  })

  test("ignores a sitewide recaptcha script on a full-content page", () => {
    // Regression for guardoseries pages: template-wide api.js with real page content.
    const html = `<html><head><script src="${SITE_RECAPTCHA_SCRIPT}"></script></head><body>${GUARDOSERIE_CONTENT}</body></html>`
    expect(hasRecaptcha(html)).toBe(false)
    expect(detectChallengeType(html)).toBe("none")
  })

  test("ignores an explicit-render script on a full-content page", () => {
    const html = `<html><head><script src="https://www.google.com/recaptcha/api.js?render=explicit&ver=1.2.5"></script></head><body>${GUARDOSERIE_CONTENT}</body></html>`
    expect(hasRecaptcha(html)).toBe(false)
    expect(detectChallengeType(html)).toBe("none")
  })

  test("still detects the script-only shell when the body has no real content", () => {
    const html = `<html><head><script src="${SITE_RECAPTCHA_SCRIPT}"></script></head><body><p>Loading...</p></body></html>`
    expect(hasRecaptcha(html)).toBe(true)
  })

  test.each([
    `<title>Public article</title><script src="${SITE_RECAPTCHA_SCRIPT}"></script>${GUARDOSERIE_CONTENT}`,
    `<html><title>Public article</title><script src="${SITE_RECAPTCHA_SCRIPT}"></script>${GUARDOSERIE_CONTENT}</html>`,
  ])("recognizes ordinary content with omitted document tags: %s", (html) => {
    expect(hasRecaptcha(html)).toBe(false)
    expect(detectChallengeType(html)).toBe("none")
  })

  test.each([
    "hidden",
    "HIDDEN",
    'style="display: none"',
    'STYLE="display: none"',
    'style="display: none !important"',
    'style="visibility: hidden"',
  ])("does not count explicitly hidden content as a complete page: %s", (attributes) => {
    const html = `<html><body><script src="${SITE_RECAPTCHA_SCRIPT}"></script><div ${attributes}>${GUARDOSERIE_CONTENT}</div><p>Loading...</p></body></html>`
    expect(hasRecaptcha(html)).toBe(true)
    expect(detectChallengeType(html)).toBe("recaptcha")
  })

  test("does not count title text or comments toward the shell threshold", () => {
    const text = "Hidden metadata. ".repeat(30)
    const html = `<title>${text}</title><!-- ${text} --><script src="${SITE_RECAPTCHA_SCRIPT}"></script><p>Loading...</p>`
    expect(hasRecaptcha(html)).toBe(true)
  })

  test.each([199, 200])("counts body content at the %i character threshold", (length) => {
    const html = `<html><body><script src="${SITE_RECAPTCHA_SCRIPT}"></script><p>${"x".repeat(length)}</p></body></html>`
    expect(hasRecaptcha(html)).toBe(length < 200)
  })
})

describe("runTier1 - recaptcha shell detection", () => {
  test("returns success for a full-content page with a sitewide recaptcha script", async () => {
    const html = `<html><head><title>Breaking Bad</title><script src="${SITE_RECAPTCHA_SCRIPT}"></script></head><body>${GUARDOSERIE_CONTENT}</body></html>`
    const restore = installFetchMock(() => htmlResponse(html))
    try {
      const result = await runTier1("https://guardoseries.autos/serie/breaking-bad/")
      expect(result.status).toBe("success")
      expect(result.html).toBe(html)
    } finally {
      restore()
    }
  })

  test("keeps escalating a minimal script-only recaptcha shell", async () => {
    const html = `<html><head><script src="${SITE_RECAPTCHA_SCRIPT}"></script></head><body></body></html>`
    const restore = installFetchMock(() => htmlResponse(html))
    try {
      const result = await runTier1("https://example.com/recaptcha-shell")
      expect(result.status).toBe("needs-js")
      expect(result.challenge).toBe("recaptcha")
      expect(result.reason).toBe("recaptcha-shell")
    } finally {
      restore()
    }
  })

  test("returns ordinary content unchanged when document tags are omitted", async () => {
    const html = `<script src="${SITE_RECAPTCHA_SCRIPT}"></script>${GUARDOSERIE_CONTENT}`
    const restore = installFetchMock(() => htmlResponse(html))
    try {
      const result = await runTier1("https://example.test/public-article")
      expect(result.status).toBe("success")
      expect(result.html).toBe(html)
    } finally {
      restore()
    }
  })

  test("does not return a shell padded with hidden content as success", async () => {
    const html = `<html><body><script src="${SITE_RECAPTCHA_SCRIPT}"></script><div hidden>${GUARDOSERIE_CONTENT}</div><p>Loading...</p></body></html>`
    const restore = installFetchMock(() => htmlResponse(html))
    try {
      const result = await runTier1("https://example.test/incomplete-page")
      expect(result.status).toBe("needs-js")
      expect(result.challenge).toBe("recaptcha")
    } finally {
      restore()
    }
  })
})
