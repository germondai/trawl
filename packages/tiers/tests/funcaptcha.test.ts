import { describe, expect, test } from "bun:test"
import { arrowPresses, roundInstruction } from "../src/solvers/funcaptcha"
import { hasFunCaptcha } from "../src/utils/detect"

describe("funcaptcha detection", () => {
  test("detects Arkose and FunCaptcha frames", () => {
    expect(hasFunCaptcha('<iframe src="https://iframe.arkoselabs.com/KEY/index.html"></iframe>')).toBe(true)
    expect(hasFunCaptcha('<iframe src="https://funcaptcha.com/fc/api/"></iframe>')).toBe(true)
  })

  test("detects the Arkose API script", () => {
    expect(hasFunCaptcha('<script src="https://client-api.arkoselabs.com/v2/KEY/api.js"></script>')).toBe(true)
  })

  test("detects a FunCaptcha container", () => {
    expect(hasFunCaptcha('<div class="funcaptcha-container">FunCaptcha here</div>')).toBe(true)
  })

  test("ignores pages without Arkose markers", () => {
    expect(hasFunCaptcha("<h1>Hello World</h1><p>No captcha here</p>")).toBe(false)
    expect(hasFunCaptcha('<div class="g-recaptcha"></div><div class="h-captcha"></div>')).toBe(false)
  })

  test("ignores text mentions without an active widget", () => {
    expect(hasFunCaptcha("<p>We use Arkose Labs FunCaptcha on sign-up.</p>")).toBe(false)
  })
})

describe("funcaptcha carousel", () => {
  test("drops the round counter from the instruction", () => {
    expect(roundInstruction("Use the arrows to move the icon to the correct orbit. (1 / 3)")).toBe(
      "Use the arrows to move the icon to the correct orbit.",
    )
    expect(roundInstruction("Siirrä kuvake oikealle kiertoradalle nuolia käyttämällä.(2/2)")).toBe(
      "Siirrä kuvake oikealle kiertoradalle nuolia käyttämällä.",
    )
    expect(roundInstruction("Pick the matching image")).toBe("Pick the matching image")
  })

  test("counts right-arrow presses with wrap-around", () => {
    expect(arrowPresses(1, 1, 5)).toBe(0)
    expect(arrowPresses(1, 4, 5)).toBe(3)
    expect(arrowPresses(4, 2, 5)).toBe(3)
    expect(arrowPresses(5, 1, 5)).toBe(1)
  })
})
