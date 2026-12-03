import { expect, test } from "bun:test"
import { nativeChromePosition } from "../app/utils/native-window-drag"

test("native controls use window points at every WebView zoom level", () => {
  const placeholder = { getBoundingClientRect: () => ({ left: 200, top: 20, height: 30, width: 64 }) } as Element
  expect(nativeChromePosition(placeholder, 1)).toEqual({ x: 201, centerY: 35 })
  expect(nativeChromePosition(placeholder, 1.2)).toEqual({ x: 241, centerY: 42 })
  expect(nativeChromePosition(placeholder, 0.8)).toEqual({ x: 161, centerY: 28 })
  expect(nativeChromePosition(null, 1)).toBeNull()
})
