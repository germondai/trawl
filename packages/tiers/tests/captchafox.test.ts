import { describe, expect, test } from "bun:test"
import { runTier1 } from "../src/tiers/1"
import { detectChallengeType, hasCaptchaFox, needsJs } from "../src/utils/detect"
import { withFetch } from "./helpers/fetch"

// The embed from the CaptchaFox getting-started guide.
const DOCUMENTED = `<script src="https://cdn.captchafox.com/api.js" async defer></script>
<form action="" method="POST">
  <div class="captchafox" data-sitekey="sk_11111111000000001111111100000000"></div>
</form>`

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
