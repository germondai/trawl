import { describe, expect, test } from "bun:test"
import { persistentBrowserWall } from "../src/utils/browserWall"
import {
  detectChallengeType,
  hasKasadaChallenge,
  isBlocked,
  isChallengeWall,
  isCloudflarePage,
  needsJs,
} from "../src/utils/detect"
import { KASADA_INTERSTITIAL, KASADA_PROTECTED_PAGE } from "./fixtures/kasada"

describe("Kasada detection", () => {
  test("classifies the challenge page", () => {
    expect(hasKasadaChallenge(KASADA_INTERSTITIAL)).toBe(true)
    expect(detectChallengeType(KASADA_INTERSTITIAL, {}, 429)).toBe("kasada")
    expect(isCloudflarePage(KASADA_INTERSTITIAL, {})).toBe(false)
    expect(needsJs(KASADA_INTERSTITIAL, {})).toBe(true)
    expect(isChallengeWall(429, KASADA_INTERSTITIAL.length, "kasada", KASADA_INTERSTITIAL)).toBe(true)
  })

  test("treats the challenge page as a wall even when it is served with 200", () => {
    expect(isBlocked(200, KASADA_INTERSTITIAL)).toBe(true)
    expect(isChallengeWall(200, KASADA_INTERSTITIAL.length, "kasada", KASADA_INTERSTITIAL)).toBe(true)
  })

  test("does not classify an ordinary page that loads the Kasada SDK", () => {
    expect(hasKasadaChallenge(KASADA_PROTECTED_PAGE)).toBe(false)
    expect(detectChallengeType(KASADA_PROTECTED_PAGE, {}, 200)).toBe("none")
    expect(needsJs(KASADA_PROTECTED_PAGE, {})).toBe(false)
    expect(isBlocked(200, KASADA_PROTECTED_PAGE)).toBe(false)
  })

  test("does not classify a mention of ips.js outside a script source", () => {
    expect(detectChallengeType("<p>KPSDK loads ips.js before the page</p>")).toBe("none")
  })

  test("reports a challenge page that is still shown after the wait", () => {
    expect(persistentBrowserWall(KASADA_INTERSTITIAL, "https://shop.example/", {}, 429, "kasada")).toEqual({
      reason: "kasada-persistent",
    })
    expect(persistentBrowserWall(KASADA_PROTECTED_PAGE, "https://shop.example/", {}, 200, "kasada")).toBeUndefined()
  })
})
