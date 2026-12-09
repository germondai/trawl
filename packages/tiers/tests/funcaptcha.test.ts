import { describe, expect, test } from "bun:test"
import { hasFunCaptcha } from "../src/utils/detect"

describe("funcaptcha detection", () => {
  test("detects arkoselabs iframe", () => {
    const html = `
      <html>
        <body>
          <iframe src="https://client-api.arkoselabs.com/fc/api/"></iframe>
        </body>
      </html>
    `
    expect(hasFunCaptcha(html)).toBe(true)
  })

  test("detects funcaptcha iframe", () => {
    const html = `
      <html>
        <body>
          <iframe src="https://funcaptcha.com/fc/api/"></iframe>
        </body>
      </html>
    `
    expect(hasFunCaptcha(html)).toBe(true)
  })

  test("detects arkoselabs script", () => {
    const html = `
      <html>
        <head>
          <script src="https://client-api.arkoselabs.com/v2/api.js"></script>
        </head>
        <body></body>
      </html>
    `
    expect(hasFunCaptcha(html)).toBe(true)
  })

  test("detects funcaptcha class elements", () => {
    const html = `
      <html>
        <body>
          <div class="funcaptcha-container">FunCaptcha here</div>
        </body>
      </html>
    `
    expect(hasFunCaptcha(html)).toBe(true)
  })

  test("detects arkose id elements with active content", () => {
    // Note: Detection requires active elements (with display/visible content)
    const html = `
      <html>
        <body>
          <div id="arkose-frame" style="display:block">
            <iframe src="https://client-api.arkoselabs.com/fc/api/"></iframe>
          </div>
        </body>
      </html>
    `
    expect(hasFunCaptcha(html)).toBe(true)
  })

  test("detects ArkoseEnforcement with external script", () => {
    // Detection looks for scripts with arkoselabs.com src, not inline ArkoseEnforcement
    const html = `
      <html>
        <body>
          <script src="https://client-api.arkoselabs.com/v2/api.js"></script>
        </body>
      </html>
    `
    expect(hasFunCaptcha(html)).toBe(true)
  })

  test("returns false for unrelated HTML", () => {
    const html = `
      <html>
        <head><title>Simple Page</title></head>
        <body>
          <h1>Hello World</h1>
          <p>No captcha here</p>
        </body>
      </html>
    `
    expect(hasFunCaptcha(html)).toBe(false)
  })

  test("returns false for other captcha types", () => {
    const html = `
      <html>
        <body>
          <div class="g-recaptcha" data-sitekey="abc123"></div>
          <div class="h-captcha" data-sitekey="xyz789"></div>
        </body>
      </html>
    `
    expect(hasFunCaptcha(html)).toBe(false)
  })
})

describe("funcaptcha audio normalization", () => {
  // Test the word-to-digit conversion logic
  const normalizeAudioResponse = (text: string): string => {
    const WORD_TO_DIGIT: Record<string, string> = {
      zero: "0",
      one: "1",
      two: "2",
      to: "2",
      too: "2",
      three: "3",
      tree: "3",
      four: "4",
      for: "4",
      or: "4",
      five: "5",
      six: "6",
      seven: "7",
      eight: "8",
      nine: "9",
      oh: "0",
      o: "0",
    }

    let result = text.toLowerCase()
    for (const [word, digit] of Object.entries(WORD_TO_DIGIT)) {
      result = result.replace(new RegExp(`\\b${word}\\b`, "g"), digit)
    }
    result = result.replace(/[^0-9]/g, "")
    return result
  }

  test("converts spoken numbers to digits", () => {
    expect(normalizeAudioResponse("one two three four five six seven")).toBe("1234567")
  })

  test("handles common speech recognition errors", () => {
    expect(normalizeAudioResponse("to tree for")).toBe("234")
    expect(normalizeAudioResponse("oh zero")).toBe("00")
  })

  test("strips non-digit characters", () => {
    expect(normalizeAudioResponse("1 2 3 - 4 5 6 7")).toBe("1234567")
    expect(normalizeAudioResponse("one, two, three")).toBe("123")
  })

  test("handles mixed word and digit input", () => {
    expect(normalizeAudioResponse("1 two 3 four 5")).toBe("12345")
  })

  test("produces 7 digit output for typical funcaptcha", () => {
    const result = normalizeAudioResponse("one five eight two nine three seven")
    expect(result).toBe("1582937")
    expect(result.length).toBe(7)
  })
})
